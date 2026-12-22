import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NONE = { use: 'none', source: 'none' };
const worker = fileURLToPath(new URL('./image-provenance.worker.js', import.meta.url));
let nativeUnavailable = false;

/** Run the native C2PA reader out of process so a binary fault cannot crash uploads. */
export async function inspectImageProvenance(buffer, mimeType) {
  if (nativeUnavailable) return NONE;
  let directory;
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gleenc-provenance-'));
    const original = path.join(directory, 'original');
    await fs.writeFile(original, buffer, { mode: 0o600 });
    const result = await new Promise(resolve => {
      const child = spawn(process.execPath, [worker, original, mimeType], { stdio: ['ignore', 'pipe', 'ignore'] });
      let output = '';
      let settled = false;
      const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => { child.kill('SIGKILL'); nativeUnavailable = true; finish(NONE); }, 8_000);
      child.stdout.on('data', chunk => { output += chunk.toString(); if (output.length > 2048) child.kill('SIGKILL'); });
      child.on('error', () => { nativeUnavailable = true; finish(NONE); });
      child.on('close', (code, signal) => {
        if (signal || code !== 0) { nativeUnavailable = true; finish(NONE); return; }
        try {
          const value = JSON.parse(output);
          finish(value?.source === 'credential' && ['generated', 'edited'].includes(value.use) ? value : NONE);
        } catch { finish(NONE); }
      });
    });
    return result;
  } catch {
    return NONE;
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
