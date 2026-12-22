/* Scrapbook — a tiny JSON Schema validator (the subset we need) plus a tolerant "find the JSON in this reply" helper.
 * No dependencies. validate() returns a list of plain-English problems, which is also what we send back to the model on a retry.
 * Supported: type (string|number|integer|boolean|array|object|null, or a list of them), enum, const, minLength, maxLength, pattern,
 * minimum, maximum, minItems, maxItems, items, properties, required, additionalProperties (false or a schema). */
(function (root) {
  'use strict';

  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
    return typeof v; // string | boolean | object | undefined
  }

  function typeMatches(want, v) {
    const got = typeOf(v);
    if (want === 'number') return got === 'number' || got === 'integer';
    return want === got;
  }

  function show(v) {
    let s;
    try { s = JSON.stringify(v); } catch (e) { s = String(v); }
    if (s === undefined) s = String(v);
    return s.length > 60 ? s.slice(0, 57) + '…' : s;
  }

  function walk(schema, value, path, errors) {
    if (!schema || typeof schema !== 'object') return;

    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some((t) => typeMatches(t, value))) {
        errors.push(path + ': expected ' + types.join(' or ') + ' but got ' + typeOf(value) + (value === undefined ? '' : ' (' + show(value) + ')'));
        return; // the rest of the checks would only add noise
      }
    }
    if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) {
      errors.push(path + ': must be ' + show(schema.const) + ' (got ' + show(value) + ')');
    }
    if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
      errors.push(path + ': must be one of ' + schema.enum.map(show).join(', ') + ' (got ' + show(value) + ')');
    }

    if (typeof value === 'string') {
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(path + ': must be at least ' + schema.minLength + ' characters (got ' + value.length + ')');
      if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(path + ': must be at most ' + schema.maxLength + ' characters (got ' + value.length + ')');
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(path + ': must match pattern ' + schema.pattern + ' (got ' + show(value) + ')');
    }

    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(path + ': must be at least ' + schema.minimum + ' (got ' + value + ')');
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(path + ': must be at most ' + schema.maximum + ' (got ' + value + ')');
    }

    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(path + ': needs at least ' + schema.minItems + ' items (got ' + value.length + ')');
      if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(path + ': allows at most ' + schema.maxItems + ' items (got ' + value.length + ')');
      if (schema.items) value.forEach((item, i) => walk(schema.items, item, path + '[' + i + ']', errors));
    }

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const props = schema.properties || {};
      for (const key of schema.required || []) {
        if (!(key in value)) errors.push(path + ': missing required property "' + key + '"');
      }
      for (const key of Object.keys(value)) {
        if (key in props) walk(props[key], value[key], path + '.' + key, errors);
        else if (schema.additionalProperties === false) errors.push(path + ': unexpected property "' + key + '"');
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') walk(schema.additionalProperties, value[key], path + '.' + key, errors);
      }
    }
  }

  /** @returns {{ok: boolean, errors: string[]}} */
  function validate(schema, value) {
    const errors = [];
    walk(schema, value, '$', errors);
    return { ok: errors.length === 0, errors };
  }

  /**
   * Pull a JSON value out of a model reply. Accepts bare JSON, ```json fenced blocks, and JSON with chatter around it.
   * @returns {{ok: true, value: any} | {ok: false, error: string}}
   */
  function extractJson(text) {
    const raw = String(text === undefined || text === null ? '' : text).trim();
    if (!raw) return { ok: false, error: 'The reply was empty.' };
    const candidates = [raw];
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
    if (fence) candidates.push(fence[1].trim());
    const a = raw.indexOf('{'), z = raw.lastIndexOf('}');
    if (a >= 0 && z > a) candidates.push(raw.slice(a, z + 1));
    const b = raw.indexOf('['), y = raw.lastIndexOf(']');
    if (b >= 0 && y > b) candidates.push(raw.slice(b, y + 1));
    let firstError = '';
    for (const c of candidates) {
      try { return { ok: true, value: JSON.parse(c) }; } catch (e) { if (!firstError) firstError = e.message; }
    }
    return { ok: false, error: 'The reply is not valid JSON (' + firstError + ').' };
  }

  const api = { validate, extractJson };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
