import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type TunnelMode = 'named' | 'quick';
export type TunnelState = 'stopped' | 'starting' | 'running' | 'reconnecting' | 'error';

export interface TunnelConfig {
  mode: TunnelMode;
  customHostname: string;
  autoStart: boolean;
}

export interface TunnelLogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface TunnelStatus {
  state: TunnelState;
  running: boolean;
  mode: TunnelMode;
  url: string | null;
  customHostname: string;
  autoStart: boolean;
  hasToken: boolean;
  cloudflaredInstalled: boolean;
  binaryPath: string | null;
  pid: number | null;
  startedAt: number | null;
  reconnects: number;
  error: string | null;
  logs: TunnelLogEntry[];
}

export interface SecretCodec {
  encrypt(plain: string): Buffer;
  decrypt(buf: Buffer): string;
}

function nowTime(): string {
  return new Date().toTimeString().slice(0, 8);
}

export function normalizePublicUrl(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  return `https://${s.replace(/^\/+|\/+$/g, '')}`;
}

export function normalizeHostname(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim()
    .toLowerCase();
}

export function findCloudflaredBinary(): string | null {
  const candidates = [
    process.env.CLOUDFLARED_PATH,
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'cloudflared', 'cloudflared.exe') : null,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'cloudflared.exe') : null,
    '/usr/local/bin/cloudflared',
    '/opt/homebrew/bin/cloudflared',
    '/usr/bin/cloudflared',
  ].filter((x): x is string => Boolean(x));

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }

  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['cloudflared'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = String(out || '').trim().split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not in PATH
  }
  return null;
}

function killProcessTree(proc: ChildProcess | null): void {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore already exited
  }
}

interface PersistedTunnelConfig {
  mode: TunnelMode;
  customHostname: string;
  autoStart: boolean;
}

export class RemoteTunnelManager {
  private config: PersistedTunnelConfig = {
    mode: 'named',
    customHostname: '',
    autoStart: false,
  };
  private token = '';
  private state: TunnelState = 'stopped';
  private url: string | null = null;
  private pid: number | null = null;
  private startedAt: number | null = null;
  private reconnects = 0;
  private error: string | null = null;
  private logs: TunnelLogEntry[] = [];
  private child: ChildProcess | null = null;
  private stopping = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private port = 18420;

  private readonly dataFile: string | null;
  private readonly tokenFile: string | null;
  private readonly codec: SecretCodec | null;
  private readonly findBinary: () => string | null;
  private readonly spawnProc: typeof spawn;
  private readonly onChange: (status: TunnelStatus) => void;

  constructor(opts: {
    dataFile?: string | null;
    tokenFile?: string | null;
    codec?: SecretCodec | null;
    findBinary?: () => string | null;
    spawnProc?: typeof spawn;
    onChange?: (status: TunnelStatus) => void;
  } = {}) {
    this.dataFile = opts.dataFile ?? null;
    this.tokenFile = opts.tokenFile ?? null;
    this.codec = opts.codec ?? null;
    this.findBinary = opts.findBinary ?? findCloudflaredBinary;
    this.spawnProc = opts.spawnProc ?? spawn;
    this.onChange = opts.onChange ?? (() => {});
    this.load();
  }

  private load(): void {
    if (this.dataFile) {
      try {
        if (fs.existsSync(this.dataFile)) {
          const parsed = JSON.parse(fs.readFileSync(this.dataFile, 'utf8')) as Partial<PersistedTunnelConfig>;
          if (parsed.mode === 'named' || parsed.mode === 'quick') this.config.mode = parsed.mode;
          if (typeof parsed.customHostname === 'string') this.config.customHostname = normalizeHostname(parsed.customHostname);
          if (typeof parsed.autoStart === 'boolean') this.config.autoStart = parsed.autoStart;
        }
      } catch {
        // keep defaults
      }
    }
    if (this.tokenFile && fs.existsSync(this.tokenFile)) {
      try {
        const buf = fs.readFileSync(this.tokenFile);
        this.token = this.codec ? this.codec.decrypt(buf).trim() : buf.toString('utf8').trim();
      } catch {
        this.token = '';
      }
    }
  }

  private saveConfig(): void {
    if (!this.dataFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      const payload = JSON.stringify(this.config, null, 2);
      const tmp = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.writeFileSync(tmp, payload, 'utf8');
        fs.renameSync(tmp, this.dataFile);
      } catch {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
        fs.writeFileSync(this.dataFile, payload, 'utf8');
      }
    } catch {
      // ignore
    }
  }

  private pushLog(text: string, level: TunnelLogEntry['level'] = 'info'): void {
    const clean = String(text || '').trim();
    if (!clean) return;
    const redacted = this.token ? clean.split(this.token).join('***TOKEN***') : clean;
    this.logs.push({ ts: nowTime(), level, text: redacted.slice(0, 260) });
    if (this.logs.length > 40) this.logs = this.logs.slice(-40);
  }

  private emit(): void {
    try {
      this.onChange(this.getStatus());
    } catch {
      // ignore listener errors
    }
  }

  getStatus(): TunnelStatus {
    const bin = this.findBinary();
    return {
      state: this.state,
      running: this.state === 'running',
      mode: this.config.mode,
      url: this.url,
      customHostname: this.config.customHostname,
      autoStart: this.config.autoStart,
      hasToken: Boolean(this.token),
      cloudflaredInstalled: Boolean(bin),
      binaryPath: bin,
      pid: this.pid,
      startedAt: this.startedAt,
      reconnects: this.reconnects,
      error: this.error,
      logs: this.logs.slice(-20),
    };
  }

  updateConfig(patch: Partial<TunnelConfig>): TunnelStatus {
    if (patch.mode === 'named' || patch.mode === 'quick') this.config.mode = patch.mode;
    if (typeof patch.customHostname === 'string') this.config.customHostname = normalizeHostname(patch.customHostname);
    if (typeof patch.autoStart === 'boolean') this.config.autoStart = patch.autoStart;
    this.saveConfig();
    this.emit();
    return this.getStatus();
  }

  setToken(rawToken: string): TunnelStatus {
    const clean = String(rawToken || '').trim().replace(/^cloudflared\s+.*--token\s+/i, '').trim();
    this.token = clean;
    if (this.tokenFile) {
      try {
        fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
        if (!clean) {
          if (fs.existsSync(this.tokenFile)) fs.unlinkSync(this.tokenFile);
        } else {
          const data = this.codec ? this.codec.encrypt(clean) : Buffer.from(clean, 'utf8');
          fs.writeFileSync(this.tokenFile, data);
        }
      } catch {
        // ignore write failure
      }
    }
    this.emit();
    return this.getStatus();
  }

  start(port: number): { ok: boolean; error?: string; status: TunnelStatus } {
    this.port = port;
    if (this.child || this.retryTimer) {
      this.stop();
    }
    const bin = this.findBinary();
    if (!bin) {
      this.state = 'error';
      this.error = 'cloudflared is not installed. Install it via `winget install Cloudflare.cloudflared` (or `brew install cloudflared`).';
      this.pushLog(this.error, 'error');
      this.emit();
      return { ok: false, error: this.error, status: this.getStatus() };
    }

    if (this.config.mode === 'named' && !this.token) {
      this.state = 'error';
      this.error = 'Paste your Cloudflare Named Tunnel token first (from Cloudflare Zero Trust → Networks → Tunnels).';
      this.pushLog(this.error, 'error');
      this.emit();
      return { ok: false, error: this.error, status: this.getStatus() };
    }

    this.stopping = false;
    this.reconnects = 0;
    this.error = null;
    this.spawnTunnel(bin);
    return { ok: true, status: this.getStatus() };
  }

  private spawnTunnel(bin: string): void {
    if (this.stopping) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const args = this.config.mode === 'named'
      ? ['tunnel', '--no-autoupdate', 'run', '--token', this.token]
      : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`];

    this.state = this.reconnects > 0 ? 'reconnecting' : 'starting';
    this.url = this.config.mode === 'named' && this.config.customHostname
      ? normalizePublicUrl(this.config.customHostname)
      : null;
    this.startedAt = Date.now();
    this.pushLog(
      this.config.mode === 'named'
        ? `Starting permanent Cloudflare Named Tunnel${this.url ? ` (${this.url})` : ''}…`
        : `Starting Cloudflare Quick Tunnel to 127.0.0.1:${this.port}…`,
    );

    const child = this.spawnProc(bin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.pid = child.pid ?? null;
    this.emit();

    const handleLine = (raw: string) => {
      const line = raw.trim();
      if (!line) return;
      if (this.config.mode === 'quick') {
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(line);
        if (m) {
          this.url = m[0];
          this.state = 'running';
          this.error = null;
          this.pushLog(`Quick Tunnel online: ${this.url}`);
          this.emit();
        }
      } else if (/Registered tunnel connection|Connection .* registered/i.test(line)) {
        this.state = 'running';
        this.error = null;
        this.pushLog(`Named Tunnel connected${this.url ? `: ${this.url}` : ''}`);
        this.emit();
      } else if (/\bERR\b|error|failed to sufficiently|invalid tunnel token/i.test(line)) {
        if (/invalid tunnel token|Provided Tunnel token is not valid/i.test(line)) {
          this.stopping = true;
          this.state = 'error';
          this.error = 'Invalid Cloudflare Tunnel token. Copy the exact token from Cloudflare Zero Trust.';
          this.pushLog(this.error, 'error');
          this.emit();
        } else {
          this.pushLog(line, 'warn');
        }
      }
    };

    const wireStream = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let buf = '';
      stream.on('data', (chunk: Buffer | string) => {
        buf += String(chunk);
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const l of lines) handleLine(l);
      });
    };
    wireStream(child.stdout);
    wireStream(child.stderr);

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.pid = null;
      this.state = 'error';
      this.error = err.message || 'Failed to launch cloudflared.';
      this.pushLog(this.error, 'error');
      this.emit();
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.pid = null;
      if (this.stopping) {
        this.state = 'stopped';
        this.url = null;
        this.emit();
        return;
      }
      // Persistent auto-reconnect for Named Tunnel (and Quick Tunnel if not explicitly stopped)
      this.reconnects += 1;
      const delayMs = Math.min(20_000, 3000 * Math.pow(2, Math.min(3, this.reconnects - 1)));
      this.state = 'reconnecting';
      this.error = `cloudflared exited (${code ?? signal ?? 'unknown'}). Reconnecting in ${Math.round(delayMs / 1000)}s…`;
      this.pushLog(this.error, 'warn');
      this.emit();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        const freshBin = this.findBinary();
        if (freshBin && !this.stopping) this.spawnTunnel(freshBin);
      }, delayMs);
      this.retryTimer.unref?.();
    });
  }

  stop(): TunnelStatus {
    this.stopping = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.child) {
      const c = this.child;
      this.child = null;
      killProcessTree(c);
    }
    this.pid = null;
    this.url = null;
    this.startedAt = null;
    this.state = 'stopped';
    this.error = null;
    this.pushLog('Tunnel stopped.');
    this.emit();
    return this.getStatus();
  }
}
