/* Scrapbook — BibTeX generation (plain @misc for web pages, @article when the page has scholarly metadata). */
(function (root) {
  'use strict';

  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const STOP = new Set(['a', 'an', 'the', 'of', 'on', 'in', 'and', 'for', 'to', 'with', 'how', 'why', 'what', 'is', 'are',
    'at', 'by', 'from', 'about', 'your', 'you', 'we', 'our']);

  /** Escape characters that are special in BibTeX/LaTeX text fields. */
  function escapeBib(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, ' ').trim()
      .replace(/\\/g, '\\textbackslash{}')
      .replace(/([{}%&$#_])/g, '\\$1')
      .replace(/~/g, '\\textasciitilde{}')
      .replace(/\^/g, '\\textasciicircum{}');
  }

  function asciiFold(s) {
    return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]/g, '');
  }

  function lastName(author) {
    if (author.includes(',')) return author.split(',')[0].trim();
    const parts = author.trim().split(/\s+/);
    return parts[parts.length - 1];
  }

  /** "Jane Q. Doe" -> "Doe, Jane Q."; "Doe, Jane" stays; a single token (an organisation) -> "{NASA}". */
  function bibAuthor(name) {
    name = name.replace(/\s+/g, ' ').trim();
    if (!name) return '';
    if (name.includes(',')) return escapeBib(name);
    const parts = name.split(' ');
    if (parts.length === 1) return '{' + escapeBib(name) + '}';
    const last = parts.pop();
    return escapeBib(last + ', ' + parts.join(' '));
  }

  function firstWord(title) {
    const words = String(title || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return words.find((w) => !STOP.has(w) && w.length > 2) || words[0] || '';
  }

  /** Unique, readable cite key like "doe2024attention". `used` is a Set that gets the new key added. */
  function citeKey(source, used) {
    used = used || new Set();
    const a = source.authors && source.authors[0];
    let base = asciiFold(a ? lastName(a) : (source.siteName || '')).toLowerCase();
    if (!base) base = 'source';
    const year = (source.published || source.accessed || '').slice(0, 4);
    let key = base + year + asciiFold(firstWord(source.title));
    if (used.has(key)) {
      let i = 0;
      let candidate;
      do { candidate = key + String.fromCharCode(97 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : ''); i++; } while (used.has(candidate));
      key = candidate;
    }
    used.add(key);
    return key;
  }

  function field(name, value) {
    return value ? '  ' + name + ' = {' + value + '},' : '';
  }

  /** One BibTeX entry. */
  function toBibtex(source, key) {
    const isArticle = source.entryType === 'article';
    const pub = String(source.published || '');
    const year = pub.slice(0, 4);
    const monthNum = parseInt(pub.slice(5, 7), 10);
    const month = monthNum >= 1 && monthNum <= 12 ? MONTHS[monthNum - 1] : '';
    const url = String(source.url || '').replace(/[{}\s]/g, (c) => encodeURIComponent(c));

    const lines = [];
    lines.push('@' + (isArticle ? 'article' : 'misc') + '{' + key + ',');
    lines.push(field('author', (source.authors || []).map(bibAuthor).filter(Boolean).join(' and ')));
    lines.push(field('title', '{' + escapeBib(source.title) + '}')); // double braces keep capitalisation
    if (isArticle) lines.push(field('journal', escapeBib(source.journal)));
    lines.push(field('year', year));
    if (month) lines.push('  month = ' + month + ',');
    if (!isArticle) lines.push(field('howpublished', escapeBib(source.siteName)));
    lines.push(field('doi', escapeBib(source.doi).replace(/\\_/g, '_')));
    lines.push(field('url', url));
    lines.push(field('urldate', source.accessed));
    const body = lines.filter(Boolean);
    body[body.length - 1] = body[body.length - 1].replace(/,$/, '');
    body.push('}');
    return body.join('\n');
  }

  /** All entries for a list of sources. Returns { text, keys } where keys maps source.id -> cite key. */
  function toBibtexAll(sources) {
    const used = new Set();
    const keys = {};
    const entries = sources.map((s) => {
      keys[s.id] = citeKey(s, used);
      return toBibtex(s, keys[s.id]);
    });
    return { text: entries.join('\n\n') + (entries.length ? '\n' : ''), keys };
  }

  /** Human-readable one-line citation (used in notes and the printable report). */
  function formatCitation(source) {
    const authors = (source.authors || []).map((a) => a.trim()).filter(Boolean);
    const who = authors.length > 2 ? authors[0] + ' et al.' : authors.join(' and ');
    const parts = [];
    if (who) parts.push(who + '.');
    parts.push('"' + (source.title || source.url) + '."');
    const venue = source.entryType === 'article' && source.journal ? source.journal : source.siteName;
    if (venue) parts.push(venue + '.');
    if (source.published) parts.push(source.published + '.');
    parts.push(source.url + '.');
    if (source.accessed) parts.push('Accessed ' + source.accessed + '.');
    return parts.join(' ');
  }

  const api = { escapeBib, bibAuthor, citeKey, toBibtex, toBibtexAll, formatCitation };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
