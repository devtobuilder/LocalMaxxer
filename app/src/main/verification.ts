import { execFile, spawn } from 'node:child_process';

const OUTPUT_LIMIT = 8000;
const TIMEOUT_MS = 15 * 60_000;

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
