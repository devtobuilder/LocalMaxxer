const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmdirSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readProjectBrief, runVerification } = require('../dist/main/verification.js');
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

test('a named runtime plan supplies the checklist in place of the default analysis plan', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmx-named-plan-'));
  try {
    const project = path.join(dir, 'project');
    mkdirSync(path.join(project, 'docs'), { recursive: true });
    writeFileSync(path.join(project, 'plan.md'), '## Open\n1. Resolve the analysis questions.');
    writeFileSync(path.join(project, 'docs', 'runtime-plan.md'), '# Runtime\n' + 'Context. '.repeat(240) + '\n## Open\n1. Run the synthetic Rust fixture.\n2. Verify controls and save recovery.\n\n## Notes\nFurther details.');
    writeFileSync(path.join(dir, 'outside.md'), '## Open\n1. Outside the project.');
    const code = readFileSync(path.join(__dirname, '../ui/js/verified.js'), 'utf8');
    const { explicitPlanFile, explicitPlanCriteria } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    const goal = 'Build the runtime. Follow `docs/runtime-plan.md` and record the results.';
    const name = explicitPlanFile(goal);
    assert.equal(name, 'docs/runtime-plan.md');
    const notes = await readProjectBrief(project, name);
    assert.equal(notes[0].file, name);
    assert.deepEqual(explicitPlanCriteria(goal, notes).map(({ requirement }) => requirement), [
      'Run the synthetic Rust fixture.',
      'Verify controls and save recovery.',
    ]);
    assert.equal(explicitPlanFile('Follow rust-runtime-plan.md and create runtime/.'), 'rust-runtime-plan.md');
    assert.deepEqual(explicitPlanCriteria('Follow missing-plan.md.', notes), []);
    assert.ok(!(await readProjectBrief(project, '../outside.md')).some((note) => note.text.includes('Outside the project')));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('inferred criteria require matching observed evidence before a job can pass', async () => {
  const code = readFileSync(path.join(__dirname, '../ui/js/verified.js'), 'utf8');
  const { explicitPlanCriteria, parseCriteria, reviewCriteria } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const criteria = parseCriteria(JSON.stringify({ items: [
    { requirement: 'Cross-check the decoded branches against the source bytes.', evidence: 'workspace' },
    { requirement: 'Explain the remaining uncertainty in the report.', evidence: 'answer' },
  ] }));
  assert.deepEqual(criteria.map(({ id }) => id), ['C1', 'C2']);
  assert.equal(parseCriteria('Here is the checklist.\n```json\n{"items":[{"requirement":"Compare both files","evidence":"workspace"}]}\n```').length, 1);
  const notes = [{ file: 'Plan.md', text: '# Plan\n## Verified\n- Old result\n## Open\n1. Trace the table.\n   Verify the six entries.\n2. Resolve the names.\n- [x] Already checked\n  - Old detail\n## Later\n- Extra task' }];
  const goal = 'Continue the project and work through the remaining items in plan.md.';
  const planned = explicitPlanCriteria(goal, notes);
  assert.deepEqual(planned.map(({ requirement }) => requirement), ['Trace the table. Verify the six entries.', 'Resolve the names.']);
  assert.deepEqual(explicitPlanCriteria('Summarize plan.md in two sentences.', notes), []);
  assert.equal(explicitPlanCriteria(goal, [{...notes[0], truncated:true}]).length, 2);
  assert.deepEqual(explicitPlanCriteria(goal, [{file:'plan.md', text:'## Open\n1. An incomplete', truncated:true}]), []);
  assert.deepEqual(parseCriteria('{"items":[{"requirement":"Do the project","evidence":"anything"}]}'), []);
  const evidence = [
    { id: 'E1', kind: 'workspace', ok: false, output: 'Byte comparison failed' },
    { id: 'E2', kind: 'workspace', ok: true, output: 'Compared 295 signed branch displacements successfully' },
    { id: 'ANSWER', kind: 'answer', ok: true, output: 'Runtime jump-table order still needs a capture.' },
  ];
  const result = (first, second = ['ANSWER']) => reviewCriteria(criteria, evidence, JSON.stringify({
    results: [
      { id: 'C1', met: true, evidence: first, reason: 'Matched the complete range' },
      { id: 'C2', met: true, evidence: second, reason: 'The uncertainty is stated' },
    ],
  }));
  for (const unsupported of [['ANSWER'], ['E1'], ['invented-id'], []]) {
    assert.equal(result(unsupported).ok, false);
    assert.equal(result(unsupported).met, 1);
  }
  assert.equal(result(['E2'], ['E2']).ok, false);
  assert.deepEqual(result(['E2']).citations, ['E2', 'ANSWER']);
  assert.equal(result(['E2']).ok, true);
  assert.equal(reviewCriteria(criteria, evidence, '{"results":[{"id":"C1","met":true,"evidence":["E2"],"reason":"Passed"}]}').ok, false);
});
