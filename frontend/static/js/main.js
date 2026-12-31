// Block edits until the session and its complete timetable have loaded.
async function init() {
  document.body.inert = true;
  try {
    const stored = await loadState();
    renderGridBackground();
    applyLoadedTimetableState(stored);
  } catch {
    const notice = document.createElement('p');
    notice.textContent = 'Timetable unavailable. Reload to try again. No changes have been saved.';
    const retry = document.createElement('button');
    retry.textContent = 'Reload';
    retry.addEventListener('click', () => window.location.reload());
    document.body.replaceChildren(notice, retry);
  } finally {
    document.body.inert = false;
  }
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
init();
