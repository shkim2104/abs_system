// 같은 와이파이의 폰에서 HTTPS로 접속하기 위한 자체 서명 인증서를 만든다 (OpenSSL 필요, Git for Windows에 포함).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'certs');
fs.mkdirSync(dir, { recursive: true });

const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4').map((i) => i.address);
const san = ['DNS:localhost', ...ips.map((ip) => `IP:${ip}`)].join(',');

const candidates = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'];
let done = false;
for (const bin of candidates) {
  try {
    execFileSync(bin, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825',
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
      '-subj', '/CN=pitch-judge-local', '-addext', `subjectAltName=${san}`,
    ], { stdio: 'inherit' });
    done = true;
    break;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
if (!done) {
  console.error('OpenSSL을 찾지 못했습니다. Git for Windows를 설치하거나 OpenSSL을 PATH에 추가하세요.');
  process.exit(1);
}
console.log(`인증서 생성 완료: ${dir}\n포함된 주소: ${san}`);
