import 'dotenv/config';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const host = process.env.CLAMAV_HOST || '127.0.0.1';
const port = Number(process.env.CLAMAV_PORT || 3310);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CLAMAV_PORT must be a valid TCP port.');
process.env.CLAMAV_HOST = host;
process.env.CLAMAV_PORT = String(port);

function scannerReady() {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let reply = '';
    socket.setTimeout(1500);
    socket.once('connect', () => socket.write('zPING\0'));
    socket.on('data', chunk => { reply += chunk.toString(); if (reply.includes('PONG')) { socket.destroy(); resolve(true); } });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('close', () => resolve(reply.includes('PONG')));
  });
}
function executable(name) {
  for (const dir of [...(process.env.PATH || '').split(path.delimiter), '/usr/local/clamav/sbin', '/usr/local/clamav/bin', '/usr/local/sbin', '/opt/homebrew/sbin']) {
    const file = path.join(dir, name);
    if (existsSync(file)) return file;
  }
  throw new Error(`${name} is missing. Install ClamAV before running the development API.`);
}
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited with code ${code}`)));
  });
}

let scanner;
if (!(await scannerReady())) {
  if (!['127.0.0.1', 'localhost'].includes(host)) throw new Error(`ClamAV at ${host}:${port} is unavailable. Start that scanner before the API.`);
  const state = path.join(os.homedir(), '.gleenc', 'clamav');
  mkdirSync(state, { recursive: true });
  const freshConfig = path.join(state, 'freshclam.conf');
  const clamConfig = path.join(state, 'clamd.conf');
  writeFileSync(freshConfig, `DatabaseDirectory ${state}\nDatabaseOwner ${os.userInfo().username}\nDatabaseMirror database.clamav.net\n`);
  writeFileSync(clamConfig, `DatabaseDirectory ${state}\nTCPSocket ${port}\nTCPAddr 127.0.0.1\nForeground yes\nMaxFileSize 256M\nMaxScanSize 256M\nStreamMaxLength 256M\n`);
  const signature = readdirSync(state).filter(name => /^(main|daily|bytecode)\.(cvd|cld)$/.test(name));
  const stale = !signature.length || signature.some(name => Date.now() - statSync(path.join(state, name)).mtimeMs > 86400000);
  if (stale) {
    console.log('Updating ClamAV signatures. The first download may take several minutes…');
    try { await run(executable('freshclam'), [`--config-file=${freshConfig}`, '--stdout']); }
    catch (error) {
      if (!signature.length) throw new Error(`ClamAV needs its first signature download: ${error.message}`);
      console.warn(`ClamAV update failed; continuing with existing signatures: ${error.message}`);
    }
  }
  scanner = spawn(executable('clamd'), [`--config-file=${clamConfig}`, '--foreground'], { stdio: 'inherit' });
  let scannerError;
  scanner.once('error', error => { scannerError = error; });
  for (let attempt = 0; attempt < 90 && !(await scannerReady()); attempt++) {
    if (scannerError) throw scannerError;
    if (scanner.exitCode !== null || scanner.signalCode !== null) throw new Error('ClamAV stopped before becoming ready. Check its log above.');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!(await scannerReady())) { scanner.kill('SIGTERM'); throw new Error('ClamAV did not become ready. Image and video uploads remain disabled.'); }
}
console.log(`ClamAV ready at ${host}:${port}. Starting Gleenc API…`);
const api = spawn(process.execPath, ['--watch', 'src/server.js'], { stdio: 'inherit', env: process.env });
function stop() { api.kill('SIGTERM'); scanner?.kill('SIGTERM'); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
api.once('exit', code => { scanner?.kill('SIGTERM'); process.exit(code || 0); });
