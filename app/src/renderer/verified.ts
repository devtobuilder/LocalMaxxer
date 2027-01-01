import type { DelegateTaskView } from './api.js';

export const MAX_REPAIRS = 3;
export const MAX_RECOVERIES = 3;

export interface Criterion {
  id: string;
  requirement: string;
  evidence: 'workspace' | 'answer';
}

export interface Evidence {
  id: string;
  kind: 'workspace' | 'answer';
  ok: boolean;
  output: string;
}

function resultObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fences.length > 1) return null;
  const candidate = fences[0]?.[1] ?? trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1);
  try {
    const result = JSON.parse(candidate);
    return result && typeof result === 'object' && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  }
}

export function explicitPlanFile(goal: string): string | undefined {
  const match = /\b(?:follow|work (?:from|through)|(?:open|remaining|unfinished|pending)\s+(?:items|tasks|work)(?:\s+\w+){0,3}\s+(?:in|from))\s+(?:`([^`\r\n]+\.md)`|"([^"\r\n]+\.md)"|([\w./\\-]+\.md))(?=$|[\s.,;:)])/i.exec(goal);
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function explicitPlanCriteria(goal: string, notes: { file: string; text: string; truncated?: boolean }[]): Criterion[] {
  const name = explicitPlanFile(goal);
  if (!name) return [];
  const plan = notes.find((note) => note.file.toLowerCase() === name.toLowerCase());
  if (!plan) return [];
  const lines = plan.text.split(/\r?\n/);
  const header = (line: string) => /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line.trim());
  const start = lines.findIndex((line) => /^(?:open|remaining|unfinished|pending)(?:\s+(?:items|tasks|work))?$/i.test(header(line)?.[2] ?? ''));
  if (start === -1) return [];
  const depth = header(lines[start])![1].length;
  const items: string[] = [];
  let item = '';
  let indent: number | undefined;
  let sectionEnded = false;
  for (const line of lines.slice(start + 1)) {
    const next = header(line);
    if (next && next[1].length <= depth) {
      sectionEnded = true;
      break;
    }
    const list = /^(\s*)(?:\d+[.)]|[-*+])\s+(.+)$/.exec(line);
    if (list && (indent === undefined || list[1].length <= indent)) {
      if (item) items.push(item);
      indent = list[1].length;
      item = /^\[[xX]\]\s/.test(list[2]) ? '' : list[2].replace(/^\[ \]\s+/, '').trim();
    } else if (item && line.trim() && /^\s/.test(line)) {
      item += ` ${line.trim()}`;
    }
  }
  if (item) items.push(item);
  if ((plan.truncated && !sectionEnded) || items.length > 32 || items.some((text) => text.length > 400)) return [];
  return items.map((requirement, index) => ({ id: `C${index + 1}`, requirement, evidence: 'workspace' }));
}

export function parseCriteria(text: string): Criterion[] {
  const items = resultObject(text)?.items;
  if (!Array.isArray(items) || !items.length || items.length > 32) return [];
  if (items.some((item) => typeof item?.requirement !== 'string' || !item.requirement.trim() || item.requirement.length > 400
    || (item.evidence !== 'workspace' && item.evidence !== 'answer'))) return [];
  return items.map((item, index) => ({ id: `C${index + 1}`, requirement: item.requirement.trim(), evidence: item.evidence }));
}

export function reviewCriteria(criteria: Criterion[], evidence: Evidence[], text: string) {
  const results = resultObject(text)?.results;
  const valid = Array.isArray(results) && results.length === criteria.length
    && new Set(results.map((row) => row?.id)).size === criteria.length;
  const citations = new Set<string>();
  const open: string[] = [];
  const checked: string[] = [];
  for (const criterion of criteria) {
    const row = valid ? results.find((item) => item?.id === criterion.id) : undefined;
    const cited = Array.isArray(row?.evidence) ? row.evidence : [];
    const supporting = evidence.filter((item) => cited.includes(item.id) && item.ok && item.kind === criterion.evidence);
    const reason = typeof row?.reason === 'string' ? row.reason.trim().slice(0, 450) : '';
    if (row?.met === true && supporting.length && reason) {
      supporting.forEach((item) => citations.add(item.id));
      checked.push(`${criterion.id} ${criterion.requirement} — ${reason} [${supporting.map((item) => item.id).join(', ')}]`);
    } else {
      open.push(`${criterion.id} ${criterion.requirement} — ${row?.met !== true && reason ? reason : 'supporting evidence is missing.'}`);
    }
  }
  const ok = criteria.length > 0 && !open.length;
  return {
    ok,
    output: ok ? `Completion criteria verified:\n${checked.join('\n')}` : `Open completion criteria:\n${open.join('\n') || 'The job has no valid checklist.'}`,
    citations: [...citations],
    met: checked.length,
  };
}

export function verifiedScope(chat: { id: string; verified?: { scope?: string } }): string {
  return chat.verified?.scope ?? chat.id;
}

export function verificationDecision(tasks: DelegateTaskView[], passed: boolean, repairs: number) {
  const replacements = new Set(tasks.filter((task) => task.status === 'done').map((task) => task.replaces));
  const failures = tasks.filter((task) => task.status === 'error' && !task.replaces && !replacements.has(task.id));
  const next = tasks.some((task) => task.status === 'running') ? 'waiting'
    : passed && !failures.length ? 'done'
      : repairs >= MAX_REPAIRS ? 'blocked' : 'repair';
  return { next, failures };
}
