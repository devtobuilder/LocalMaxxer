const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const {
  CloudSupervisor,
  parseSupervisorPayload,
  scrubSecrets,
} = require('../dist/main/cloudSupervisor.js');

test('scrubSecrets redacts common API keys and bearer tokens before cloud escalation', () => {
  const input = 'key=sk-proj-1234567890abcdef123456 tok=ghp_123456789012345678901234567890 Authorization: Bearer my-secret-jwt';
  const cleaned = scrubSecrets(input);
  assert.doesNotMatch(cleaned, /sk-proj-/);
  assert.doesNotMatch(cleaned, /ghp_/);
  assert.doesNotMatch(cleaned, /my-secret-jwt/);
  assert.match(cleaned, /\[REDACTED_KEY\]/);
  assert.match(cleaned, /\[REDACTED_TOKEN\]/);
  assert.match(cleaned, /Authorization: Bearer \[REDACTED\]/);
});

test('parseSupervisorPayload unwraps agy JSON wrapper and handles plain-text fallback', () => {
  const wrapped = JSON.stringify({
    result: JSON.stringify({
      diagnosis: 'Looping on read-only checks.',
      directive: 'Patch asm.rs lines 290-320 first.',
      action: 'steer',
      addDeadEnds: ['Writing _grep*.py scripts'],
    }),
  });
  const parsed = parseSupervisorPayload(wrapped);
  assert.equal(parsed.error, null);
  assert.equal(parsed.diagnosis, 'Looping on read-only checks.');
  assert.equal(parsed.directive, 'Patch asm.rs lines 290-320 first.');
  assert.equal(parsed.action, 'steer');
  assert.deepEqual(parsed.addDeadEnds, ['Writing _grep*.py scripts']);

  const plain = parseSupervisorPayload('Fix asm.rs first.\nThen run cargo test.');
  assert.equal(plain.error, null);
  assert.equal(plain.diagnosis, 'Fix asm.rs first.');
  assert.equal(plain.action, 'steer');
});

test('CloudSupervisor invokes Gemini Plan (agy), falls back to ChatGPT Plan (codex) on quota, and strips OPENAI_API_KEY', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmx-sup-'));
  try {
    const calls = [];
    let nowMs = 1_700_000_000_000;

    const sup = new CloudSupervisor({
      dataFile: path.join(dir, 'cloud-supervisor.json'),
      findAgyImpl: () => 'C:\\fake\\agy.exe',
      findCodexImpl: () => 'C:\\fake\\codex.cmd',
      now: () => nowMs,
      execFileImpl: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        if (bin.includes('agy') && args[0] === 'usage') {
          return { ok: true, code: 0, stdout: 'Gemini Models\tFive Hour Limit Remaining\t90%\t2027-01-02T11:20:58Z\n', stderr: '', errMsg: '' };
        }
        if (bin.includes('codex') && args[0] === 'login') {
          return { ok: true, code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '', errMsg: '' };
        }
        if (bin.includes('agy')) {
          return { ok: false, code: 1, stdout: '', stderr: 'Error: quota exhausted, resets in 2h 15m', errMsg: 'quota exhausted' };
        }
        // Fallback to codex succeeds
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            diagnosis: 'Local model keeps re-reading support.rs before editing.',
            directive: 'Edit tests_arith.rs first and run cargo test -p s7-opcodes tests_arith.',
            action: 'steer',
            addDeadEnds: ['Re-reading support.rs in full each rollover'],
          }),
          stderr: '',
          errMsg: '',
        };
      },
    });

    // Defaults to off
    assert.equal(sup.getStatusSync().config.mode, 'off');

    // Refresh auth checks both CLIs
    const status = await sup.refreshAuth(true);
    assert.equal(status.providers.gemini.authenticated, true);
    assert.equal(status.providers.openai.authenticated, true);

    // Enable on_stuck with Gemini primary + fallback enabled
    sup.updateConfig({ mode: 'on_stuck', provider: 'gemini', fallback: true, effort: 'medium' });

    const res = await sup.reviewStall({
      goal: 'Reverse engineer N64 ROM',
      stageId: 'S7',
      stageTitle: 'Opcode Verification',
      stageObjective: 'Pass all opcode tests',
      triggerReason: '3 consecutive rollovers with 0 file edits',
      rollovers: 12,
      zeroEditRollovers: 3,
      sameTestFailRollovers: 3,
      recentTurns: [{ index: 159, text: 'Checking tests', edits: 0, reads: 13, cmds: 10, editedFiles: [], testLines: ['40 passed; 21 failed'] }],
      deadEnds: [],
      decisions: [],
    });

    assert.equal(res.ok, true);
    assert.equal(res.provider, 'openai');
    assert.equal(res.providerLabel, 'ChatGPT Plan');
    assert.match(res.directive, /tests_arith\.rs/);
    assert.deepEqual(res.addDeadEnds, ['Re-reading support.rs in full each rollover']);

    // Verify Gemini was put into quota cooldown and Codex stripped OPENAI_API_KEY
    assert.equal(sup.getStatusSync().providers.gemini.degraded, true);
    const codexExec = calls.find((c) => c.bin.includes('codex') && c.args[0] === 'exec');
    assert.ok(codexExec);
    assert.equal(codexExec.opts.stripOpenAiApiKey, true);
    assert.equal(codexExec.args.includes('--sandbox'), true);
    assert.equal(codexExec.args.includes('read-only'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
