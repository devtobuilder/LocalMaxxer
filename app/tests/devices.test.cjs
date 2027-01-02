const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { DeviceManager } = require('../dist/main/devices.js');

test('remote HTTP device reports live/final tok/s, deduplicates identical in-flight prompts, and serializes per device', async () => {
  let activeChatReqs = 0;
  let maxConcurrentChatReqs = 0;
  let chatReqsTotal = 0;

  const server = http.createServer((req, res) => {
    if (req.url && req.url.endsWith('/models')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'mimo-9b' }] }));
      return;
    }
    if (req.url && req.url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', async () => {
        chatReqsTotal += 1;
        activeChatReqs += 1;
        if (activeChatReqs > maxConcurrentChatReqs) maxConcurrentChatReqs = activeChatReqs;

        const parsed = JSON.parse(body);
        const userText = parsed.messages?.[1]?.content || '';
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });

        const tokens = ['Hello ', 'from ', 'remote ', 'device ', 'for ', userText.slice(0, 12), '!'];
        for (const tok of tokens) {
          await new Promise((r) => setTimeout(r, 75));
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: tok } }] })}\n\n`);
        }
        // Only send llama.cpp timings on the second task to test BOTH fallback chunk-based tok/s AND timings override.
        if (userText.includes('second')) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], timings: { predicted_per_second: 52.4 } })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        activeChatReqs -= 1;
      });
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const profile = mkdtempSync(path.join(tmpdir(), 'lmx-device-queue-'));

  try {
    const mgr = new DeviceManager(profile);
    mgr.setEnabled(true);
    assert.equal(mgr.saveDevice({
      id: 'dell',
      name: 'Dell Reviewer',
      type: 'http',
      selectedModel: 'mimo-9b',
      http: { baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    }).ok, true);
    assert.equal((await mgr.loadDevice('dell')).ok, true);

    // 1. Start first task
    const r1 = await mgr.runDelegateTool({ action: 'start', device: 'dell', prompt: 'first prompt task' }, 'turn-1', 'chat-1');
    assert.equal(r1.ok, true);
    const id1 = /\b(t\d+)\b/.exec(r1.title)?.[1];
    assert.ok(id1, 'expected task id for first task');

    // 2. Duplicate in-flight prompt on same device should deduplicate and return existing task id
    const dup = await mgr.runDelegateTool({ action: 'start', device: 'dell', prompt: 'first prompt task' }, 'turn-1', 'chat-1');
    assert.equal(dup.ok, true);
    assert.match(dup.title, new RegExp(`Already running ${id1}`));

    // 3. Different prompt on same device should queue and run strictly after first finishes
    const r2 = await mgr.runDelegateTool({ action: 'start', device: 'dell', prompt: 'second distinct task' }, 'turn-1', 'chat-1');
    assert.equal(r2.ok, true);
    const id2 = /\b(t\d+)\b/.exec(r2.title)?.[1];
    assert.ok(id2 && id2 !== id1, 'expected separate task id for second distinct prompt');

    // Confirm second task is marked queued while first is running
    const midSnap = mgr.snapshot();
    const midTask2 = midSnap.tasks.find((t) => t.id === id2);
    assert.equal(midTask2.queued, true);

    // Wait for both tasks to complete
    const waited = await mgr.runDelegateTool({ action: 'wait', task: `${id1},${id2}`, timeout: '15' }, 'turn-1', 'chat-1');
    assert.equal(waited.ok, true);
    assert.match(waited.title, /Collected 2\/2/);

    // Verify strict serialization (max concurrency === 1) and dedupe (only 2 HTTP requests, not 3)
    assert.equal(chatReqsTotal, 2);
    assert.equal(maxConcurrentChatReqs, 1);

    // Verify both fallback chunk-based tok/s (task 1) and llama.cpp timings tok/s (task 2)
    const snap = mgr.snapshot();
    const t1 = snap.tasks.find((t) => t.id === id1);
    const t2 = snap.tasks.find((t) => t.id === id2);
    assert.equal(t1.status, 'done');
    assert.equal(t2.status, 'done');
    assert.ok(typeof t1.tokS === 'number' && t1.tokS > 0, `expected chunk-measured tokS > 0, got ${t1.tokS}`);
    assert.equal(t2.tokS, 52.4);
    assert.equal(snap.devices.find((d) => d.id === 'dell').lastTokS, 52.4);
    assert.equal(t2.queued, undefined);

    await mgr.shutdownAll();
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(profile, { recursive: true, force: true });
  }
});
