// 개발용 정적 파일 서버.
//   http://localhost:8080   : PC에서 시험
//   https://<PC IP>:8443    : 같은 와이파이의 폰에서 접속 (먼저 `npm run cert`)

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};
// samples/ 는 개발용 시험 영상 (git에는 올리지 않음)
const PUBLIC = ['/index.html', '/manifest.webmanifest', '/sw.js', '/css/', '/js/', '/icons/', '/voice/', '/samples/', '/dev/', '/model/', '/vendor/'];

function handler(req, res) {
  let p;
  try {
    p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (p === '/') p = '/index.html';
  const file = path.join(root, p);
  if (!PUBLIC.some((pre) => p === pre || (pre.endsWith('/') && p.startsWith(pre))) || !file.startsWith(root + path.sep)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const httpPort = +(process.argv[2] || process.env.PORT || 8080);
const httpsPort = +(process.env.HTTPS_PORT || 8443);
http.createServer(handler).listen(httpPort, () => console.log(`PC에서 열기:  http://localhost:${httpPort}`));

const key = path.join(root, 'certs', 'key.pem');
const cert = path.join(root, 'certs', 'cert.pem');
if (fs.existsSync(key) && fs.existsSync(cert)) {
  https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, handler).listen(httpsPort, () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    for (const ip of ips) console.log(`폰에서 열기:  https://${ip}:${httpsPort}`);
    console.log('(처음 접속하면 "안전하지 않음" 경고가 나옵니다. 직접 만든 인증서라서이며, 계속 진행하면 됩니다.)');
  });
} else {
  console.log('폰에서 쓰려면 먼저 `npm run cert`로 HTTPS 인증서를 만드세요.');
}
