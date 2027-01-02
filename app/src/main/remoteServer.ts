import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

export type RemoteAuthMode = 'cloudflare_access' | 'password' | 'both';

export interface RemoteServerConfig {
  enabled: boolean;
  port: number;
  authMode: RemoteAuthMode;
  allowedEmails: string[];
  allowLocalBypass: boolean;
}

export interface RemoteServerStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  localUrl: string;
  authMode: RemoteAuthMode;
  allowedEmails: string[];
  allowLocalBypass: boolean;
  hasPassword: boolean;
  readyForTunnel: boolean;
  connectedClients: number;
  error: string | null;
}

export type RemoteAction =
  | { type: 'select_chat'; chatId: string }
  | { type: 'new_chat'; autonomous?: boolean }
  | { type: 'send_message'; chatId?: string; text: string; autonomous?: boolean }
  | { type: 'stop' }
  | { type: 'pause_autonomous'; chatId?: string }
  | { type: 'resume_autonomous'; chatId?: string }
  | { type: 'ask_supervisor'; chatId?: string }
  | { type: 'toggle_autonomous'; on: boolean }
  | { type: 'compact'; chatId?: string };

export interface RemoteDesktopSnapshot {
  updatedAt: number;
  theme: 'dark' | 'light';
  modelName: string;
  ctxRoom: number;
  ctxUsed: number;
  busy: boolean;
  supBusy: boolean;
  supReady: boolean;
  autoModeOn: boolean;
  activeChatId: string | null;
  chats: Array<{
    id: string;
    title: string;
    updated: number;
    hasAutonomous: boolean;
    stageLabel?: string;
    busy?: boolean;
  }>;
  activeChat: {
    id: string;
    title: string;
    folder?: string;
    summary?: string;
    summaryUpTo?: number;
    ctxUsed?: number;
    autoMode?: boolean;
    autonomous?: unknown;
    progressMarkdown?: string;
    messages: unknown[];
  } | null;
}

interface PersistedServerData {
  config: RemoteServerConfig;
  passwordHash: string;
  sessionSecret: string;
}

const DEFAULT_CONFIG: RemoteServerConfig = {
  enabled: false,
  port: 18420,
  authMode: 'cloudflare_access',
  allowedEmails: [],
  allowLocalBypass: true,
};

const COOKIE_NAME = 'lmx_remote_sid';
const SESSION_TTL_MS = 14 * 24 * 3600_000; // 14 days
const MAX_LOGIN_FAILS = 5;
const LOCKOUT_MS = 15 * 60_000;
const MAX_BODY_BYTES = 256 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function clampPort(v: unknown, fallback = 18420): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : fallback;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32, { N: 1 << 14, r: 8, p: 1 }).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  if (!salt || !hex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 32, { N: 1 << 14, r: 8, p: 1 });
    const expected = Buffer.from(hex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function signSession(secret: string, exp: number): string {
  const payload = `v1.${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token: string | undefined, secret: string, now = Date.now()): boolean {
  if (!token || !secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp <= now) return false;
  const expected = crypto.createHmac('sha256', secret).update(`v1.${exp}`).digest('base64url');
  try {
    const a = Buffer.from(parts[2]);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function isDirectLocalhost(req: http.IncomingMessage): boolean {
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
    return false;
  }
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function clientIp(req: http.IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  return req.socket.remoteAddress || 'unknown';
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const xf = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (xf === 'https') return true;
  const cfVisitor = String(req.headers['cf-visitor'] || '');
  return cfVisitor.includes('"https"');
}

function checkSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-CORS / curl / same-origin navigation
  const host = String(req.headers.host || '').toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(origin);
    return u.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) return resolve({});
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export class RemoteWebServer {
  private config: RemoteServerConfig = { ...DEFAULT_CONFIG };
  private passwordHash = '';
  private sessionSecret = crypto.randomBytes(32).toString('hex');
  private server: http.Server | null = null;
  private listening = false;
  private error: string | null = null;
  private clients = new Set<http.ServerResponse>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private failedLogins = new Map<string, { count: number; lockedUntil: number }>();
  private snapshot: RemoteDesktopSnapshot = {
    updatedAt: Date.now(),
    theme: 'dark',
    modelName: '',
    ctxRoom: 65536,
    ctxUsed: 0,
    busy: false,
    supBusy: false,
    supReady: false,
    autoModeOn: false,
    activeChatId: null,
    chats: [],
    activeChat: null,
  };

  private readonly dataFile: string | null;
  private readonly uiRoot: string;
  private readonly onAction: (action: RemoteAction) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  private readonly onStatusChange: (status: RemoteServerStatus) => void;

  constructor(opts: {
    dataFile?: string | null;
    uiRoot: string;
    onAction: (action: RemoteAction) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
    onStatusChange?: (status: RemoteServerStatus) => void;
  }) {
    this.dataFile = opts.dataFile ?? null;
    this.uiRoot = path.resolve(opts.uiRoot);
    this.onAction = opts.onAction;
    this.onStatusChange = opts.onStatusChange ?? (() => {});
    this.load();
  }

  private load(): void {
    if (!this.dataFile) return;
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const saved = JSON.parse(fs.readFileSync(this.dataFile, 'utf8')) as Partial<PersistedServerData>;
      if (saved.config && typeof saved.config === 'object') {
        if (typeof saved.config.enabled === 'boolean') this.config.enabled = saved.config.enabled;
        if (saved.config.port != null) this.config.port = clampPort(saved.config.port);
        if (saved.config.authMode === 'cloudflare_access' || saved.config.authMode === 'password' || saved.config.authMode === 'both') {
          this.config.authMode = saved.config.authMode;
        }
        if (Array.isArray(saved.config.allowedEmails)) {
          this.config.allowedEmails = saved.config.allowedEmails
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 20);
        }
        if (typeof saved.config.allowLocalBypass === 'boolean') this.config.allowLocalBypass = saved.config.allowLocalBypass;
      }
      if (typeof saved.passwordHash === 'string') this.passwordHash = saved.passwordHash;
      if (typeof saved.sessionSecret === 'string' && saved.sessionSecret.length >= 32) {
        this.sessionSecret = saved.sessionSecret;
      }
    } catch {
      // keep defaults
    }
  }

  private save(): void {
    if (!this.dataFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      const payload: PersistedServerData = {
        config: this.config,
        passwordHash: this.passwordHash,
        sessionSecret: this.sessionSecret,
      };
      const json = JSON.stringify(payload, null, 2);
      const tmp = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.writeFileSync(tmp, json, 'utf8');
        fs.renameSync(tmp, this.dataFile);
      } catch {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
        fs.writeFileSync(this.dataFile, json, 'utf8');
      }
    } catch {
      // ignore
    }
  }

  private emitStatus(): void {
    try {
      this.onStatusChange(this.getStatus());
    } catch {
      // ignore
    }
  }

  isReadyForTunnel(): boolean {
    if (this.config.authMode === 'cloudflare_access') return true;
    return Boolean(this.passwordHash);
  }

  getStatus(): RemoteServerStatus {
    return {
      enabled: this.config.enabled,
      listening: this.listening,
      port: this.config.port,
      localUrl: `http://127.0.0.1:${this.config.port}`,
      authMode: this.config.authMode,
      allowedEmails: [...this.config.allowedEmails],
      allowLocalBypass: this.config.allowLocalBypass,
      hasPassword: Boolean(this.passwordHash),
      readyForTunnel: this.isReadyForTunnel(),
      connectedClients: this.clients.size,
      error: this.error,
    };
  }

  async updateConfig(patch: Partial<RemoteServerConfig>): Promise<RemoteServerStatus> {
    const prevPort = this.config.port;
    const prevEnabled = this.config.enabled;

    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (patch.port != null) this.config.port = clampPort(patch.port, this.config.port);
    if (patch.authMode === 'cloudflare_access' || patch.authMode === 'password' || patch.authMode === 'both') {
      this.config.authMode = patch.authMode;
    }
    if (Array.isArray(patch.allowedEmails)) {
      this.config.allowedEmails = patch.allowedEmails
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 20);
    }
    if (typeof patch.allowLocalBypass === 'boolean') this.config.allowLocalBypass = patch.allowLocalBypass;
    this.save();

    if (this.config.enabled && (!prevEnabled || !this.listening || prevPort !== this.config.port)) {
      await this.start();
    } else if (!this.config.enabled && this.listening) {
      await this.stop();
    } else {
      this.emitStatus();
    }
    return this.getStatus();
  }

  setPassword(rawPassword: string): RemoteServerStatus {
    const clean = String(rawPassword || '');
    if (!clean) {
      this.passwordHash = '';
    } else {
      this.passwordHash = hashPassword(clean);
    }
    this.sessionSecret = crypto.randomBytes(32).toString('hex');
    this.failedLogins.clear();
    this.save();
    this.closeAllClients();
    this.emitStatus();
    return this.getStatus();
  }

  revokeSessions(): RemoteServerStatus {
    this.sessionSecret = crypto.randomBytes(32).toString('hex');
    this.failedLogins.clear();
    this.save();
    this.closeAllClients();
    this.emitStatus();
    return this.getStatus();
  }

  publishSnapshot(snap: RemoteDesktopSnapshot): void {
    this.snapshot = snap;
    if (!this.clients.size) return;
    const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const res of [...this.clients]) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  private closeAllClients(): void {
    for (const res of [...this.clients]) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
  }

  async start(): Promise<{ ok: boolean; error?: string; status: RemoteServerStatus }> {
    if (this.server) await this.stop();
    this.error = null;

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = srv;

    return new Promise((resolve) => {
      srv.once('error', (err: NodeJS.ErrnoException) => {
        this.listening = false;
        this.server = null;
        this.error = err.code === 'EADDRINUSE'
          ? `Port ${this.config.port} is already in use.`
          : (err.message || 'Failed to start remote server.');
        this.emitStatus();
        resolve({ ok: false, error: this.error, status: this.getStatus() });
      });

      srv.listen(this.config.port, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.config.port = addr.port;
        }
        this.listening = true;
        this.error = null;
        this.heartbeatTimer = setInterval(() => {
          for (const res of [...this.clients]) {
            try {
              res.write(': ping\n\n');
            } catch {
              this.clients.delete(res);
            }
          }
        }, 20_000);
        this.heartbeatTimer.unref?.();
        this.emitStatus();
        resolve({ ok: true, status: this.getStatus() });
      });
    });
  }

  async stop(): Promise<RemoteServerStatus> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.closeAllClients();
    const srv = this.server;
    this.server = null;
    this.listening = false;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.emitStatus();
    return this.getStatus();
  }

  private checkAuth(req: http.IncomingMessage): { ok: boolean; via?: 'local' | 'cloudflare_access' | 'password'; email?: string; reason?: string } {
    if (this.config.allowLocalBypass && isDirectLocalhost(req)) {
      return { ok: true, via: 'local' };
    }

    // Check Cloudflare Zero Trust Access headers (fail-closed)
    if (this.config.authMode === 'cloudflare_access' || this.config.authMode === 'both') {
      const cfEmail = String(req.headers['cf-access-authenticated-user-email'] || '').trim().toLowerCase();
      const cfJwt = String(req.headers['cf-access-jwt-assertion'] || '').trim();
      if (cfEmail && cfJwt) {
        if (this.config.allowedEmails.length === 0 || this.config.allowedEmails.includes(cfEmail)) {
          return { ok: true, via: 'cloudflare_access', email: cfEmail };
        }
        return { ok: false, reason: 'Email is not on the allowed list.' };
      }
    }

    // Check signed password session cookie
    if ((this.config.authMode === 'password' || this.config.authMode === 'both') && this.passwordHash) {
      const cookies = parseCookies(req.headers.cookie);
      if (verifySession(cookies[COOKIE_NAME], this.sessionSecret)) {
        return { ok: true, via: 'password' };
      }
    }

    if (this.config.authMode === 'cloudflare_access') {
      return { ok: false, reason: 'Cloudflare Access authentication required.' };
    }
    return { ok: false, reason: 'Sign in required.' };
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders || {}),
    });
    res.end(data);
  }

  private serveStatic(res: http.ServerResponse, relPath: string): void {
    const clean = relPath.replace(/^\/+/, '').replace(/\.\./g, '');
    const full = path.resolve(this.uiRoot, clean);
    const rel = path.relative(this.uiRoot, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      const mime = MIME[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(full).pipe(res);
    } catch {
      res.writeHead(500);
      res.end('Internal error');
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.config.port}`);
    const p = url.pathname;

    if (method === 'GET' && p === '/health') {
      this.sendJson(res, 200, { ok: true, app: 'LocalMaxxer' });
      return;
    }

    if (method === 'GET' && p === '/manifest.webmanifest') {
      this.sendJson(res, 200, {
        name: 'LocalMaxxer',
        short_name: 'LocalMaxxer',
        start_url: '/',
        display: 'standalone',
        background_color: '#141413',
        theme_color: '#181817',
        icons: [{ src: '/logo.svg', sizes: 'any', type: 'image/svg+xml' }],
      }, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return;
    }

    // Allow static UI assets so login screen & app shell render with LocalMaxxer's exact desktop CSS/components
    if (method === 'GET' && (p === '/' || p === '/index.html' || p === '/remote.html')) {
      this.serveStatic(res, 'remote.html');
      return;
    }
    if (method === 'GET' && (p === '/styles.css' || p === '/remote.css' || p === '/logo.svg' || /^\/js\/[a-zA-Z0-9._/-]+\.js$/.test(p))) {
      this.serveStatic(res, p.slice(1));
      return;
    }

    if (method === 'GET' && p === '/api/auth/status') {
      const auth = this.checkAuth(req);
      this.sendJson(res, 200, {
        authenticated: auth.ok,
        via: auth.via ?? null,
        email: auth.email ?? null,
        authMode: this.config.authMode,
        requiresPassword: (this.config.authMode === 'password' || this.config.authMode === 'both') && Boolean(this.passwordHash),
        reason: auth.ok ? null : auth.reason,
      });
      return;
    }

    if (method === 'POST' && p === '/api/auth/login') {
      if (!checkSameOrigin(req)) {
        this.sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked.' });
        return;
      }
      if (!this.passwordHash || this.config.authMode === 'cloudflare_access') {
        this.sendJson(res, 403, { ok: false, error: 'Password login is disabled; sign in through Cloudflare Access.' });
        return;
      }
      const ip = clientIp(req);
      const rec = this.failedLogins.get(ip);
      const now = Date.now();
      if (rec && rec.lockedUntil > now) {
        const mins = Math.ceil((rec.lockedUntil - now) / 60_000);
        this.sendJson(res, 429, { ok: false, error: `Too many failed attempts. Try again in ${mins} min.` });
        return;
      }
      const body = await readJsonBody(req);
      const pw = typeof body?.password === 'string' ? body.password : '';
      if (!verifyPassword(pw, this.passwordHash)) {
        const nextCount = (rec?.count ?? 0) + 1;
        this.failedLogins.set(ip, {
          count: nextCount,
          lockedUntil: nextCount >= MAX_LOGIN_FAILS ? now + LOCKOUT_MS : 0,
        });
        this.sendJson(res, 401, { ok: false, error: 'Incorrect password.' });
        return;
      }
      this.failedLogins.delete(ip);
      const exp = now + SESSION_TTL_MS;
      const tok = signSession(this.sessionSecret, exp);
      const secure = isHttpsRequest(req) ? '; Secure' : '';
      this.sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(tok)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`,
      });
      return;
    }

    if (method === 'POST' && p === '/api/auth/logout') {
      if (!checkSameOrigin(req)) {
        this.sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked.' });
        return;
      }
      this.sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
      });
      return;
    }

    // All remaining /api/* endpoints require authentication
    const auth = this.checkAuth(req);
    if (!auth.ok) {
      this.sendJson(res, 401, { ok: false, error: auth.reason || 'Unauthorized' });
      return;
    }

    if (method === 'GET' && p === '/api/state') {
      this.sendJson(res, 200, this.snapshot);
      return;
    }

    if (method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(this.snapshot)}\n\n`);
      this.clients.add(res);
      this.emitStatus();
      req.on('close', () => {
        this.clients.delete(res);
        this.emitStatus();
      });
      return;
    }

    if (method === 'POST' && p === '/api/action') {
      if (!checkSameOrigin(req)) {
        this.sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked.' });
        return;
      }
      const body = await readJsonBody(req);
      const type = typeof body?.type === 'string' ? body.type : '';
      let action: RemoteAction | null = null;

      if (type === 'select_chat' && typeof body?.chatId === 'string') {
        action = { type: 'select_chat', chatId: body.chatId };
      } else if (type === 'new_chat') {
        action = { type: 'new_chat', autonomous: Boolean(body?.autonomous) };
      } else if (type === 'send_message' && typeof body?.text === 'string' && body.text.trim()) {
        action = {
          type: 'send_message',
          chatId: typeof body.chatId === 'string' ? body.chatId : undefined,
          text: body.text.trim().slice(0, 48_000),
          autonomous: typeof body.autonomous === 'boolean' ? body.autonomous : undefined,
        };
      } else if (type === 'stop') {
        action = { type: 'stop' };
      } else if (type === 'pause_autonomous') {
        action = { type: 'pause_autonomous', chatId: typeof body?.chatId === 'string' ? body.chatId : undefined };
      } else if (type === 'resume_autonomous') {
        action = { type: 'resume_autonomous', chatId: typeof body?.chatId === 'string' ? body.chatId : undefined };
      } else if (type === 'ask_supervisor') {
        action = { type: 'ask_supervisor', chatId: typeof body?.chatId === 'string' ? body.chatId : undefined };
      } else if (type === 'toggle_autonomous') {
        action = { type: 'toggle_autonomous', on: Boolean(body?.on) };
      } else if (type === 'compact') {
        action = { type: 'compact', chatId: typeof body?.chatId === 'string' ? body.chatId : undefined };
      }

      if (!action) {
        this.sendJson(res, 400, { ok: false, error: 'Invalid action payload.' });
        return;
      }

      try {
        const result = await this.onAction(action);
        this.sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    this.sendJson(res, 404, { ok: false, error: 'Not found' });
  }
}
