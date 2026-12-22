const test = require('node:test');
const assert = require('node:assert/strict');
const { createZip, crc32 } = require('../lib/zip');

/** Independent minimal ZIP reader: walks the central directory and verifies sizes and CRCs. */
function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  assert.ok(eocd >= 0, 'EOCD not found');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = {};
  for (let n = 0; n < count; n++) {
    assert.equal(dv.getUint32(p, true), 0x02014b50);
    const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true), size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    assert.equal(method, 0);
    assert.equal(flags & 0x0800, 0x0800);
    assert.equal(dv.getUint32(off, true), 0x04034b50);
    const lNameLen = dv.getUint16(off + 26, true), lExtra = dv.getUint16(off + 28, true);
    const data = bytes.subarray(off + 30 + lNameLen + lExtra, off + 30 + lNameLen + lExtra + size);
    assert.equal(crc32(data), crc, 'CRC mismatch for ' + name);
    out[name] = new TextDecoder().decode(data);
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

test('crc32 known vector', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('zip round trip with unicode names and nested folders', () => {
  const files = [
    { name: 'Vault/Index.md', data: '# Hello\n' },
    { name: 'Vault/Sources/Café ☕ notes.md', data: 'naïve — “quotes” 日本語' },
    { name: 'Vault/empty.txt', data: '' },
  ];
  const got = readZip(createZip(files, new Date(2026, 11, 21, 10, 30, 0)));
  assert.deepEqual(Object.keys(got), files.map((f) => f.name));
  assert.equal(got['Vault/Index.md'], '# Hello\n');
  assert.equal(got['Vault/Sources/Café ☕ notes.md'], 'naïve — “quotes” 日本語');
  assert.equal(got['Vault/empty.txt'], '');
});

test('zip is readable by the system unzip tooling', (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrapbook-zip-'));
  fs.writeFileSync(path.join(dir, 'v.zip'), createZip([{ name: 'V/Sources/a b.md', data: 'hi there' }, { name: 'V/Index.md', data: 'idx' }]));
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir);
  // Windows 10+ ships bsdtar (reads zip) in System32; elsewhere use unzip. (Git-bash's GNU tar cannot read zip.)
  const r = process.platform === 'win32'
    ? spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', 'v.zip', '-C', 'out'], { cwd: dir })
    : spawnSync('unzip', ['-q', 'v.zip', '-d', 'out'], { cwd: dir });
  if (r.error) return t.skip('no system unzip tool available: ' + r.error.code);
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(fs.readFileSync(path.join(outDir, 'V', 'Sources', 'a b.md'), 'utf8'), 'hi there');
  assert.equal(fs.readFileSync(path.join(outDir, 'V', 'Index.md'), 'utf8'), 'idx');
});
