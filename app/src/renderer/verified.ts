import type { DelegateTaskView } from './api.js';

export const MAX_REPAIRS = 3;
export const MAX_RECOVERIES = 3;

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
