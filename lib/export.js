/* Scrapbook — assembles exports: the Obsidian vault (as a zip), references.bib, and the printable report HTML. */
(function (root) {
  'use strict';
  const dep = typeof require === 'function'
    ? { ...require('./bibtex'), ...require('./markdown'), ...require('./zip') }
    : root.Scrapbook;

  const COLORS = { yellow: '#f5c518', green: '#4caf50', blue: '#2f7de1', pink: '#e8579a', orange: '#f08a24' };

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Files for the vault: folder "Scrapbook - <session>" with Index.md, Sources/*.md and references.bib. */
  function buildVault(session, sources, now) {
    now = now || Date.now();
    const bib = dep.toBibtexAll(sources);
    const names = dep.uniqueNames(sources.map((s) => s.title));
    const folder = dep.safeFilename('Scrapbook - ' + session.name, 100);
    const entries = sources.map((s, i) => ({ source: s, name: names[i] }));
    const files = [];
    files.push({ name: folder + '/Index.md', data: dep.indexNote(session, entries, bib.keys, now) });
    for (const e of entries) {
      const key = bib.keys[e.source.id];
      files.push({ name: folder + '/Sources/' + e.name + '.md', data: dep.sourceNote(e.source, key, dep.toBibtex(e.source, key), session) });
    }
    files.push({ name: folder + '/references.bib', data: bib.text });
    return { folder, files, bibtex: bib.text };
  }

  function buildVaultZip(session, sources, now) {
    const v = buildVault(session, sources, now);
    return { filename: v.folder + '.zip', bytes: dep.createZip(v.files, new Date(now || Date.now())) };
  }

  /** HTML body for the printable report (styled by report/report.css). */
  function renderReport(session, sources, now) {
    const bib = dep.toBibtexAll(sources);
    const clippings = sources.reduce((n, s) => n + s.highlights.length, 0);
    const out = [];
    out.push('<header class="cover"><h1>' + esc(session.name) + '</h1>');
    out.push('<p class="meta">' + sources.length + ' source' + (sources.length === 1 ? '' : 's') + ' · ' + clippings +
      ' clipping' + (clippings === 1 ? '' : 's') + ' · exported ' + esc(dep.stamp(now || Date.now())) + '</p>');
    if (session.note && session.note.trim()) out.push('<div class="session-note">' + esc(session.note.trim()).replace(/\n/g, '<br>') + '</div>');
    out.push('</header>');

    if (sources.length) {
      out.push('<nav class="toc"><h2>Sources</h2><ol>');
      sources.forEach((s, i) => out.push('<li><a href="#s' + i + '">' + esc(s.title) + '</a> <span class="muted">' +
        esc([s.siteName, s.published].filter(Boolean).join(', ')) + '</span></li>'));
      out.push('</ol></nav>');
    }

    sources.forEach((s, i) => {
      out.push('<section class="source" id="s' + i + '">');
      out.push('<h2>' + esc(s.title) + '</h2>');
      const meta = [(s.authors || []).join(', '), s.siteName, s.published].filter(Boolean).join(' · ');
      out.push('<p class="meta">' + esc(meta) + (meta ? '<br>' : '') + '<a href="' + esc(s.url) + '">' + esc(s.url) + '</a></p>');
      if (s.note && s.note.trim()) out.push('<div class="page-note">' + esc(s.note.trim()).replace(/\n/g, '<br>') + '</div>');
      for (const h of s.highlights) {
        out.push('<blockquote style="border-color:' + (COLORS[h.color] || COLORS.yellow) + '"><p>' + esc(h.quote) + '</p></blockquote>');
        if (h.note && h.note.trim()) out.push('<p class="clip-note">' + esc(h.note.trim()).replace(/\n/g, '<br>') + '</p>');
      }
      if (!s.highlights.length && !(s.note && s.note.trim())) out.push('<p class="muted">No clippings or notes.</p>');
      out.push('<p class="citation"><strong>Cite:</strong> ' + esc(dep.formatCitation(s)) + ' <code>' + esc(bib.keys[s.id]) + '</code></p>');
      out.push('</section>');
    });

    out.push('<section class="bibliography"><h2>References (BibTeX)</h2><pre>' + esc(bib.text) + '</pre></section>');
    return out.join('\n');
  }

  const api = { esc, buildVault, buildVaultZip, renderReport };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
