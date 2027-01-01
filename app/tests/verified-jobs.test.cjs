const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runVerification } = require('../dist/main/verification.js');
const { DeviceManager } = require('../dist/main/devices.js');

test('the verifier retains bounded output and respects failure, timeout, and cancellation', async () => {
  const cwd = process.cwd();
  const abort = new AbortController();
  const ok = await runVerification(cwd, 'node -e "console.log(process.cwd()); console.log(42)"', abort.signal);
  assert.equal(ok.ok, true);
  assert.ok(ok.output.includes(cwd));
  const failed = await runVerification(cwd, 'node -e "console.error(53); process.exit(7)"', abort.signal);
  assert.deepEqual(failed, { ok: false, output: 'Verification failed (7).\n\n53' });
  const long = await runVerification(cwd, 'node -e "console.log(String(1).repeat(9000)); console.log(67)"', abort.signal);
  assert.equal(long.ok, true);
  assert.ok(long.output.length < 8100 && long.output.endsWith('67'));
  const timed = await runVerification(cwd, 'node -e "setTimeout(() => {}, 5000)"', abort.signal, 100);
  assert.match(timed.output, /^Verification timed out\./);
  const pending = runVerification(cwd, 'node -e "setTimeout(() => {}, 5000)"', abort.signal);
  abort.abort();
  assert.match((await pending).output, /^Verification stopped\./);
});

test('a passing command cannot close a job with unresolved delegated work', async () => {
  const code = readFileSync(path.join(__dirname, '../ui/js/verified.js'), 'utf8');
  const { verificationDecision, verifiedScope, MAX_REPAIRS } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const failed = { id: 't1', status: 'error' };
  const replacement = { id: 't2', replaces: 't1', status: 'done' };
  assert.equal(verificationDecision([failed], true, 0).next, 'repair');
  assert.equal(verificationDecision([failed], true, MAX_REPAIRS).next, 'blocked');
  assert.equal(verificationDecision([failed, { ...replacement, status: 'error' }], true, MAX_REPAIRS).next, 'blocked');
  assert.equal(verificationDecision([failed, { ...replacement, status: 'running' }], true, 0).next, 'waiting');
  assert.equal(verificationDecision([failed, replacement], true, 0).next, 'done');
  assert.equal(verificationDecision([failed, replacement], false, 0).next, 'repair');
  const first = { id: 'first-chat' };
  const next = { id: 'fresh-chat', verified: { scope: verifiedScope(first) } };
  assert.notEqual(first.id, next.id);
  assert.equal(verifiedScope(next), verifiedScope(first));
});

test('saved delegate results can be collected after restart in their own chat', async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'lmx-verified-test-'));
  try {
    const manager = new DeviceManager(profile);
    // Seed the result ledger before enabling dispatch, with no network devices.
    await manager.restoreTasks('coding-chat', [
      { id: 't1', chatId: 'coding-chat', deviceId: 'fixture', deviceName: 'Fixture', status: 'done', output: 'Recovered result', startedAt: Date.now() },
      { id: 't2', chatId: 'coding-chat', deviceId: 'fixture', deviceName: 'Fixture', status: 'running', startedAt: Date.now() },
    ]);
    manager.enabled = true;
    const restored = await manager.runDelegateTool({ action: 'wait', task: 't1,t2' }, 'fresh-chat-turn', 'coding-chat');
    assert.match(restored.text, /Recovered result/);
    assert.match(restored.text, /Interrupted by app restart/);
    const other = await manager.runDelegateTool({ action: 'wait', task: 't1' }, 'different-turn', 'different-chat');
    assert.equal(other.ok, false);
    assert.doesNotMatch(other.text, /Recovered result/);
  } finally {
    rmdirSync(profile);
  }
});
