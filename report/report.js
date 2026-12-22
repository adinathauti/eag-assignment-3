/* Scrapbook — renders the printable report for ?session=<id> from local storage. */
(async () => {
  'use strict';
  const S = self.Scrapbook;
  const root = document.getElementById('report');
  document.getElementById('print').addEventListener('click', () => window.print());

  const id = new URLSearchParams(location.search).get('session');
  const got = await chrome.storage.local.get('scrapbook');
  const state = got.scrapbook;
  const session = state && state.sessions && state.sessions[id];
  if (!session) {
    root.textContent = 'This session no longer exists.';
    return;
  }
  document.title = 'Scrapbook — ' + session.name;
  const html = S.renderReport(session, S.sourcesOf(state, id), Date.now()); // all user text is HTML-escaped inside renderReport
  root.innerHTML = html;
})();
