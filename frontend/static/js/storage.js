const BACKEND = '/api';

let syncTimer = null;
let authRedirectInProgress = false;
let accountScope = '';
let activeMode = 'loading';
let pendingWrite = Promise.resolve(true);
let hasLocalChanges = false;
let revision = 0;
let queuedRevision = null;

function warnBeforeLeaving(event) {
  event.preventDefault();
  event.returnValue = true;
  flushPendingEdits();
}

function flushPendingEdits() {
  if (activeMode === 'account' && hasLocalChanges) syncToBackend();
}

function saveWhenHidden() {
  if (document.visibilityState === 'hidden') flushPendingEdits();
}

// Attach only while edits have not reached the server or guest storage.
function markUnsaved(dirty) {
  if (hasLocalChanges === dirty) return;
  hasLocalChanges = dirty;
  if (dirty) {
    window.addEventListener('beforeunload', warnBeforeLeaving);
    document.addEventListener('visibilitychange', saveWhenHidden);
  } else {
    window.removeEventListener('beforeunload', warnBeforeLeaving);
    document.removeEventListener('visibilitychange', saveWhenHidden);
  }
}

// The old shared key can contain either private or guest data. Do not read,
// migrate or remove it automatically. New guest drafts use a separate key.
function guestKey() {
  const identifier = ensureGuestCookie();
  if (identifier !== getGuestCookieValue()) throw new Error('Browser cookies are disabled.');
  return STORAGE_KEY + ':guest:v2:' + identifier;
}

function accountHeaders() {
  return { 'X-Planner-Scope': accountScope };
}


function createStoredSchoolSnapshot(
  courses = [],
  sortBy = 'default',
  activeTerm = TERMS[0],
  school = DEFAULT_SCHOOL,
) {
  return {
    school: normalizeSchoolValue(school),
    courses: Array.isArray(courses) ? courses : [],
    sortBy: String(sortBy || 'default'),
    activeTerm: normalizeTermValue(activeTerm, TERMS[0]),
  };
}

function createEmptyStoredSnapshot(activeSchool = DEFAULT_SCHOOL) {
  return {
    activeSchool: normalizeSchoolValue(activeSchool),
    schools: {},
  };
}

function normalizeStoredSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return null;
  }

  const activeSchool = normalizeSchoolValue(
    snapshot.activeSchool || snapshot.school,
    DEFAULT_SCHOOL,
  );
  const normalized = createEmptyStoredSnapshot(activeSchool);

  if (snapshot.schools && typeof snapshot.schools === 'object') {
    SCHOOL_OPTIONS.forEach((schoolOption) => {
      const school = schoolOption.id;
      const schoolSnapshot = snapshot.schools[school];
      if (!schoolSnapshot || typeof schoolSnapshot !== 'object') return;

      normalized.schools[school] = createStoredSchoolSnapshot(
        schoolSnapshot.courses,
        schoolSnapshot.sortBy,
        schoolSnapshot.activeTerm,
        school,
      );
    });
  }

  if (Array.isArray(snapshot.courses)) {
    normalized.schools.uoft = createStoredSchoolSnapshot(
      snapshot.courses,
      snapshot.sortBy,
      snapshot.activeTerm,
      'uoft',
    );
  }

  return normalized;
}

// Reads the last locally cached timetable snapshot, if one exists.
function readStoredSnapshot(strict = false) {
  try {
    const raw = localStorage.getItem(guestKey());
    if (!raw) return null;
    const normalized = normalizeStoredSnapshot(JSON.parse(raw));
    if (!normalized) throw new Error('Invalid guest data.');
    return normalized;
  } catch {
    if (strict) throw new Error('Cannot safely overwrite browser storage.');
    return null;
  }
}

function readStoredSchoolState(school = DEFAULT_SCHOOL) {
  const activeSchool = normalizeSchoolValue(school);
  const storedSnapshot = readStoredSnapshot();
  const schoolSnapshot = storedSnapshot?.schools?.[activeSchool];

  return createStoredSchoolSnapshot(
    schoolSnapshot?.courses,
    schoolSnapshot?.sortBy,
    schoolSnapshot?.activeTerm,
    activeSchool,
  );
}

function getGuestCookieValue() {
  if (typeof document === 'undefined') return '';

  const prefix = `${GUEST_COOKIE_NAME}=`;
  const cookie = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));

  return cookie ? decodeURIComponent(cookie.slice(prefix.length)) : '';
}

function generateGuestId() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function ensureGuestCookie() {
  const existingGuestId = getGuestCookieValue();
  if (existingGuestId) return existingGuestId;

  const guestId = generateGuestId();
  const cookieParts = [
    `${GUEST_COOKIE_NAME}=${encodeURIComponent(guestId)}`,
    'Max-Age=31536000',
    'Path=/',
    'SameSite=Lax',
  ];

  if (window.location.protocol === 'https:') {
    cookieParts.push('Secure');
  }

  document.cookie = cookieParts.join('; ');

  return guestId;
}

// Writes the current frontend state to localStorage, grouped by school.
function writeLocalState(
  courses = [],
  sortBy = 'default',
  activeTerm = TERMS[0],
  school = state?.activeSchool || DEFAULT_SCHOOL,
) {
  if (activeMode !== 'guest' || state.isAuthenticated) return;

  const activeSchool = normalizeSchoolValue(school);
  const storedSnapshot =
    readStoredSnapshot(true) || createEmptyStoredSnapshot(activeSchool);

  storedSnapshot.activeSchool = activeSchool;
  storedSnapshot.schools[activeSchool] = createStoredSchoolSnapshot(
    courses,
    sortBy,
    activeTerm,
    activeSchool,
  );

  localStorage.setItem(guestKey(), JSON.stringify(storedSnapshot));
  markUnsaved(false);
}

// Cancels any delayed sync that has not been sent to the backend yet.
function clearPendingSync() {
  if (syncTimer !== null) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

function setAuthenticatedState(authenticated, username = '') {
  state.isAuthenticated = Boolean(authenticated);
  state.username = authenticated ? String(username || '') : '';
  authRedirectInProgress = false;

  if (typeof updateAuthUI === 'function') {
    updateAuthUI();
  }
}

async function loadSessionState() {
  const response = await fetch(BACKEND + '/session', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Account status unavailable.');
  const payload = await response.json();
  if (typeof payload?.authenticated !== 'boolean' || (payload.authenticated && !payload.scope)) {
    throw new Error('Account status unavailable.');
  }
  return payload;
}

async function loadBackendCoursesBySchool(school = DEFAULT_SCHOOL) {
  const activeSchool = normalizeSchoolValue(school);
  const params = new URLSearchParams({ school: activeSchool });
  const response = await fetch(`${BACKEND}/courses?${params.toString()}`, {
    credentials: 'same-origin',
    headers: accountHeaders(),
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`Failed to load ${getSchoolLabel(activeSchool)} courses: ${response.status}`);
  }

  const backendCourses = await response.json();
  const courses = [];

  for (const course of backendCourses) {
    const sectionResponse = await fetch(
      `${BACKEND}/courses/${course.id}/sections`,
      {
        credentials: 'same-origin',
        headers: accountHeaders(),
        cache: 'no-store',
      },
    );

    if (!sectionResponse.ok) {
      throw new Error(
        `Failed to load sections for course ${course.id}: ${sectionResponse.status}`,
      );
    }

    const sections = await sectionResponse.json();
    courses.push({
      id: String(course.id),
      school: normalizeSchoolValue(course.school, activeSchool),
      code: course.code,
      colorIndex: course.color_index,
      expanded: false,
      sections: sections.map((section) => ({
        ...section,
        id: String(section.id),
        meetings: section.meetings.map((meeting) => ({
          ...meeting,
          id: String(meeting.id),
        })),
      })),
    });
  }

  return courses;
}

// Guests use browser storage only. An account always loads from the API.
function saveState() {
  clearPendingSync();
  if (activeMode === 'guest') {
    try {
      writeLocalState(state.courses, state.sortBy, state.activeTerm, state.activeSchool);
    } catch {
      markUnsaved(true);
      setCourseSearchStatus('Browser storage unavailable. Keep this tab open to retain edits.', 'error');
    }
  } else if (activeMode === 'account' && state.isAuthenticated) {
    revision++;
    markUnsaved(true);
    syncTimer = setTimeout(syncToBackend, 1000);
  }
}

async function loadState(school) {
  const current = await loadSessionState();
  const nextMode = current.authenticated ? 'account' : 'guest';
  if (activeMode !== 'loading' && (nextMode !== activeMode || current.scope !== accountScope)) {
    throw new Error('Session changed. Reload before continuing.');
  }
  accountScope = current.authenticated ? current.scope : '';
  const previousSchool = !current.authenticated && !school ? readStoredSnapshot()?.activeSchool : '';
  const activeSchool = normalizeSchoolValue(school || previousSchool, DEFAULT_SCHOOL);
  const snapshot = current.authenticated
    ? createStoredSchoolSnapshot(await loadBackendCoursesBySchool(activeSchool), 'default', TERMS[0], activeSchool)
    : readStoredSchoolState(activeSchool);

  activeMode = nextMode;
  setAuthenticatedState(current.authenticated, current.username);
  return { ...snapshot, activeSchool };
}

async function getCoursesBySchool(school = DEFAULT_SCHOOL) {
  return loadState(normalizeSchoolValue(school));
}

// Fetches one exact course by code from the selected school's provider route.
async function searchCourseByCode(courseCode, school = state?.activeSchool || DEFAULT_SCHOOL) {
  const activeSchool = normalizeSchoolValue(school);
  const response = await fetch(`${BACKEND}/ttb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ courseCode, school: activeSchool }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      payload?.error || `Failed to load course "${courseCode}".`,
    );
  }

  return payload?.course || null;
}

// Fetches autocomplete suggestions for the current course search text.
async function fetchCourseSuggestions(
  query,
  limit = COURSE_SUGGESTION_LIMIT,
  school = state?.activeSchool || DEFAULT_SCHOOL,
) {
  const activeSchool = normalizeSchoolValue(school);
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
    school: activeSchool,
  });
  const response = await fetch(`${BACKEND}/ttb/suggestions?${params.toString()}`, {
    credentials: 'include',
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      payload?.error || `Failed to load suggestions for "${query}".`,
    );
  }

  return {
    suggestions: Array.isArray(payload?.suggestions) ? payload.suggestions : [],
    message: payload?.message || '',
    school: normalizeSchoolValue(payload?.school, activeSchool),
  };
}

async function syncCoursesToBackend(courses, school, scope) {
  if (!state.isAuthenticated || scope !== accountScope || activeMode !== 'account') return false;
  const activeSchool = normalizeSchoolValue(school);
  const response = await fetch(BACKEND + '/courses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Planner-Scope': scope },
    credentials: 'same-origin',
    body: JSON.stringify({
      school: activeSchool,
      courses: courses.map((course) => ({
        ...course,
        school: activeSchool,
      })),
    }),
  });

  return response.ok;
}

// Serialize saves so a slow response cannot overwrite newer changes.
function syncToBackend() {
  clearPendingSync();
  if (!hasLocalChanges || activeMode !== 'account' || queuedRevision === revision) {
    return pendingWrite;
  }
  const courses = JSON.parse(JSON.stringify(state.courses));
  const school = state.activeSchool;
  const scope = accountScope;
  const submitted = revision;
  queuedRevision = submitted;
  pendingWrite = pendingWrite.then(async () => {
    const saved = await syncCoursesToBackend(courses, school, scope).catch(() => false);
    if (queuedRevision === submitted) queuedRevision = null;
    if (saved && revision === submitted && scope === accountScope) markUnsaved(false);
    if (!saved && revision === submitted && scope === accountScope) {
      setCourseSearchStatus('Changes were not saved. Check your account before continuing.', 'error');
    }
    return saved;
  });
  return pendingWrite;
}

async function logoutUser() {
  clearPendingSync();
  const response = await fetch('/logout', {
    method: 'POST',
    headers: accountHeaders(),
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error('Logout failed.');
  markUnsaved(false);
  accountScope = '';
  activeMode = 'loading';
  setAuthenticatedState(false);
}
