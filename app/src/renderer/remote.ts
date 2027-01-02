import { h, clear, icon, logo, fmt } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { streamMarkdown, endStream } from './stream.js';
import {
  type Step,
  type ToolHandlers,
  delegateTaskId,
  isSubAgentStep,
  patchSubAgentCard,
  patchSubAgentCards,
  patchToolGroup,
  patchToolRow,
  subAgentCard,
  toolGroup,
  toolRow,
} from './agent.js';
import type { DelegateTaskView } from './api.js';
import { type Part, settle } from './parts.js';
import { type PlanState, planPart } from './plan.js';
import {
  type ProjectState,
  type SupervisorAdvice,
  activeStage,
  formatAutonomousDisplayText,
  hydrateProjectState,
  renderProgressMarkdown,
} from './autonomous.js';

interface RemoteStats {
  tokens: number;
  ttft_ms: number;
  tok_s: number;
  prompt_tokens: number;
  prefilled_tokens: number;
  actions?: number;
  files_changed?: number;
  lines_added?: number;
  lines_removed?: number;
}

interface RemoteMsg {
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string;
  thinkMs?: number;
  live?: boolean;
  cancelled?: boolean;
  agent?: boolean;
  plan?: PlanState;
  stats?: RemoteStats;
  skills?: string[];
  steps?: Step[];
  auto?: boolean;
  supervisor?: SupervisorAdvice & { trigger?: string; ms?: number };
}

interface RemoteSnapshot {
  updatedAt: number;
  theme: 'dark' | 'light';
  modelName: string;
  ctxRoom: number;
  ctxUsed: number;
  busy: boolean;
  wait?: { text: string; pct: number | null; sweep: boolean } | null;
  compactBanner?: { kind: 'compacting' | 'cut' | 'near'; text: string } | null;
  streamingText?: boolean;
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
    ctxParts?: { system: number; tools: number; calls: number; chat: number };
    cacheReusePct?: number;
    autoMode?: boolean;
    autonomous?: unknown;
    progressMarkdown?: string;
    messages: RemoteMsg[];
  } | null;
  delegateTasks?: DelegateTaskView[];
}

interface AuthStatus {
  authenticated: boolean;
  via: string | null;
  email: string | null;
  authMode: 'cloudflare_access' | 'password' | 'both';
  requiresPassword: boolean;
  reason: string | null;
}

const shell = document.getElementById('shell')!;
const openToolGroups = new Set<string>();
const thinkShown = new WeakMap<HTMLElement, string>();
const noopToolHandlers: ToolHandlers = {
  decide: () => {},
  answer: () => {},
  showItem: () => {},
  showBrowser: () => {},
};

let auth: AuthStatus | null = null;
let snap: RemoteSnapshot | null = null;
let sseConnected = false;
let drawerOpen = false;
let stagesOpen = false;
let progressModalOpen = false;
let ctxModalOpen = false;
let es: EventSource | null = null;

async function postAction(payload: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      await checkAuthAndBoot();
      return false;
    }
    return res.ok;
  } catch {
    return false;
  }
}

function fmtCtx(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : String(n);
}

function makeSmallRingSvg(frac: number): SVGSVGElement {
  const r = 7;
  const circ = 2 * Math.PI * r;
  const ring = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ring.setAttribute('viewBox', '0 0 18 18');
  ring.setAttribute('width', '16');
  ring.setAttribute('height', '16');
  ring.setAttribute('class', 'ring');
  ring.innerHTML = `<circle cx="9" cy="9" r="${r}" class="ring-bg" fill="none"/><circle cx="9" cy="9" r="${r}" class="ring-fg" fill="none" stroke-dasharray="${(Math.max(0.005, frac) * circ).toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 9 9)"/>`;
  return ring;
}

function makeBigRingSvg(frac: number): SVGSVGElement {
  const size = 92;
  const r = (size - 8) / 2;
  const circ = 2 * Math.PI * r;
  const big = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  big.setAttribute('viewBox', `0 0 ${size} ${size}`);
  big.setAttribute('width', String(size));
  big.setAttribute('height', String(size));
  big.setAttribute('class', `ctx-ring ${frac >= 0.95 ? 'full' : frac >= 0.8 ? 'warn' : ''}`);
  big.innerHTML = `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-bg" fill="none" stroke-width="8"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-fg" fill="none" stroke-width="8" stroke-dasharray="${(Math.max(0.003, frac) * circ).toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`;
  return big;
}

function handoffCard(parsed: ReturnType<typeof formatAutonomousDisplayText>): HTMLElement | null {
  if (parsed.handoffPending) {
    return h('div', { class: 'handoff-pill live' }, h('span', { class: 'spinner-xs' }), h('span', null, 'Saving stage handoff to PROGRESS.md…'));
  }
  if (parsed.planPending) {
    return h('div', { class: 'handoff-pill live' }, h('span', { class: 'spinner-xs' }), h('span', null, 'Saving project plan to PROGRESS.md…'));
  }
  if (parsed.handoff) {
    const ho = parsed.handoff;
    const badge = ho.status === 'done' ? 'Stage complete · handoff saved' : ho.status === 'blocked' ? 'Stage blocked · handoff saved' : 'Stage checkpoint saved';
    const rows: HTMLElement[] = [];
    if (ho.summary) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Summary: '), ho.summary));
    if (ho.verified) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Verified: '), ho.verified));
    if (ho.artifacts.length) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Artifacts: '), ho.artifacts.join(', ')));
    if (ho.facts.length) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Carried facts:'), h('ul', { class: 'ho-list' }, ...ho.facts.map((f) => h('li', null, f)))));
    if (ho.decisions.length) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Decisions:'), h('ul', { class: 'ho-list' }, ...ho.decisions.map((d) => h('li', null, d)))));
    if (ho.deadEnds.length) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Ruled out:'), h('ul', { class: 'ho-list' }, ...ho.deadEnds.map((d) => h('li', null, d)))));
    return h('details', { class: `handoff-card s-${ho.status}` },
      h('summary', null, icon(ho.status === 'done' ? 'check' : ho.status === 'blocked' ? 'alert' : 'doc', 13), h('span', { class: 'ho-title' }, badge), ho.summary ? h('span', { class: 'ho-preview' }, ho.summary) : null, h('span', { class: 'think-chev' }, icon('chevron', 13))),
      h('div', { class: 'handoff-body' }, ...rows),
    );
  }
  if (parsed.planSaved) {
    return h('div', { class: 'handoff-pill done' }, icon('check', 13), h('span', null, 'Project plan saved to PROGRESS.md'));
  }
  return null;
}

function patchThinkSlot(slot: HTMLElement, m: RemoteMsg) {
  if (!m.reasoning) {
    if (slot.childElementCount) clear(slot);
    return;
  }
  const running = Boolean(m.live && m.thinkMs === undefined);
  const prev = slot.querySelector('details.think') as HTMLDetailsElement | null;
  const body = prev?.querySelector<HTMLElement>('.think-body');
  if (prev && body && prev.classList.contains('running') === running) {
    if (thinkShown.get(body) !== m.reasoning) {
      if (running) streamMarkdown(body, m.reasoning);
      else {
        endStream(body);
        body.replaceChildren(renderMarkdown(m.reasoning));
      }
      thinkShown.set(body, m.reasoning);
    }
    return;
  }
  const label = running
    ? h('span', { class: 'think-live' }, 'Thinking')
    : h('span', null, m.thinkMs !== undefined ? `Thought for ${fmt(m.thinkMs / 1000, 1)} s` : 'Thoughts');
  const nb = h('div', { class: 'md think-body' });
  if (running) streamMarkdown(nb, m.reasoning);
  else nb.append(renderMarkdown(m.reasoning));
  thinkShown.set(nb, m.reasoning);
  const d = h('details', { class: `think ${running ? 'running' : ''}` },
    h('summary', null, icon('brain', 13), label, h('span', { class: 'think-chev' }, icon('chevron', 13))),
    nb,
  ) as HTMLDetailsElement;
  if (prev) d.open = prev.open;
  else if (running) d.open = true;
  slot.replaceChildren(d);
}

const stepSig = (s: Step) => JSON.stringify(s, (_k, v) => (typeof v === 'string' && v.length > 160 ? `${v.length}:${v.slice(0, 60)}:${v.slice(-60)}` : v));

function findDelegateTask(step: Step): DelegateTaskView | null {
  const tid = delegateTaskId(step);
  if (!tid) return null;
  return (snap?.delegateTasks ?? []).find((t) => t.id === tid) ?? null;
}

function delegateTaskSig(t: DelegateTaskView | null): string {
  if (!t) return '';
  return `${t.id}:${t.status}:${t.queued ? 1 : 0}:${t.prefillRead ?? 0}/${t.prefillTotal ?? 0}:${t.tokS ?? 0}:${t.thinking.length}:${t.thinking.slice(-80)}:${t.output.length}:${t.output.slice(-80)}:${t.error ?? ''}:${t.finishedAt ?? 0}`;
}

function buildStepsParts(m: RemoteMsg): Part[] {
  const want: Part[] = [];
  const steps = m.steps ?? [];
  // Match desktop: only show streaming caret on the final step when it is actively streaming text (not while tools or wait bar are running)
  const lastNonEmptyIdx = (() => {
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s.t === 'tool') return i;
      if (s.t === 'text' && s.text?.trim() && !s.hush) return i;
    }
    return -1;
  })();
  const streamAt = m.live && Boolean(snap?.streamingText) && !snap?.wait && lastNonEmptyIdx >= 0 && steps[lastNonEmptyIdx]?.t === 'text'
    ? lastNonEmptyIdx
    : -1;
  let run: Step[] = [];
  let runAt = 0;

  const flush = () => {
    if (!run.length) return;
    const r = run;
    if (r.length === 1 && isSubAgentStep(r[0])) {
      const s = r[0];
      const task = findDelegateTask(s);
      want.push({
        key: `sa${runAt}`,
        sig: `${stepSig(s)}:${delegateTaskSig(task)}`,
        make: () => subAgentCard(s, task),
        patch: (el) => patchSubAgentCard(el, s, task),
      });
    } else {
      want.push({
        key: `t${runAt}`,
        sig: r.map(stepSig).join('\n'),
        make: () => (r.length === 1 ? toolRow(r[0], noopToolHandlers) : toolGroup(r, noopToolHandlers, openToolGroups)),
        patch: (el) => (r.length === 1 ? patchToolRow(el, r[0]) : patchToolGroup(el, r, noopToolHandlers)),
      });
    }
    run = [];
  };

  steps.forEach((s, i) => {
    if (s.t === 'text') {
      if (!s.text?.trim() || s.hush) return;
      flush();
      const streaming = i === streamAt;
      const parsed = formatAutonomousDisplayText(s.text);
      if (parsed.visible) {
        want.push({
          key: `x${i}`,
          sig: `${streaming ? 1 : 0}:${parsed.visible}`,
          make: () => {
            const md = h('div', { class: `md ${streaming ? 'streaming' : ''}` });
            if (streaming) streamMarkdown(md, parsed.visible);
            else md.append(renderMarkdown(parsed.visible));
            return md;
          },
          patch: (el) => {
            if (!el.classList.contains('md')) return false;
            el.classList.toggle('streaming', streaming);
            if (streaming) streamMarkdown(el, parsed.visible);
            else {
              endStream(el);
              el.replaceChildren(renderMarkdown(parsed.visible));
            }
            return true;
          },
        });
      }
      const card = handoffCard(parsed);
      if (card) {
        want.push({
          key: `ho${i}`,
          sig: `${parsed.handoffPending ? 1 : 0}:${parsed.planPending ? 1 : 0}:${parsed.planSaved ? 1 : 0}:${parsed.handoff?.status ?? ''}:${parsed.handoff?.summary ?? ''}`,
          make: () => card,
        });
      }
    } else if (s.t === 'tool') {
      if (isSubAgentStep(s)) {
        flush();
        run = [s];
        runAt = i;
        flush();
      } else {
        if (!run.length) runAt = i;
        run.push(s);
      }
    }
  });
  flush();

  if (!want.length && m.text) {
    const streaming = Boolean(m.live && snap?.streamingText && !snap?.wait);
    const parsed = formatAutonomousDisplayText(m.text);
    if (parsed.visible) {
      want.push({
        key: 'x0',
        sig: `${streaming ? 1 : 0}:${parsed.visible}`,
        make: () => {
          const md = h('div', { class: `md ${streaming ? 'streaming' : ''}` });
          if (streaming) streamMarkdown(md, parsed.visible);
          else md.append(renderMarkdown(parsed.visible));
          return md;
        },
        patch: (el) => {
          if (!el.classList.contains('md')) return false;
          el.classList.toggle('streaming', streaming);
          if (streaming) streamMarkdown(el, parsed.visible);
          else {
            endStream(el);
            el.replaceChildren(renderMarkdown(parsed.visible));
          }
          return true;
        },
      });
    }
    const card = handoffCard(parsed);
    if (card) {
      want.push({
        key: 'ho0',
        sig: `${parsed.handoff?.status ?? ''}:${parsed.handoff?.summary ?? ''}:${parsed.planSaved ? 1 : 0}`,
        make: () => card,
      });
    }
  }

  // Exact desktop Plan card: only shown on the active live turn (desktop removes completed plan cards)
  if (m.live && m.plan && (m.plan.items.length > 0 || m.plan.asking)) {
    const waiting = Boolean(steps.some((s) => s.t === 'tool' && (s.status === 'ask' || s.status === 'question')));
    want.push(planPart({ state: m.plan, waits: waiting }));
  }

  return want;
}

function renderWaitBox(w: { text: string; pct: number | null; sweep: boolean }): HTMLElement {
  const fill = h('span', { class: 'wait-fill' });
  if (!w.sweep && w.pct !== null) fill.style.width = `${Math.max(2, Math.min(100, w.pct)).toFixed(1)}%`;
  return h('div', { class: `wait-box ${w.sweep ? 'sweep' : ''}` },
    h('span', { class: 'wait-bar' }, fill),
    h('span', { class: 'wait-text' }, w.text),
  );
}

function patchWaitSlot(slot: HTMLElement, m: RemoteMsg, hasContent: boolean) {
  const w = m.live
    ? (snap?.wait ?? (!hasContent && !m.reasoning ? { text: 'Preparing…', pct: null, sweep: true } : null))
    : null;
  if (!w) {
    if (slot.childElementCount) clear(slot);
    return;
  }
  const prev = slot.querySelector<HTMLElement>('.wait-box');
  if (prev) {
    prev.classList.toggle('sweep', w.sweep);
    const fill = prev.querySelector<HTMLElement>('.wait-fill');
    if (fill) fill.style.width = !w.sweep && w.pct !== null ? `${Math.max(2, Math.min(100, w.pct)).toFixed(1)}%` : '';
    const txt = prev.querySelector<HTMLElement>('.wait-text');
    if (txt && txt.textContent !== w.text) txt.textContent = w.text;
    return;
  }
  slot.replaceChildren(renderWaitBox(w));
}

function renderMeta(m: RemoteMsg): HTMLElement | null {
  const s = m.stats;
  if (!s) return null;
  const reuse = s.prompt_tokens > 0 && s.prefilled_tokens > 0
    ? `${fmt((100 * s.prefilled_tokens) / Math.max(1, s.prompt_tokens))}% cached`
    : null;
  return h('div', { class: 'msg-meta' },
    s.actions ? h('span', { class: 'meta-agent' }, `${s.actions} action${s.actions === 1 ? '' : 's'}${s.files_changed ? ` · ${s.files_changed} file${s.files_changed === 1 ? '' : 's'} changed` : ''}`) : null,
    s.actions && (s.lines_added || s.lines_removed) ? h('span', { class: 'tool-delta' }, h('span', { class: 'plus' }, `+${s.lines_added ?? 0}`), h('span', { class: 'minus' }, `−${s.lines_removed ?? 0}`)) : null,
    h('span', null, `${fmt(s.tok_s, 1)} tok/s`),
    h('span', null, `first token ${fmt(s.ttft_ms)} ms`),
    m.skills?.length ? h('span', { class: 'meta-skill' }, m.skills.length === 1 ? `skill: ${m.skills[0]}` : `${m.skills.length} skills`) : null,
    reuse ? h('span', null, reuse) : null,
    m.cancelled ? h('span', null, 'stopped') : null,
  );
}

function buildMessagePart(m: RemoteMsg, idx: number, chatId: string): Part {
  if (m.supervisor) {
    const sv = m.supervisor;
    return {
      key: `${chatId}:sv:${idx}`,
      sig: `${sv.at}:${sv.directive}`,
      make: () => {
        const rows: HTMLElement[] = [];
        if (sv.trigger) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Trigger: '), sv.trigger));
        if (sv.diagnosis) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Diagnosis: '), sv.diagnosis));
        if (sv.directive) rows.push(h('div', { class: 'ho-row' }, h('b', null, 'Directive: '), sv.directive));
        const title = `Cloud Supervisor · ${sv.providerLabel}${sv.stageId ? ` (${sv.stageId})` : ''}`;
        return h('div', { class: 'sup-msg-wrap' },
          h('details', { class: 'handoff-card s-supervisor', open: true },
            h('summary', null, icon('brain', 13), h('span', { class: 'ho-title' }, title), sv.diagnosis ? h('span', { class: 'ho-preview' }, sv.diagnosis) : null, h('span', { class: 'think-chev' }, icon('chevron', 13))),
            h('div', { class: 'handoff-body' }, ...rows),
          ),
        );
      },
    };
  }

  if (m.role === 'user') {
    return {
      key: `${chatId}:u:${idx}`,
      sig: m.text,
      make: () => h('div', { class: 'msg user' },
        h('div', { class: 'user-col' }, h('div', { class: 'bubble' }, m.text)),
      ),
    };
  }

    const delegateSig = (m.steps ?? [])
      .filter(isSubAgentStep)
      .map((s) => delegateTaskSig(findDelegateTask(s)) || (delegateTaskId(s) ?? ''))
      .join('|');
    const sig = JSON.stringify({
      live: m.live,
      cancelled: m.cancelled,
      textLen: m.text.length,
      textTail: m.text.slice(-160),
      rLen: m.reasoning?.length ?? 0,
      thinkMs: m.thinkMs,
      plan: m.plan,
      stats: m.stats,
      steps: (m.steps ?? []).length,
      lastStep: m.steps?.length ? stepSig(m.steps[m.steps.length - 1]) : '',
      wait: m.live ? snap?.wait : null,
      streamingText: m.live ? Boolean(snap?.streamingText) : false,
      delegateSig,
    });

  const patchAssistant = (el: HTMLElement) => {
    const thinkSlot = el.querySelector<HTMLElement>('.think-slot');
    const body = el.querySelector<HTMLElement>('.agent-steps');
    const waitSlot = el.querySelector<HTMLElement>('.wait-slot');
    const metaSlot = el.querySelector<HTMLElement>('.meta-slot');
    if (!thinkSlot || !body || !waitSlot || !metaSlot) return false;
    patchThinkSlot(thinkSlot, m);
    const parts = buildStepsParts(m);
    settle(body, parts);
    patchWaitSlot(waitSlot, m, parts.length > 0);
    const meta = renderMeta(m);
    if (meta) metaSlot.replaceChildren(meta);
    else if (metaSlot.childElementCount) clear(metaSlot);
    return true;
  };

  return {
    key: `${chatId}:a:${idx}`,
    sig,
    make: () => {
      const el = h('div', { class: 'msg assistant' },
        h('div', { class: 'avatar' }, logo(24)),
        h('div', { class: 'msg-body' },
          h('div', { class: 'think-slot' }),
          h('div', { class: 'agent-steps' }),
          h('div', { class: 'wait-slot' }),
          h('div', { class: 'meta-slot' }),
        ),
      );
      patchAssistant(el);
      return el;
    },
    patch: patchAssistant,
  };
}

function renderProjectBarEl(st: ProjectState, chatId: string): HTMLElement {
  const busy = Boolean(snap?.busy);
  const supBusy = Boolean(snap?.supBusy);
  const doneCount = st.stages.filter((s) => s.status === 'done').length;
  const cur = activeStage(st);

  const statusIcon = busy || st.phase === 'running' || st.phase === 'planning'
    ? h('span', { class: 'spinner-sm' })
    : st.phase === 'done'
      ? icon('check', 15)
      : st.phase === 'waiting_user'
        ? icon('info', 15)
        : icon('pause', 15);

  const headline = st.phase === 'planning'
    ? 'Planning project stages…'
    : st.phase === 'done'
      ? `Project complete · ${doneCount}/${st.stages.length} stages`
      : st.phase === 'waiting_user'
        ? `Waiting for your input${cur ? ` · ${cur.id}: ${cur.title}` : ''}`
        : st.phase === 'blocked'
          ? `Blocked${cur ? ` on ${cur.id}: ${cur.title}` : ''}`
          : st.phase === 'paused'
            ? `Paused · ${cur ? `${cur.id}/${st.stages.length}: ${cur.title}` : `${doneCount}/${st.stages.length} done`}`
            : cur
              ? `${cur.id}/${st.stages.length} · ${cur.title}`
              : `Working · ${doneCount}/${st.stages.length} stages`;

  const metaParts: string[] = [];
  if (st.stages.length) metaParts.push(`${doneCount}/${st.stages.length} done`);
  if (st.totalRollovers > 0) metaParts.push(`${st.totalRollovers} rollover${st.totalRollovers === 1 ? '' : 's'}`);
  if (st.facts.length > 0) metaParts.push(`${st.facts.length} facts saved`);

  const head = h('div', { class: 'project-bar-head' },
    h('span', { class: `project-bar-ic ${st.phase}` }, statusIcon),
    h('div', { class: 'project-bar-text' },
      h('div', { class: 'project-bar-title', title: headline }, headline),
      st.lastNote && (st.phase === 'paused' || st.phase === 'blocked' || st.phase === 'waiting_user')
        ? h('div', { class: 'project-bar-sub' }, st.lastNote)
        : metaParts.length
          ? h('div', { class: 'project-bar-sub' }, metaParts.join(' · '))
          : null,
    ),
    h('div', { class: 'project-bar-acts' },
      st.stages.length
        ? h('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            onclick: () => { stagesOpen = !stagesOpen; renderApp(); },
          }, icon('lines', 13), stagesOpen ? 'Hide' : `Stages (${st.stages.length})`)
        : null,
      h('button', {
        class: 'btn btn-sm btn-ghost',
        type: 'button',
        title: 'View PROGRESS.md',
        onclick: () => { progressModalOpen = true; renderApp(); },
      }, icon('doc', 13), 'Progress'),
      st.stages.length && st.phase !== 'done'
        ? h('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            disabled: busy || supBusy,
            title: 'Ask Cloud Supervisor',
            onclick: () => void postAction({ type: 'ask_supervisor', chatId }),
          }, icon('brain', 13), supBusy ? 'Supervising…' : 'Supervisor')
        : null,
      busy || st.phase === 'running' || st.phase === 'planning'
        ? h('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            onclick: () => void postAction({ type: 'pause_autonomous', chatId }),
          }, icon('pause', 13), 'Pause')
        : st.phase !== 'done'
          ? h('button', {
              class: 'btn btn-sm btn-primary',
              type: 'button',
              disabled: busy,
              onclick: () => void postAction({ type: 'resume_autonomous', chatId }),
            }, icon('play', 13), 'Resume')
          : null,
    ),
  );

  const listEl = stagesOpen && st.stages.length
    ? h('ol', { class: 'project-stages' }, ...st.stages.map((s) =>
        h('li', { class: `project-stage ${s.status}` },
          h('span', { class: 'ps-badge' }, s.status === 'done' ? icon('check', 12) : s.status === 'active' ? (busy ? h('span', { class: 'spinner-xs' }) : icon('play', 11)) : s.status === 'blocked' ? icon('alert', 12) : h('span', { class: 'ps-dot' })),
          h('div', { class: 'ps-body' },
            h('div', { class: 'ps-title' }, h('b', null, s.id), ' ', s.title),
            s.summary ? h('div', { class: 'ps-note' }, s.summary) : s.objective && s.objective !== s.title ? h('div', { class: 'ps-note' }, s.objective) : null,
          ),
        ),
      ))
    : null;

  return h('div', { class: 'project-bar' }, head, listEl);
}

function renderCtxDialog(): HTMLElement {
  const active = snap?.activeChat;
  const total = snap?.ctxRoom || 65536;
  const used = active?.ctxUsed ?? snap?.ctxUsed ?? 0;
  const frac = Math.max(0, Math.min(1, used / Math.max(1, total)));
  const p = used ? active?.ctxParts : undefined;
  const known = p ? p.system + p.tools + p.calls + p.chat : 0;
  const every: [string, string, number][] = p
    ? [['sys', 'System prompt', p.system], ['tools', 'Tool definitions', p.tools], ['calls', 'Tool calls and results', p.calls], ['chat', 'Messages', p.chat + Math.max(0, used - known)]]
    : [];
  const rows = every.filter((x) => x[2] >= 1);
  const short1 = (n: number) => (n >= 1000 ? `${fmt(n / 1000, n >= 100_000 ? 0 : 1)}K` : fmt(Math.round(n)));
  const split = rows.length
    ? h('div', { class: 'ctx-split' },
        h('div', { class: 'ctx-bar' }, ...rows.map(([k, , n]) => { const seg = h('span', { class: `ctx-seg ${k}` }); seg.style.width = `${Math.max(0.6, (100 * n) / Math.max(total, used))}%`; return seg; })),
        ...rows.map(([k, label, n]) => h('div', { class: 'ctx-row' }, h('span', { class: `ctx-key ${k}` }), h('span', { class: 'ctx-name' }, label), h('span', { class: 'ctx-num' }, short1(n)))))
    : null;
  const canCompact = Boolean(active && active.messages.length > 1 && !snap?.busy);

  return h('div', {
    class: 'remote-modal-bg',
    onclick: (e: Event) => {
      if (e.target === e.currentTarget) { ctxModalOpen = false; renderApp(); }
    },
  },
    h('div', { class: 'card remote-ctx-dialog' },
      h('div', { class: 'remote-modal-head' },
        h('span', null, 'Context & Model'),
        h('button', {
          class: 'btn btn-sm btn-ghost',
          type: 'button',
          onclick: () => { ctxModalOpen = false; renderApp(); },
        }, icon('close', 14)),
      ),
      h('div', { class: 'remote-ctx-body' },
        h('div', { class: 'ctx-pop-top' },
          h('div', { class: 'cx-ring-wrap sm' }, makeBigRingSvg(frac), h('div', { class: 'cx-ring-mid' }, h('div', { class: 'cx-pct' }, `${fmt(frac * 100)}%`), h('div', { class: 'cx-pct-sub' }, 'used'))),
          h('div', { class: 'ctx-pop-text' },
            h('div', { class: 'ctx-pop-big' }, `${fmt(used)} / ${fmtCtx(total)} tokens`),
            h('div', { class: 'ctx-pop-sub' }, `${fmt(Math.max(0, total - used))} tokens left in this chat`),
            h('div', { class: 'ctx-pop-sub remote-model-line' },
              h('span', { class: `status-dot ${sseConnected ? 'ok' : 'bad'}` }),
              h('span', null, `Model: ${snap?.modelName || 'None loaded'} · ${sseConnected ? 'Connected' : 'Reconnecting…'}`),
            ),
            active?.cacheReusePct !== undefined ? h('div', { class: 'ctx-pop-sub' }, `Last reply reused ${active.cacheReusePct}% from cache`) : null,
          ),
        ),
        split,
        h('div', { class: 'ctx-pop-note' }, active?.summary ? 'This chat was compacted before. The summary carries over.' : 'When a chat gets long, compacting turns older messages into a short summary so you can keep going.'),
        h('button', {
          class: 'btn btn-sm btn-ghost ctx-pop-btn',
          type: 'button',
          disabled: !canCompact,
          onclick: () => {
            ctxModalOpen = false;
            renderApp();
            void postAction({ type: 'compact', chatId: active?.id });
          },
        }, icon('compress', 14), 'Compact chat'),
      ),
    ),
  );
}

// Persistent shell elements so typing & open accordions are NEVER interrupted by SSE updates!
let appRoot: HTMLElement | null = null;
let sideListEl: HTMLElement | null = null;
let headTitleEl: HTMLElement | null = null;
let ctxBtnEl: HTMLButtonElement | null = null;
let transcriptEl: HTMLElement | null = null;
let msgsEl: HTMLElement | null = null;
let compactBarSlot: HTMLElement | null = null;
let projectBarSlot: HTMLElement | null = null;
let composeInput: HTMLTextAreaElement | null = null;
let sendBtn: HTMLButtonElement | null = null;
let modalSlot: HTMLElement | null = null;
let lastProjectBarSig = '';
let lastCompactBarSig = '';

function mountShell() {
  if (appRoot) return;
  clear(shell);

  sideListEl = h('div', { class: 'remote-chat-list' });
  const sidebar = h('aside', { class: 'sidebar' },
    h('div', { class: 'remote-side-head' },
      h('div', { class: 'remote-side-brand' }, logo(22), h('span', null, 'LocalMaxxer')),
      h('button', {
        class: 'btn btn-sm btn-ghost remote-menu-btn',
        type: 'button',
        onclick: () => { drawerOpen = false; appRoot?.classList.remove('drawer-open'); },
      }, icon('close', 15)),
    ),
    h('div', { class: 'remote-side-actions' },
      h('button', {
        class: 'btn btn-sm btn-ghost',
        type: 'button',
        onclick: () => {
          drawerOpen = false;
          appRoot?.classList.remove('drawer-open');
          void postAction({ type: 'new_chat', autonomous: snap?.autoModeOn });
        },
      }, icon('plus', 15), 'New chat'),
    ),
    sideListEl,
  );

  headTitleEl = h('div', { class: 'remote-chat-title' }, 'LocalMaxxer');
  // Use exact desktop `.ctx-meter` class so `.ring-bg` and `.ring-fg` draw the crisp green/amber/red circle!
  ctxBtnEl = h('button', {
    class: 'ctx-meter remote-ctx-btn',
    type: 'button',
    title: 'Context & model details',
    onclick: () => { ctxModalOpen = !ctxModalOpen; renderApp(); },
  }, makeSmallRingSvg(0), h('span', null, '0 / 64K')) as HTMLButtonElement;

  const chatHead = h('div', { class: 'chat-head' },
    h('div', { class: 'remote-head-left' },
      h('button', {
        class: 'btn btn-sm btn-ghost remote-menu-btn',
        type: 'button',
        'aria-label': 'Chats',
        onclick: () => { drawerOpen = !drawerOpen; appRoot?.classList.toggle('drawer-open', drawerOpen); },
      }, icon('sidebar', 16)),
      headTitleEl,
    ),
    h('div', { class: 'remote-head-right' }, ctxBtnEl),
  );

  msgsEl = h('div', { class: 'msgs' });
  transcriptEl = h('div', { class: 'transcript' }, msgsEl);
  compactBarSlot = h('div', null);
  projectBarSlot = h('div', null);

  composeInput = h('textarea', {
    class: 'composer-input',
    rows: '1',
    placeholder: 'Message LocalMaxxer…',
  }) as HTMLTextAreaElement;

  const doSend = () => {
    if (snap?.busy) {
      void postAction({ type: 'stop' });
      return;
    }
    const text = composeInput?.value.trim() || '';
    if (!text) return;
    composeInput!.value = '';
    void postAction({
      type: 'send_message',
      chatId: snap?.activeChatId ?? undefined,
      text,
      autonomous: snap?.autoModeOn,
    });
  };

  composeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      doSend();
    }
  });

  sendBtn = h('button', {
    class: 'send-btn',
    type: 'button',
    'aria-label': 'Send',
    onclick: doSend,
  }, icon('send', 16)) as HTMLButtonElement;

  const composer = h('div', { class: 'composer' },
    compactBarSlot,
    projectBarSlot,
    h('div', { class: 'composer-box' }, composeInput, sendBtn),
  );

  const chatPane = h('main', { class: 'chat' }, chatHead, transcriptEl, composer);
  const scrim = h('div', {
    class: 'remote-scrim',
    onclick: () => { drawerOpen = false; appRoot?.classList.remove('drawer-open'); },
  });
  modalSlot = h('div', null);

  appRoot = h('div', { class: 'app' }, sidebar, chatPane, scrim);
  shell.append(appRoot, modalSlot);
}

function renderApp() {
  mountShell();
  if (!snap) return;

  document.documentElement.dataset.theme = snap.theme === 'light' ? 'light' : 'dark';
  appRoot!.classList.toggle('drawer-open', drawerOpen);

  const active = snap.activeChat;
  const proj = active?.autonomous ? hydrateProjectState(active.autonomous) : null;

  // Header & context ring
  headTitleEl!.textContent = active?.title || 'LocalMaxxer';
  if (ctxBtnEl) {
    const used = active?.ctxUsed ?? snap.ctxUsed ?? 0;
    const room = snap.ctxRoom || 65536;
    const frac = Math.max(0, Math.min(1, used / Math.max(1, room)));
    ctxBtnEl.classList.toggle('warn', frac >= 0.8);
    ctxBtnEl.classList.toggle('full', frac >= 0.95);
    ctxBtnEl.classList.toggle('offline', !sseConnected);
    ctxBtnEl.title = `${snap.modelName ? `${snap.modelName} · ` : ''}${fmt(used)} / ${fmt(room)} tokens (${fmt(frac * 100)}%)`;
    ctxBtnEl.replaceChildren(makeSmallRingSvg(frac), h('span', null, `${fmtCtx(used)} / ${fmtCtx(room)}`));
  }

  if (composeInput) {
    composeInput.placeholder = snap.modelName ? `Message ${snap.modelName}…` : 'Message LocalMaxxer…';
  }
  if (sendBtn) {
    sendBtn.className = `send-btn ${snap.busy ? 'busy' : ''}`;
    sendBtn.setAttribute('aria-label', snap.busy ? 'Stop' : 'Send');
    sendBtn.replaceChildren(icon(snap.busy ? 'stop' : 'send', 16));
  }

  // Sidebar chat list
  sideListEl!.replaceChildren(...snap.chats.map((c) =>
    h('button', {
      class: `remote-chat-item ${c.id === snap!.activeChatId ? 'active' : ''}`,
      type: 'button',
      onclick: () => {
        drawerOpen = false;
        appRoot?.classList.remove('drawer-open');
        void postAction({ type: 'select_chat', chatId: c.id });
      },
    },
      h('div', { class: 'remote-chat-item-top' },
        c.busy ? h('span', { class: 'spinner-xs' }) : null,
        h('span', { class: 'remote-chat-item-title' }, c.title || 'New chat'),
      ),
      c.stageLabel ? h('div', { class: 'remote-chat-item-sub' }, c.stageLabel) : null,
    ),
  ));

  // Desktop compact-bar pill (live rolling over / compacting / context-full warning)
  const cb = snap.compactBanner ?? null;
  const cSig = cb ? `${cb.kind}:${cb.text}` : '';
  if (cSig !== lastCompactBarSig) {
    lastCompactBarSig = cSig;
    if (!cb) {
      clear(compactBarSlot!);
    } else if (cb.kind === 'compacting') {
      compactBarSlot!.replaceChildren(
        h('div', { class: 'compact-bar' }, h('span', { class: 'spinner-sm' }), h('span', null, cb.text)),
      );
    } else {
      compactBarSlot!.replaceChildren(
        h('div', { class: 'compact-bar' },
          icon(cb.kind === 'cut' ? 'alert' : 'info', 15),
          h('span', { class: 'compact-text' }, cb.text),
          h('button', {
            class: 'btn btn-sm btn-primary',
            type: 'button',
            onclick: () => void postAction({ type: 'compact', chatId: active?.id }),
          }, icon('compress', 14), cb.kind === 'cut' ? 'Compact and continue' : 'Compact chat'),
        ),
      );
    }
  }

  // Project bar (only re-render when stage state changes so taps never glitch)
  const pSig = proj ? `${active?.id}:${proj.phase}:${proj.activeIndex}:${proj.totalRollovers}:${proj.facts.length}:${snap.busy}:${snap.supBusy}:${stagesOpen}:${proj.lastNote ?? ''}` : '';
  if (pSig !== lastProjectBarSig) {
    lastProjectBarSig = pSig;
    if (proj && active) projectBarSlot!.replaceChildren(renderProjectBarEl(proj, active.id));
    else clear(projectBarSlot!);
  }

  // Modals (Context & Model dialog or PROGRESS.md viewer)
  if (ctxModalOpen) {
    modalSlot!.replaceChildren(renderCtxDialog());
  } else if (progressModalOpen && proj) {
    const md = active?.progressMarkdown || renderProgressMarkdown(proj);
    const body = h('div', { class: 'md remote-modal-body' });
    body.append(renderMarkdown(md));
    modalSlot!.replaceChildren(
      h('div', {
        class: 'remote-modal-bg',
        onclick: (e: Event) => {
          if (e.target === e.currentTarget) { progressModalOpen = false; renderApp(); }
        },
      },
        h('div', { class: 'card remote-modal' },
          h('div', { class: 'remote-modal-head' },
            h('span', null, 'PROGRESS.md'),
            h('button', {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              onclick: () => { progressModalOpen = false; renderApp(); },
            }, icon('close', 14), 'Close'),
          ),
          body,
        ),
      ),
    );
  } else if (modalSlot!.childElementCount) {
    clear(modalSlot!);
  }

  // Smooth in-place transcript reconciliation using desktop's `settle()`!
  const wasAtBottom = transcriptEl
    ? transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 90
    : true;

  const chatId = active?.id ?? 'none';
  if (!active || !active.messages.length) {
    settle(msgsEl!, [{
      key: 'empty',
      sig: 'empty',
      make: () => h('div', { class: 'remote-empty' },
        logo(40),
        h('div', null, 'Send a message to start or steer LocalMaxxer from your phone.'),
      ),
    }]);
  } else {
    const parts: Part[] = [];
    active.messages.forEach((m, idx) => {
      if (active.summary && idx === active.summaryUpTo) {
        parts.push({
          key: `${chatId}:sum:${idx}`,
          sig: 'sum',
          make: () => h('div', { class: 'sum-divider' }, h('span', null, 'Earlier messages were compacted into a summary')),
        });
      }
      if (!m.auto) parts.push(buildMessagePart(m, idx, chatId));
    });
    settle(msgsEl!, parts);
    if (snap.delegateTasks?.length) {
      patchSubAgentCards(msgsEl!, snap.delegateTasks);
    }
  }

  if (transcriptEl && wasAtBottom) {
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }
}

function renderLockScreen(status: AuthStatus) {
  appRoot = null;
  clear(shell);
  const errEl = h('div', { class: 'remote-err' });

  if (!status.requiresPassword) {
    shell.append(
      h('div', { class: 'remote-lock' },
        h('div', { class: 'card remote-lock-card' },
          h('div', { class: 'remote-lock-head' }, logo(32), h('div', { class: 'remote-lock-title' }, 'LocalMaxxer Remote')),
          h('div', { class: 'remote-lock-sub' }, status.reason || 'Sign in through Cloudflare Access to open LocalMaxxer.'),
          h('button', {
            class: 'btn btn-primary',
            type: 'button',
            onclick: () => window.location.reload(),
          }, 'Retry sign-in'),
        ),
      ),
    );
    return;
  }

  const pwInput = h('input', {
    class: 'remote-input',
    type: 'password',
    placeholder: 'Remote access password',
    autocomplete: 'current-password',
  }) as HTMLInputElement;

  const submit = async (e: Event) => {
    e.preventDefault();
    errEl.textContent = '';
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwInput.value }),
    });
    const data = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (res.ok && data.ok) {
      await checkAuthAndBoot();
    } else {
      errEl.textContent = data.error || 'Sign-in failed.';
    }
  };

  shell.append(
    h('div', { class: 'remote-lock' },
      h('form', { class: 'card remote-lock-card', onsubmit: submit },
        h('div', { class: 'remote-lock-head' }, logo(32), h('div', { class: 'remote-lock-title' }, 'LocalMaxxer Remote')),
        h('div', { class: 'remote-lock-sub' }, 'Enter your LocalMaxxer remote access password to control your desktop instance.'),
        pwInput,
        errEl,
        h('button', { class: 'btn btn-primary', type: 'submit' }, 'Unlock'),
      ),
    ),
  );
  pwInput.focus();
}

function connectEvents() {
  if (es) {
    es.close();
    es = null;
  }
  es = new EventSource('/api/events');
  es.addEventListener('open', () => {
    sseConnected = true;
    renderApp();
  });
  es.addEventListener('snapshot', (ev) => {
    try {
      snap = JSON.parse((ev as MessageEvent).data) as RemoteSnapshot;
      sseConnected = true;
      renderApp();
    } catch {
      // ignore malformed frame
    }
  });
  es.addEventListener('error', () => {
    sseConnected = false;
    renderApp();
  });
}

async function checkAuthAndBoot() {
  try {
    const res = await fetch('/api/auth/status', { cache: 'no-store' });
    auth = (await res.json()) as AuthStatus;
  } catch {
    auth = { authenticated: false, via: null, email: null, authMode: 'cloudflare_access', requiresPassword: false, reason: 'Cannot reach LocalMaxxer desktop.' };
  }

  if (!auth.authenticated) {
    if (es) { es.close(); es = null; }
    renderLockScreen(auth);
    return;
  }

  mountShell();
  connectEvents();
  try {
    const sRes = await fetch('/api/state', { cache: 'no-store' });
    if (sRes.ok) {
      snap = (await sRes.json()) as RemoteSnapshot;
      renderApp();
    }
  } catch {
    // will sync via SSE
  }
}

window.setInterval(() => {
  if (!msgsEl || !snap?.delegateTasks?.some((t) => t.status === 'running')) return;
  patchSubAgentCards(msgsEl, snap.delegateTasks);
}, 1000);

void checkAuthAndBoot();
