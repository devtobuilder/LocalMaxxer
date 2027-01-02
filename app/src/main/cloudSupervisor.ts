import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type SupervisorMode = 'off' | 'on_stuck';
export type SupervisorProvider = 'gemini' | 'openai';
export type SupervisorEffort = 'low' | 'medium' | 'high';
export type SupervisorAction = 'steer' | 'pause_for_user';

export interface SupervisorConfig {
  mode: SupervisorMode;
  provider: SupervisorProvider;
  effort: SupervisorEffort;
  fallback: boolean;
  zeroEditThreshold: number;
  sameTestThreshold: number;
  rolloverThreshold: number;
  maxCallsPerStage: number;
  cooldownRollovers: number;
  timeoutSec: number;
  geminiModel: string;
  openaiModel: string;
}

export interface SupervisorProviderStatus {
  id: SupervisorProvider;
  label: string;
  planLabel: string;
  cli: string;
  installed: boolean;
  binPath: string | null;
  modelId: string;
  authenticated: boolean | null;
  usageLines: string[];
  statusText: string;
  degraded: boolean;
  retryAt: string | null;
  error: string | null;
}

export interface SupervisorCallLog {
  ts: string;
  provider: SupervisorProvider;
  effort: SupervisorEffort;
  stageId: string;
  trigger: string;
  ok: boolean;
  ms: number;
  summary: string;
}

export interface SupervisorStatus {
  config: SupervisorConfig;
  ready: boolean;
  totalCalls: number;
  recentCalls: SupervisorCallLog[];
  providers: {
    gemini: SupervisorProviderStatus;
    openai: SupervisorProviderStatus;
  };
}

export interface SupervisorTurnSnapshot {
  index: number;
  text: string;
  edits: number;
  reads: number;
  cmds: number;
  editedFiles: string[];
  testLines: string[];
}

export interface SupervisorReviewRequest {
  goal: string;
  stageId: string;
  stageTitle: string;
  stageObjective: string;
  stageVerification?: string;
  triggerReason: string;
  cwd?: string;
  rollovers: number;
  zeroEditRollovers: number;
  sameTestFailRollovers: number;
  recentTurns: SupervisorTurnSnapshot[];
  deadEnds: string[];
  decisions: string[];
  priorAdvice?: string;
  manual?: boolean;
}

export interface SupervisorAdviceResult {
  ok: boolean;
  provider: SupervisorProvider;
  providerLabel: string;
  effort: SupervisorEffort;
  diagnosis: string;
  directive: string;
  action: SupervisorAction;
  addDeadEnds: string[];
  ms: number;
  error?: string;
  quotaDegraded?: boolean;
  retryAt?: string | null;
}

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  errMsg: string;
}

export type ExecFileFn = (
  bin: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; stripOpenAiApiKey?: boolean; stdinText?: string },
) => Promise<ExecResult>;

const DEFAULT_CONFIG: SupervisorConfig = {
  mode: 'off',
  provider: 'gemini',
  effort: 'medium',
  fallback: true,
  zeroEditThreshold: 3,
  sameTestThreshold: 3,
  rolloverThreshold: 6,
  maxCallsPerStage: 2,
  cooldownRollovers: 3,
  timeoutSec: 95,
  geminiModel: '',
  openaiModel: '',
};

const PROVIDER_META: Record<SupervisorProvider, { label: string; planLabel: string; cli: string }> = {
  gemini: { label: 'Gemini Plan', planLabel: 'Antigravity / Gemini Plan', cli: 'agy' },
  openai: { label: 'ChatGPT Plan', planLabel: 'ChatGPT Plus / Pro Plan', cli: 'codex' },
};

const QUOTA_RX = /\b(?:quota (?:has been )?(?:reached|exceeded|exhausted)|insufficient_quota|resource_exhausted|(?:usage|rate) limit (?:reached|exceeded)|too many requests|HTTP 429)\b/i;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export function resolveGeminiModel(effort: SupervisorEffort, override?: string): string {
  const custom = String(override || '').trim();
  if (custom) return custom;
  return `gemini-4-neon-${effort}`;
}

export function scrubSecrets(text: string): string {
  return String(text || '')
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(xox[baprs]-[0-9A-Za-z-]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[REDACTED]');
}

export function findAgyBinary(): string | null {
  const candidates = [
    process.env.AGY_BIN,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : null,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.local', 'bin', 'agy.exe') : null,
    process.env.HOME ? path.join(process.env.HOME, '.local', 'bin', 'agy') : null,
  ].filter((x): x is string => Boolean(x));

  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp) && fs.statSync(fp).isFile()) return fp;
    } catch {
      // ignore inaccessible paths
    }
  }

  const envPath = String(process.env.PATH || '');
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function findCodexBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN);
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
    const fnmRoot = path.join(process.env.APPDATA, 'fnm', 'node-versions');
    try {
      if (fs.existsSync(fnmRoot)) {
        const versions = fs.readdirSync(fnmRoot).sort().reverse();
        for (const v of versions) {
          candidates.push(path.join(fnmRoot, v, 'installation', 'codex.cmd'));
        }
      }
    } catch {
      // ignore
    }
  }
  if (process.env.HOME) {
    candidates.push(path.join(process.env.HOME, '.local', 'bin', 'codex'));
    candidates.push(path.join(process.env.HOME, '.npm-global', 'bin', 'codex'));
  }

  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp) && fs.statSync(fp).isFile()) return fp;
    } catch {
      // ignore
    }
  }

  const envPath = String(process.env.PATH || '');
  const names = process.platform === 'win32' ? ['codex.cmd', 'codex.exe', 'codex'] : ['codex'];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function defaultExecFile(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; stripOpenAiApiKey?: boolean; stdinText?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (opts.stripOpenAiApiKey) {
      delete env.OPENAI_API_KEY;
      delete env.OPENAI_BASE_URL;
    }
    const isCmdShim = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
    const execBin = isCmdShim ? (process.env.ComSpec || 'cmd.exe') : bin;
    const execArgs = isCmdShim ? ['/d', '/s', '/c', bin, ...args] : args;

    const child = execFile(execBin, execArgs, {
      cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd(),
      timeout: opts.timeoutMs ?? 105_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env,
    }, (err, stdout, stderr) => {
      const errObj = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({
        ok: !err,
        code: errObj ? (typeof errObj.code === 'number' ? errObj.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        errMsg: errObj ? errObj.message : '',
      });
    });

    if (opts.stdinText != null && child.stdin) {
      try {
        child.stdin.write(opts.stdinText);
        child.stdin.end();
      } catch {
        // ignore broken pipe
      }
    }
  });
}

export function parseQuotaResetMs(errText: string): number {
  const m = /resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(String(errText || ''));
  if (m && (m[1] || m[2] || m[3])) {
    const ms = (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) * 1000;
    if (ms >= 60_000 && ms <= 24 * 3600_000) return ms;
  }
  return 30 * 60_000;
}

export function parseAgyUsageLines(stdout: string): string[] {
  const out: string[] = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.split('\t').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 3) {
      out.push(`${parts[0]}: ${parts[1]} ${parts[2]}`);
    }
  }
  return out;
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!trimmed) return null;
  try {
    const v = JSON.parse(trimmed);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const v = JSON.parse(trimmed.slice(start, end + 1));
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseSupervisorPayload(stdout: string): {
  diagnosis: string;
  directive: string;
  action: SupervisorAction;
  addDeadEnds: string[];
  error: string | null;
} {
  const raw = String(stdout || '').trim();
  if (!raw) {
    return { diagnosis: '', directive: '', action: 'steer', addDeadEnds: [], error: 'Cloud Supervisor returned an empty response.' };
  }

  let obj = tryParseJson(raw);
  if (obj) {
    const statusStr = String(obj.status || '').toUpperCase();
    const structuredError = obj.error || obj.short_error
      || (obj.is_error ? (obj.message || obj.result || 'Cloud CLI returned error status') : null)
      || (statusStr && ['ERROR', 'FAILED', 'FAILURE'].includes(statusStr) ? (obj.message || `Cloud CLI status: ${statusStr}`) : null);
    if (structuredError) {
      return {
        diagnosis: '',
        directive: '',
        action: 'steer',
        addDeadEnds: [],
        error: typeof structuredError === 'string' ? structuredError : JSON.stringify(structuredError),
      };
    }

    // Unwrap agy --output-format json wrapper ({ result / response / text / message / content })
    const innerCandidate = obj.result ?? obj.response ?? obj.text ?? obj.output ?? obj.message ?? obj.content;
    if (typeof innerCandidate === 'string' && !obj.directive) {
      const nested = tryParseJson(innerCandidate);
      if (nested) obj = nested;
      else {
        const clean = innerCandidate.trim();
        return {
          diagnosis: clean.split(/\r?\n/)[0].slice(0, 260),
          directive: clean.slice(0, 2200),
          action: 'steer',
          addDeadEnds: [],
          error: null,
        };
      }
    } else if (innerCandidate && typeof innerCandidate === 'object' && !Array.isArray(innerCandidate) && !obj.directive) {
      obj = innerCandidate as Record<string, unknown>;
    }

    const diagnosis = String(obj.diagnosis ?? obj.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const directive = String(obj.directive ?? obj.instructions ?? obj.advice ?? '').trim().slice(0, 2400);
    const rawAction = String(obj.action ?? 'steer').trim().toLowerCase();
    const action: SupervisorAction = rawAction === 'pause_for_user' || rawAction === 'pause' || rawAction === 'ask_user'
      ? 'pause_for_user'
      : 'steer';
    const rawDeadEnds = obj.addDeadEnds ?? obj.add_dead_ends ?? [];
    const addDeadEnds = Array.isArray(rawDeadEnds)
      ? rawDeadEnds.filter((x): x is string => typeof x === 'string').map((x) => x.replace(/\s+/g, ' ').trim().slice(0, 220)).filter(Boolean).slice(0, 6)
      : [];

    if (directive || diagnosis) {
      return {
        diagnosis: diagnosis || directive.split(/\r?\n/)[0].slice(0, 260),
        directive: directive || diagnosis,
        action,
        addDeadEnds,
        error: null,
      };
    }
  }

  // Plain-text fallback
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return {
    diagnosis: (lines[0] || 'Supervisor provided guidance.').slice(0, 260),
    directive: raw.slice(0, 2400),
    action: 'steer',
    addDeadEnds: [],
    error: null,
  };
}

export function buildSupervisorPrompt(req: SupervisorReviewRequest): string {
  const turnLines = (req.recentTurns || []).slice(-6).map((t) => {
    const edited = t.editedFiles.length ? ` edited=[${t.editedFiles.slice(0, 4).join(', ')}]` : '';
    const tests = t.testLines.length ? ` tests=[${t.testLines.slice(-2).join(' | ')}]` : '';
    const snippet = scrubSecrets(t.text).replace(/\s+/g, ' ').trim().slice(0, 220);
    return `- Turn ${t.index}: edits=${t.edits}, reads=${t.reads}, cmds=${t.cmds}${edited}${tests}${snippet ? ` — "${snippet}"` : ''}`;
  });

  const parts = [
    'You are the read-only Cloud Supervisor for a local autonomous coding agent running inside LocalMaxxer (64K context window, rolling over between attempts).',
    'Your job: diagnose why the local agent is stalling/thrashing on the current stage and give a crisp, concrete steering directive so its VERY NEXT turn makes immediate forward progress.',
    'Rules: Strictly read-only coaching. Do NOT edit files, do NOT run shell commands, do NOT dump full replacement files, and do NOT suggest broad re-reading of the whole codebase. Explain clearly what is wrong in the local agent’s reasoning, approach, or implementation, and give the smallest concrete next step(s) for the local agent to execute itself (e.g. fix one file/module at a time with its edit tool, stop repeating a failed approach, look up an authoritative API/protocol/spec once via web search instead of guessing from memory, or pause for user if truly blocked).',
    `Project Goal:\n${scrubSecrets(req.goal).slice(0, 900)}`,
    `Active Stage: ${req.stageId} — ${req.stageTitle}\nObjective: ${scrubSecrets(req.stageObjective).slice(0, 900)}${req.stageVerification ? `\nVerification: ${scrubSecrets(req.stageVerification).slice(0, 320)}` : ''}`,
    `Stall Trigger: ${req.triggerReason} (stage rollovers=${req.rollovers}, consecutive zero-edit rollovers=${req.zeroEditRollovers}, identical test-failure streak=${req.sameTestFailRollovers})`,
    turnLines.length ? `Recent Local Turns:\n${turnLines.join('\n')}` : '',
    req.decisions.length ? `Locked Decisions:\n${req.decisions.slice(-8).map((d) => `- ${scrubSecrets(d).slice(0, 180)}`).join('\n')}` : '',
    req.deadEnds.length ? `Already Ruled Out:\n${req.deadEnds.slice(-8).map((d) => `- ${scrubSecrets(d).slice(0, 180)}`).join('\n')}` : '',
    req.priorAdvice ? `Previous Supervisor Advice (still active — build on it, do not repeat blindly):\n${scrubSecrets(req.priorAdvice).slice(0, 700)}` : '',
    'Respond ONLY with a JSON object matching this schema: {"diagnosis":"1-2 concise sentences explaining why it is stuck","directive":"short concrete imperative steps for the next turn (<= 800 chars)","action":"steer" or "pause_for_user","addDeadEnds":["optional approaches the local model must stop repeating"]}.',
  ].filter(Boolean);

  return parts.join('\n\n').slice(0, 7600);
}

const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['diagnosis', 'directive', 'action', 'addDeadEnds'],
  properties: {
    diagnosis: { type: 'string' },
    directive: { type: 'string' },
    action: { type: 'string', enum: ['steer', 'pause_for_user'] },
    addDeadEnds: { type: 'array', items: { type: 'string' } },
  },
};

interface PersistedSupervisorData {
  config: SupervisorConfig;
  totalCalls: number;
  recentCalls: SupervisorCallLog[];
  quotaUntil: Partial<Record<SupervisorProvider, number>>;
}

export class CloudSupervisor {
  private config: SupervisorConfig = { ...DEFAULT_CONFIG };
  private totalCalls = 0;
  private recentCalls: SupervisorCallLog[] = [];
  private quotaUntil: Partial<Record<SupervisorProvider, number>> = {};
  private cachedAuth = {
    ts: 0,
    gemini: { authenticated: null as boolean | null, usageLines: [] as string[], error: null as string | null },
    openai: { authenticated: null as boolean | null, statusText: '', error: null as string | null },
  };

  private readonly dataFile: string | null;
  private readonly execFileImpl: ExecFileFn;
  private readonly findAgyImpl: () => string | null;
  private readonly findCodexImpl: () => string | null;
  private readonly now: () => number;

  constructor(opts: {
    dataFile?: string | null;
    execFileImpl?: ExecFileFn;
    findAgyImpl?: () => string | null;
    findCodexImpl?: () => string | null;
    now?: () => number;
  } = {}) {
    this.dataFile = opts.dataFile ?? null;
    this.execFileImpl = opts.execFileImpl ?? defaultExecFile;
    this.findAgyImpl = opts.findAgyImpl ?? findAgyBinary;
    this.findCodexImpl = opts.findCodexImpl ?? findCodexBinary;
    this.now = opts.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!this.dataFile) return;
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const saved = JSON.parse(fs.readFileSync(this.dataFile, 'utf8')) as Partial<PersistedSupervisorData>;
      if (saved.config && typeof saved.config === 'object') {
        this.applyConfigPatch(saved.config, false);
      }
      if (Number.isFinite(Number(saved.totalCalls))) this.totalCalls = Math.max(0, Number(saved.totalCalls));
      if (Array.isArray(saved.recentCalls)) this.recentCalls = saved.recentCalls.slice(-20);
      if (saved.quotaUntil && typeof saved.quotaUntil === 'object') {
        for (const id of ['gemini', 'openai'] as const) {
          const until = saved.quotaUntil[id];
          if (typeof until === 'number' && Number.isSafeInteger(until) && until > this.now()) {
            this.quotaUntil[id] = until;
          }
        }
      }
    } catch {
      // keep defaults
    }
  }

  private save(): void {
    if (!this.dataFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      const payload: PersistedSupervisorData = {
        config: this.config,
        totalCalls: this.totalCalls,
        recentCalls: this.recentCalls.slice(-20),
        quotaUntil: this.quotaUntil,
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
      // ignore disk write failures
    }
  }

  private applyConfigPatch(patch: Partial<SupervisorConfig>, persist: boolean): void {
    if (patch.mode === 'off' || patch.mode === 'on_stuck') this.config.mode = patch.mode;
    if (patch.provider === 'gemini' || patch.provider === 'openai') this.config.provider = patch.provider;
    if (patch.effort === 'low' || patch.effort === 'medium' || patch.effort === 'high') this.config.effort = patch.effort;
    if (typeof patch.fallback === 'boolean') this.config.fallback = patch.fallback;
    if (patch.zeroEditThreshold != null) this.config.zeroEditThreshold = clampInt(patch.zeroEditThreshold, 1, 10, DEFAULT_CONFIG.zeroEditThreshold);
    if (patch.sameTestThreshold != null) this.config.sameTestThreshold = clampInt(patch.sameTestThreshold, 1, 10, DEFAULT_CONFIG.sameTestThreshold);
    if (patch.rolloverThreshold != null) this.config.rolloverThreshold = clampInt(patch.rolloverThreshold, 2, 20, DEFAULT_CONFIG.rolloverThreshold);
    if (patch.maxCallsPerStage != null) this.config.maxCallsPerStage = clampInt(patch.maxCallsPerStage, 1, 5, DEFAULT_CONFIG.maxCallsPerStage);
    if (patch.cooldownRollovers != null) this.config.cooldownRollovers = clampInt(patch.cooldownRollovers, 1, 10, DEFAULT_CONFIG.cooldownRollovers);
    if (patch.timeoutSec != null) this.config.timeoutSec = clampInt(patch.timeoutSec, 30, 180, DEFAULT_CONFIG.timeoutSec);
    if (typeof patch.geminiModel === 'string') this.config.geminiModel = patch.geminiModel.trim().slice(0, 80);
    if (typeof patch.openaiModel === 'string') this.config.openaiModel = patch.openaiModel.trim().slice(0, 80);
    if (persist) this.save();
  }

  private quotaOf(provider: SupervisorProvider): { degraded: boolean; retryAt: string | null } {
    const until = this.quotaUntil[provider];
    if (until && until > this.now()) {
      return { degraded: true, retryAt: new Date(until).toISOString() };
    }
    if (until) delete this.quotaUntil[provider];
    return { degraded: false, retryAt: null };
  }

  getStatusSync(): SupervisorStatus {
    const agyBin = this.findAgyImpl();
    const codexBin = this.findCodexImpl();
    const gQuota = this.quotaOf('gemini');
    const oQuota = this.quotaOf('openai');

    const gemini: SupervisorProviderStatus = {
      id: 'gemini',
      ...PROVIDER_META.gemini,
      installed: Boolean(agyBin),
      binPath: agyBin,
      modelId: resolveGeminiModel(this.config.effort, this.config.geminiModel),
      authenticated: this.cachedAuth.gemini.authenticated,
      usageLines: this.cachedAuth.gemini.usageLines,
      statusText: this.cachedAuth.gemini.usageLines[0] || '',
      degraded: gQuota.degraded,
      retryAt: gQuota.retryAt,
      error: this.cachedAuth.gemini.error,
    };

    const openai: SupervisorProviderStatus = {
      id: 'openai',
      ...PROVIDER_META.openai,
      installed: Boolean(codexBin),
      binPath: codexBin,
      modelId: this.config.openaiModel || 'ChatGPT default',
      authenticated: this.cachedAuth.openai.authenticated,
      usageLines: [],
      statusText: this.cachedAuth.openai.statusText,
      degraded: oQuota.degraded,
      retryAt: oQuota.retryAt,
      error: this.cachedAuth.openai.error,
    };

    const primary = this.config.provider === 'openai' ? openai : gemini;
    const alt = this.config.provider === 'openai' ? gemini : openai;
    const ready = (primary.installed && !primary.degraded)
      || (this.config.fallback && alt.installed && !alt.degraded);

    return {
      config: { ...this.config },
      ready,
      totalCalls: this.totalCalls,
      recentCalls: this.recentCalls.slice(-10).reverse(),
      providers: { gemini, openai },
    };
  }

  async refreshAuth(force = false): Promise<SupervisorStatus> {
    if (!force && this.cachedAuth.ts > 0 && this.now() - this.cachedAuth.ts < 60_000) {
      return this.getStatusSync();
    }
    const agyBin = this.findAgyImpl();
    const codexBin = this.findCodexImpl();

    const [agyRes, codexRes] = await Promise.all([
      agyBin ? this.execFileImpl(agyBin, ['usage'], { timeoutMs: 12_000 }) : Promise.resolve(null),
      codexBin ? this.execFileImpl(codexBin, ['login', 'status'], { timeoutMs: 10_000, stripOpenAiApiKey: true }) : Promise.resolve(null),
    ]);

    if (!agyBin) {
      this.cachedAuth.gemini = { authenticated: false, usageLines: [], error: 'Antigravity CLI (agy) not found' };
    } else {
      const lines = parseAgyUsageLines(agyRes?.stdout || '');
      const ok = Boolean(agyRes?.ok && lines.length > 0);
      this.cachedAuth.gemini = {
        authenticated: ok,
        usageLines: lines,
        error: ok ? null : (agyRes?.stderr || agyRes?.errMsg || 'Run `agy login` to sign in').trim().slice(0, 180),
      };
    }

    if (!codexBin) {
      this.cachedAuth.openai = { authenticated: false, statusText: '', error: 'OpenAI Codex CLI (codex) not found' };
    } else {
      const text = `${codexRes?.stdout || ''}\n${codexRes?.stderr || ''}`.trim();
      const ok = Boolean(codexRes?.ok && /logged in/i.test(text));
      this.cachedAuth.openai = {
        authenticated: ok,
        statusText: text.split(/\r?\n/)[0] || '',
        error: ok ? null : (text || 'Run `codex login` with your ChatGPT account').slice(0, 180),
      };
    }

    this.cachedAuth.ts = this.now();
    return this.getStatusSync();
  }

  updateConfig(patch: Partial<SupervisorConfig>): SupervisorStatus {
    this.applyConfigPatch(patch, true);
    return this.getStatusSync();
  }

  async testConnection(providerOverride?: SupervisorProvider): Promise<{ ok: boolean; provider: SupervisorProvider; label: string; ms: number; message: string }> {
    const target: SupervisorProvider = providerOverride === 'openai' || providerOverride === 'gemini'
      ? providerOverride
      : this.config.provider;
    const t0 = this.now();
    const res = await this.invokeProvider(
      target,
      'Connectivity check for LocalMaxxer Cloud Supervisor. Reply ONLY with valid JSON: {"diagnosis":"Connection verified.","directive":"Ready to supervise.","action":"steer","addDeadEnds":[]}',
      process.cwd(),
      35,
    );
    const ms = Math.max(0, this.now() - t0);
    if (!res.ok) {
      return { ok: false, provider: target, label: PROVIDER_META[target].label, ms, message: res.error || 'Test failed.' };
    }
    return {
      ok: true,
      provider: target,
      label: PROVIDER_META[target].label,
      ms,
      message: `${PROVIDER_META[target].label} responded in ${(ms / 1000).toFixed(1)}s.`,
    };
  }

  private async invokeProvider(
    provider: SupervisorProvider,
    promptText: string,
    cwd: string,
    timeoutSec: number,
  ): Promise<{ ok: boolean; stdout: string; error?: string; quotaDegraded?: boolean; retryAt?: string | null }> {
    const quota = this.quotaOf(provider);
    if (quota.degraded) {
      return {
        ok: false,
        stdout: '',
        error: `${PROVIDER_META[provider].label} quota cooldown active until ${quota.retryAt}.`,
        quotaDegraded: true,
        retryAt: quota.retryAt,
      };
    }

    const safeCwd = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const schemaFile = path.join(os.tmpdir(), `lmx-sup-schema-${stamp}.json`);
    let outFile: string | null = null;

    try {
      fs.writeFileSync(schemaFile, JSON.stringify(REVIEW_SCHEMA), 'utf8');
      let res: ExecResult;

      if (provider === 'openai') {
        const codexBin = this.findCodexImpl();
        if (!codexBin) {
          return { ok: false, stdout: '', error: 'OpenAI Codex CLI (codex) is not installed.' };
        }
        outFile = path.join(os.tmpdir(), `lmx-sup-codex-${stamp}.txt`);
        const args = [
          'exec',
          '--sandbox', 'read-only',
          '--ephemeral',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--color', 'never',
          '--effort', this.config.effort,
          '--cd', safeCwd,
          '--output-last-message', outFile,
          '--output-schema', schemaFile,
        ];
        if (this.config.openaiModel) {
          args.push('--model', this.config.openaiModel);
        }
        args.push('-');

        res = await this.execFileImpl(codexBin, args, {
          cwd: safeCwd,
          timeoutMs: (timeoutSec + 20) * 1000,
          stripOpenAiApiKey: true,
          stdinText: promptText,
        });

        if (res.ok && fs.existsSync(outFile)) {
          const fileOut = fs.readFileSync(outFile, 'utf8').trim();
          if (fileOut) res.stdout = fileOut;
        }
      } else {
        const agyBin = this.findAgyImpl();
        if (!agyBin) {
          return { ok: false, stdout: '', error: 'Antigravity CLI (agy) is not installed.' };
        }
        const model = resolveGeminiModel(this.config.effort, this.config.geminiModel);
        const args = [
          '--print', promptText,
          '--model', model,
          '--effort', this.config.effort,
          '--output-format', 'json',
          '--disable-slash-commands',
          '--print-timeout', `${timeoutSec}s`,
          '--json-schema', schemaFile,
        ];

        res = await this.execFileImpl(agyBin, args, {
          cwd: safeCwd,
          timeoutMs: (timeoutSec + 15) * 1000,
        });
      }

      if (!res.ok) {
        const errText = (res.stderr || res.errMsg || res.stdout || `${PROVIDER_META[provider].cli} exited ${res.code}`).trim().slice(0, 400);
        if (QUOTA_RX.test(errText)) {
          this.quotaUntil[provider] = this.now() + parseQuotaResetMs(errText);
          this.save();
          const q = this.quotaOf(provider);
          return { ok: false, stdout: '', error: errText, quotaDegraded: q.degraded, retryAt: q.retryAt };
        }
        return { ok: false, stdout: '', error: errText };
      }

      return { ok: true, stdout: res.stdout };
    } finally {
      try { if (fs.existsSync(schemaFile)) fs.unlinkSync(schemaFile); } catch { /* ignore */ }
      try { if (outFile && fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch { /* ignore */ }
    }
  }

  async reviewStall(req: SupervisorReviewRequest): Promise<SupervisorAdviceResult> {
    const t0 = this.now();
    const primary = this.config.provider;
    const alt: SupervisorProvider = primary === 'gemini' ? 'openai' : 'gemini';

    if (!req.manual && this.config.mode === 'off') {
      return {
        ok: false,
        provider: primary,
        providerLabel: PROVIDER_META[primary].label,
        effort: this.config.effort,
        diagnosis: '',
        directive: '',
        action: 'steer',
        addDeadEnds: [],
        ms: 0,
        error: 'Cloud Supervisor is turned off.',
      };
    }

    const candidates: SupervisorProvider[] = [primary];
    if (this.config.fallback && !candidates.includes(alt)) {
      candidates.push(alt);
    }

    const promptText = buildSupervisorPrompt(req);
    let lastError = 'No Cloud Supervisor provider available.';
    let lastProvider = primary;
    let lastQuota = false;
    let lastRetryAt: string | null = null;

    for (const provider of candidates) {
      lastProvider = provider;
      const invoked = await this.invokeProvider(provider, promptText, req.cwd || process.cwd(), this.config.timeoutSec);
      const ms = Math.max(0, this.now() - t0);

      if (!invoked.ok) {
        lastError = invoked.error || `${PROVIDER_META[provider].label} failed.`;
        lastQuota = Boolean(invoked.quotaDegraded);
        lastRetryAt = invoked.retryAt ?? null;
        this.recordCall({
          ts: new Date(this.now()).toISOString(),
          provider,
          effort: this.config.effort,
          stageId: req.stageId,
          trigger: req.triggerReason,
          ok: false,
          ms,
          summary: lastError.slice(0, 120),
        });
        continue;
      }

      const parsed = parseSupervisorPayload(invoked.stdout);
      if (parsed.error || !parsed.directive) {
        lastError = parsed.error || `${PROVIDER_META[provider].label} returned empty advice.`;
        if (QUOTA_RX.test(lastError)) {
          this.quotaUntil[provider] = this.now() + parseQuotaResetMs(lastError);
          const q = this.quotaOf(provider);
          lastQuota = q.degraded;
          lastRetryAt = q.retryAt;
        }
        this.recordCall({
          ts: new Date(this.now()).toISOString(),
          provider,
          effort: this.config.effort,
          stageId: req.stageId,
          trigger: req.triggerReason,
          ok: false,
          ms,
          summary: lastError.slice(0, 120),
        });
        continue;
      }

      this.totalCalls += 1;
      this.recordCall({
        ts: new Date(this.now()).toISOString(),
        provider,
        effort: this.config.effort,
        stageId: req.stageId,
        trigger: req.triggerReason,
        ok: true,
        ms,
        summary: parsed.diagnosis.slice(0, 120),
      });

      return {
        ok: true,
        provider,
        providerLabel: PROVIDER_META[provider].label,
        effort: this.config.effort,
        diagnosis: parsed.diagnosis,
        directive: parsed.directive,
        action: parsed.action,
        addDeadEnds: parsed.addDeadEnds,
        ms,
      };
    }

    return {
      ok: false,
      provider: lastProvider,
      providerLabel: PROVIDER_META[lastProvider].label,
      effort: this.config.effort,
      diagnosis: '',
      directive: '',
      action: 'steer',
      addDeadEnds: [],
      ms: Math.max(0, this.now() - t0),
      error: lastError,
      quotaDegraded: lastQuota,
      retryAt: lastRetryAt,
    };
  }

  private recordCall(entry: SupervisorCallLog): void {
    this.recentCalls.push(entry);
    if (this.recentCalls.length > 20) this.recentCalls = this.recentCalls.slice(-20);
    this.save();
  }
}
