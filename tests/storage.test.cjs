const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../frontend/static/js/storage.js'), 'utf8');
const guest = { authenticated: false, scope: '', username: '' };
const signedIn = { authenticated: true, scope: 'fixture-session', username: 'synthetic' };
const oldKey = 'legacy-mixed';
const currentKey = oldKey + ':guest:v2:fixture';
const ok = value => ({ ok: true, json: async () => value });

function browser(session = guest, entries = new Map()) {
  const calls = [];
  const listeners = new Map();
  const events = {
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  const context = {
    document: { cookie: 'guest=fixture', ...events },
    window: events,
    state: { activeSchool: 'uoft', courses: [], isAuthenticated: false },
    STORAGE_KEY: oldKey,
    GUEST_COOKIE_NAME: 'guest',
    DEFAULT_SCHOOL: 'uoft',
    SCHOOL_OPTIONS: [{ id: 'uoft' }, { id: 'mac' }],
    TERMS: ['Fall', 'Winter', 'Summer'],
    normalizeSchoolValue: value => value || 'uoft',
    normalizeTermValue: value => value || 'Fall',
    getSchoolLabel: school => school,
    setCourseSearchStatus() {},
    localStorage: { getItem: k => entries.get(k), setItem: (k, v) => entries.set(k, v) },
    URLSearchParams,
    setTimeout() { return 1; },
    clearTimeout() {},
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      if (url === '/api/session') return ok(context.session);
      return context.respond(url, init);
    },
    session,
    respond: () => ok([]),
  };
  const api = vm.runInNewContext(source + `
    ;({ loadState, saveState, writeLocalState, syncToBackend, logoutUser, state })
  `, context);
  return { ...api, context, calls, entries, listeners };
}

test('guest edits survive account access, do not auto-upload, and remain per school', async () => {
  const app = browser();
  app.entries.set(oldKey, JSON.stringify({ courses: [{ code: 'AMBIGUOUS' }] }));
  assert.equal((await app.loadState()).courses.length, 0);
  app.state.courses = [{ code: 'GUEST' }];
  app.saveState();
  app.writeLocalState([{ code: 'SECOND' }], 'default', 'Winter', 'mac');
  assert.equal(app.calls.length, 1);
  const before = [...app.entries];
  const account = browser(signedIn, app.entries);
  assert.equal((await account.loadState()).courses.length, 0);
  assert.equal(account.calls.some(call => call.method === 'POST'), false);
  account.writeLocalState([{ code: 'PRIVATE' }]);
  account.state.courses = [{ code: 'PRIVATE' }];
  account.saveState();
  assert.equal(await account.syncToBackend(), true);
  await account.logoutUser();
  assert.deepEqual([...app.entries], before);
  assert.equal((await app.loadState('uoft')).courses[0].code, 'GUEST');
  assert.equal((await app.loadState('mac')).courses[0].code, 'SECOND');
});

test('all private reads, writes and logout use the current same-origin session scope', async () => {
  const app = browser(signedIn);
  app.context.respond = url => ok(url.includes('?') ? [{ id: 5, code: 'PRIVATE' }] : []);
  app.state.courses = (await app.loadState()).courses;
  app.saveState();
  await app.syncToBackend();
  await app.logoutUser();
  assert.equal(app.calls.length, 5);
  for (const call of app.calls.slice(1)) {
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers['X-Planner-Scope'], signedIn.scope);
  }
  assert.equal(app.entries.size, 0);
  assert.equal(app.state.isAuthenticated, false);
});

test('a partial read or account switch cannot replace data with a guest snapshot', async () => {
  const app = browser(signedIn);
  app.context.respond = url => url.includes('?') ? ok([{ id: 5 }]) : { ok: false, status: 404 };
  await assert.rejects(app.loadState());
  app.saveState();
  await app.syncToBackend();
  assert.equal(app.calls.some(call => call.method === 'POST'), false);
  app.context.respond = () => ok([]);
  await app.loadState();
  app.context.session = { ...signedIn, scope: 'other' };
  await assert.rejects(app.loadState('mac'));
  app.context.session = guest;
  await assert.rejects(app.loadState('mac'));
  assert.equal(app.entries.size, 0);
});

test('failed save and logout keep signed-in state and do not write guest data', async () => {
  const app = browser(signedIn);
  await app.loadState();
  app.context.respond = () => ({ ok: false, status: 409 });
  app.saveState();
  assert.equal(await app.syncToBackend(), false);
  await assert.rejects(app.logoutUser());
  assert.equal(app.state.isAuthenticated, true);
  assert.equal(app.entries.size, 0);
});

test('guest cache parsing failure preserves the original bytes', async () => {
  const app = browser();
  app.entries.set(currentKey, '{broken');
  await app.loadState();
  app.saveState();
  assert.equal(app.entries.get(currentKey), '{broken');
  assert.equal(app.listeners.has('beforeunload'), true);
});

test('refresh guard covers delayed and in-flight writes without duplicating a save', async () => {
  const app = browser(signedIn);
  await app.loadState();
  assert.equal(app.listeners.size, 0);
  let finish;
  app.context.respond = () => new Promise(resolve => { finish = resolve; });
  app.state.courses = [{ code: 'EDIT' }];
  app.saveState();
  let blocked = false;
  const event = { preventDefault() { blocked = true; } };
  app.listeners.get('beforeunload')(event);
  assert.equal(blocked, true);
  assert.equal(event.returnValue, true);
  app.context.document.visibilityState = 'hidden';
  app.listeners.get('visibilitychange')();
  await Promise.resolve();
  assert.equal(app.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(app.listeners.has('beforeunload'), true);
  const pending = app.syncToBackend();
  finish(ok({}));
  assert.equal(await pending, true);
  assert.equal(app.listeners.size, 0);
  assert.equal(app.calls.filter(call => call.method === 'POST').length, 1);
});

test('only the latest revision can clear the guard; failed saves remain retryable', async () => {
  const app = browser(signedIn);
  await app.loadState();
  let finishFirst;
  app.context.respond = () => new Promise(resolve => { finishFirst = resolve; });
  app.state.courses = [{ code: 'FIRST' }];
  app.saveState();
  const first = app.syncToBackend();
  await Promise.resolve();
  app.state.courses[0].code = 'SECOND';
  app.saveState();
  const second = app.syncToBackend();
  assert.equal(app.calls.filter(call => call.method === 'POST').length, 1);
  app.context.respond = () => ({ ok: false, status: 503 });
  finishFirst(ok({}));
  assert.equal(await first, true);
  assert.equal(app.listeners.has('beforeunload'), true);
  assert.equal(await second, false);
  assert.equal(app.listeners.has('beforeunload'), true);
  app.context.respond = () => ok({});
  app.context.document.visibilityState = 'hidden';
  app.listeners.get('visibilitychange')();
  assert.equal(await app.syncToBackend(), true);
  assert.equal(app.listeners.size, 0);
  const bodies = app.calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body));
  assert.deepEqual(bodies.map(body => body.courses[0].code), ['FIRST', 'SECOND', 'SECOND']);
  assert.equal(app.entries.size, 0);
});
