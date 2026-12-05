// 앱 아이콘 PNG 생성 (외부 도구 없이 직접 그려서 PNG로 저장)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { crc32 } from '../js/core/zip.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, draw) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = draw((x + 0.5) / size, (y + 0.5) / size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 진한 배경 + 하늘색 존(3x3) + 빨간 공
function draw(u, v) {
  const bg = [13, 18, 22];
  const zx0 = 0.3, zx1 = 0.7, zy0 = 0.22, zy1 = 0.74;
  const ball = Math.hypot(u - 0.6, v - 0.38) < 0.085;
  if (ball) return [255, 90, 60];
  const lw = 0.018;
  const inX = u > zx0 - lw && u < zx1 + lw;
  const inY = v > zy0 - lw && v < zy1 + lw;
  if (inX && inY) {
    const gx = [zx0, zx0 + (zx1 - zx0) / 3, zx0 + (2 * (zx1 - zx0)) / 3, zx1];
    const gy = [zy0, zy0 + (zy1 - zy0) / 3, zy0 + (2 * (zy1 - zy0)) / 3, zy1];
    const onV = gx.some((g, i) => Math.abs(u - g) < (i === 0 || i === 3 ? lw : lw * 0.45));
    const onH = gy.some((g, i) => Math.abs(v - g) < (i === 0 || i === 3 ? lw : lw * 0.45));
    if (onV || onH) return [80, 200, 255];
  }
  // 홈플레이트
  if (v > 0.8 && v < 0.86 && Math.abs(u - 0.5) < 0.2 - (v - 0.8) * 1.2) return [235, 235, 232];
  return bg;
}

const dir = path.join(root, 'icons');
fs.mkdirSync(dir, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  fs.writeFileSync(path.join(dir, name), png(size, draw));
}
fs.writeFileSync(path.join(dir, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" fill="#0d1216"/>
<g stroke="#50c8ff" fill="none"><rect x="30" y="22" width="40" height="52" stroke-width="3.6"/>
<path d="M43.3 22v52M56.7 22v52M30 39.3h40M30 56.7h40" stroke-width="1.6"/></g>
<circle cx="60" cy="38" r="8.5" fill="#ff5a3c"/>
<path d="M30 80h40l-6 6H36z" fill="#ebebe8"/></svg>
`);
console.log('아이콘 생성 완료:', dir);
