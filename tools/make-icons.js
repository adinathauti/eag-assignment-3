// Generates the extension icons (no dependencies): a blue rounded square with a white page and a yellow highlighter stripe.
// Usage: node tools/make-icons.js   (writes icons/icon16.png ... icon128.png)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

// Colour at a point in unit coordinates (0..1), or null for transparent.
function sample(u, v) {
  if (!inRoundRect(u, v, 0.02, 0.02, 0.98, 0.98, 0.22)) return null;
  let col = [47, 99, 224, 255];                                   // blue tile
  if (inRoundRect(u, v, 0.24, 0.16, 0.76, 0.84, 0.07)) {           // white page
    col = [250, 251, 255, 255];
    if (v > 0.30 && v < 0.38 && u < 0.64) col = [196, 204, 222, 255];   // text line
    if (v > 0.44 && v < 0.62) col = [255, 214, 10, 255];                 // highlighter stripe
    if (v > 0.68 && v < 0.75 && u < 0.58) col = [196, 204, 222, 255];   // text line
  }
  return col;
}

function pixel(x, y, size) {
  const N = 4; // 4x4 supersampling for smooth edges
  let r = 0, g = 0, b = 0, a = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const c = sample((x + (i + 0.5) / N) / size, (y + (j + 0.5) / N) / size);
    if (c) { r += c[0]; g += c[1]; b += c[2]; a += c[3]; }
  }
  const n = N * N;
  const cov = a / (255 * n);
  return cov ? [Math.round(r / (cov * n)), Math.round(g / (cov * n)), Math.round(b / (cov * n)), Math.round(255 * cov)] : [0, 0, 0, 0];
}

const out = path.join(__dirname, '..', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const s of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(out, 'icon' + s + '.png'), png(s, pixel));
  console.log('wrote icon' + s + '.png');
}
