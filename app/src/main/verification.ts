import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const OUTPUT_LIMIT = 8000;
const TIMEOUT_MS = 15 * 60_000;

export async function readProjectBrief(folder: string, namedPlan?: string) {
  if (!path.isAbsolute(folder)) return [];
  const root = await fs.realpath(folder).catch(() => null);
  if (!root) return [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const defaults = ['plan.md', 'todo.md', 'analysis.md', 'readme.md'];
  const notes = defaults.flatMap((name) => entries.filter((entry) => entry.isFile() && entry.name.toLowerCase() === name).map((entry) => entry.name));
  const explicit = namedPlan?.replace(/\\/g, '/').replace(/^\.\//, '');
  const localMarkdown = (name: string) => name.length <= 240 && /\.md$/i.test(name)
    && name.split('/').every((part) => part && part !== '.' && part !== '..' && /^[\w .-]+$/.test(part));
  const names = explicit && localMarkdown(explicit)
    ? [explicit, ...notes.filter((name) => name.toLowerCase() !== explicit.toLowerCase())]
    : notes;
  return (await Promise.all(names.map(async (name) => {
    try {
      const target = await fs.realpath(path.resolve(root, name));
      const relative = path.relative(root, target);
      if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
      if (!(await fs.stat(target)).isFile()) return null;
      const file = await fs.open(target);
      try {
        const limit = name === explicit ? 12000 : 1500;
        const bytes = Buffer.alloc(limit + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        return { file: name, text: bytes.subarray(0, Math.min(limit, bytesRead)).toString('utf8'), truncated: bytesRead > limit };
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
  }))).filter((entry) => entry !== null);
}

export function runVerification(folder: string, command: string, signal: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ ok: false, output: 'Verification stopped.' });
      return;
    }
    const windows = process.platform === 'win32';
    const child = spawn(command, {
      cwd: folder, shell: true, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (text: string) => { tail = (tail + text).slice(-OUTPUT_LIMIT); });
    }
    let interrupted: string | undefined;
    const stop = (reason: string) => {
      if (interrupted) return;
      interrupted = reason;
      if (!child.pid) return;
      if (windows) {
        execFile('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (error) => {
          if (error && child.exitCode === null) child.kill();
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      }
    };
    const abort = () => stop('Verification stopped.');
    const timeout = setTimeout(() => stop('Verification timed out.'), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => { interrupted ??= `Verification could not start: ${error.message}`; });
    child.once('close', (code, by) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      const ok = !interrupted && code === 0;
      const result = interrupted ?? (ok ? 'Verification passed.' : `Verification failed (${code ?? by ?? 'unknown'}).`);
      resolve({ ok, output: tail.trim() ? `${result}\n\n${tail.trim()}` : result });
    });
  });
}
