/* Scrapbook — page metadata (title, authors, date, site, DOI) for citations. */
(function (root) {
  'use strict';

  /** "2024-03-05T10:00:00Z" / "March 5, 2024" / "2024/03" -> "2024-03-05" | "2024-03" | "2024" | "". */
  function normalizeDate(s) {
    if (!s) return '';
    s = String(s).trim();
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    m = s.match(/^(\d{4})[-/.](\d{1,2})$/);
    if (m) return m[1] + '-' + m[2].padStart(2, '0');
    if (/^\d{4}$/.test(s)) return s;
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const p = (n) => String(n).padStart(2, '0');
      return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
    }
    return '';
  }

  /** "By Jane Doe and John Smith" -> ["Jane Doe", "John Smith"]. Rejects URLs and absurdly long strings. */
  function splitAuthors(s) {
    if (!s) return [];
    s = String(s).replace(/\s+/g, ' ').trim();
    if (!s || s.length > 200 || /^https?:\/\//i.test(s)) return [];
    s = s.replace(/^by\s+/i, '');
    const parts = s.split(/\s*;\s*|\s+and\s+|\s+&\s+/i).map((x) => x.trim()).filter(Boolean);
    // "Jane Doe, John Smith" is two people; "Smith, John" is one (Last, First) — split only when every part has 2+ words.
    return parts.flatMap((p) => {
      const bits = p.split(/\s*,\s*/).filter(Boolean);
      return bits.length > 1 && bits.every((b) => b.trim().split(/\s+/).length >= 2) ? bits : [p];
    });
  }

  function uniq(list) {
    const seen = new Set();
    return list.filter((x) => { const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  }

  const ARTICLE_TYPES = /^(Article|NewsArticle|BlogPosting|ScholarlyArticle|TechArticle|Report|WebPage|Review|CreativeWork)$/i;

  function flattenJsonLd(value, out) {
    if (Array.isArray(value)) { value.forEach((v) => flattenJsonLd(v, out)); return out; }
    if (value && typeof value === 'object') {
      out.push(value);
      if (value['@graph']) flattenJsonLd(value['@graph'], out);
    }
    return out;
  }

  function nameOf(v) {
    if (!v) return [];
    if (typeof v === 'string') return splitAuthors(v);
    if (Array.isArray(v)) return v.flatMap(nameOf);
    if (typeof v === 'object' && v.name) return splitAuthors(v.name);
    return [];
  }

  /** Pull citation-relevant fields out of parsed JSON-LD documents. */
  function pickFromJsonLd(docs) {
    const nodes = flattenJsonLd(docs, []);
    const typeOf = (n) => [].concat(n['@type'] || []).join(',');
    const candidate = nodes.find((n) => ARTICLE_TYPES.test(typeOf(n).split(',')[0] || '') && (n.headline || n.author || n.datePublished)) ||
      nodes.find((n) => n.author || n.datePublished);
    if (!candidate) return { authors: [], published: '', title: '', publisher: '' };
    return {
      authors: uniq(nameOf(candidate.author)),
      published: normalizeDate(candidate.datePublished || candidate.dateCreated || ''),
      title: typeof candidate.headline === 'string' ? candidate.headline.trim() : '',
      publisher: nameOf(candidate.publisher)[0] || '',
    };
  }

  /** Read metadata from a live document. */
  function extractMetadata(doc, url) {
    const one = (names) => {
      for (const n of names) {
        const el = doc.querySelector('meta[name="' + n + '" i], meta[property="' + n + '" i], meta[itemprop="' + n + '" i]');
        const v = el && el.getAttribute('content');
        if (v && v.trim()) return v.trim().replace(/\s+/g, ' ');
      }
      return '';
    };
    const all = (name) => [...doc.querySelectorAll('meta[name="' + name + '" i], meta[property="' + name + '" i]')]
      .map((e) => (e.getAttribute('content') || '').trim()).filter(Boolean);

    const ld = [];
    doc.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
      try { ld.push(JSON.parse(s.textContent)); } catch (e) { /* ignore malformed JSON-LD */ }
    });
    const j = pickFromJsonLd(ld);

    let authors = all('citation_author').flatMap(splitAuthors);
    if (!authors.length) authors = splitAuthors(one(['author', 'article:author', 'og:article:author', 'dc.creator', 'twitter:creator']));
    if (!authors.length) authors = j.authors;
    authors = uniq(authors).slice(0, 12);

    let published = normalizeDate(one(['citation_publication_date', 'citation_date', 'article:published_time',
      'og:article:published_time', 'datePublished', 'dc.date.issued', 'dc.date', 'date', 'pubdate']));
    if (!published) published = j.published;
    if (!published) {
      const t = doc.querySelector('article time[datetime], time[itemprop="datePublished"][datetime]');
      published = normalizeDate(t && t.getAttribute('datetime'));
    }

    const doi = one(['citation_doi', 'dc.identifier.doi']).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:/i, '');
    const journal = one(['citation_journal_title', 'prism.publicationName']);
    const citationTitle = one(['citation_title']);
    const title = citationTitle || one(['og:title', 'twitter:title']) || j.title ||
      (doc.title || '').replace(/\s+/g, ' ').trim() || url;

    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { /* keep empty */ }
    const siteName = one(['og:site_name', 'application-name']) || j.publisher || host;

    return {
      url, title, authors, siteName, published,
      description: one(['og:description', 'description', 'twitter:description']).slice(0, 500),
      doi, journal, entryType: citationTitle && (journal || doi) ? 'article' : 'misc',
    };
  }

  const api = { normalizeDate, splitAuthors, pickFromJsonLd, extractMetadata };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
