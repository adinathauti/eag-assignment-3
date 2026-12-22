/* Scrapbook — minimal ZIP writer (store method, no compression). Enough for a folder of Markdown files. */
(function (root) {
  'use strict';

  let TABLE = null;
  function crcTable() {
    if (TABLE) return TABLE;
    TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c >>> 0;
    }
    return TABLE;
  }

  function crc32(bytes) {
    const t = crcTable();
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(date) {
    const year = Math.max(1980, date.getFullYear());
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    return { time, day };
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    return new TextEncoder().encode(String(data));
  }

  /**
   * files: [{ name: 'Folder/file.md', data: string | Uint8Array }]. Names use "/" and are stored as UTF-8.
   * Returns a Uint8Array containing the .zip file.
   */
  function createZip(files, when) {
    const { time, day } = dosDateTime(when || new Date());
    const chunks = [];
    const central = [];
    let offset = 0;
    const push = (u8) => { chunks.push(u8); offset += u8.length; };

    for (const f of files) {
      const name = toBytes(String(f.name).replace(/\\/g, '/').replace(/^\/+/, ''));
      const data = toBytes(f.data);
      const crc = crc32(data);

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);        // version needed
      local.setUint16(6, 0x0800, true);    // flags: UTF-8 names
      local.setUint16(8, 0, true);         // method: stored
      local.setUint16(10, time, true);
      local.setUint16(12, day, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true);
      const headerOffset = offset;
      push(new Uint8Array(local.buffer)); push(name); push(data);

      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);            // version made by
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true);
      c.setUint16(12, time, true);
      c.setUint16(14, day, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true);
      c.setUint32(24, data.length, true);
      c.setUint16(28, name.length, true);
      c.setUint32(42, headerOffset, true);
      central.push(new Uint8Array(c.buffer), name);
    }

    const centralStart = offset;
    for (const part of central) push(part);
    const centralSize = offset - centralStart;

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, centralStart, true);
    push(new Uint8Array(end.buffer));

    const out = new Uint8Array(offset);
    let p = 0;
    for (const ch of chunks) { out.set(ch, p); p += ch.length; }
    return out;
  }

  const api = { crc32, createZip };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
