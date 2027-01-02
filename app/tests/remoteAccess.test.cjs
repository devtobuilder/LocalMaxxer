const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const { RemoteWebServer, hashPassword, verifyPassword } = require('../dist/main/remoteServer.js');
const { RemoteTunnelManager, normalizeHostname, normalizePublicUrl } = require('../dist/main/remoteTunnel.js');

const UI_ROOT = path.resolve(__dirname, '..', 'ui');

test('hashPassword / verifyPassword validates scrypt hashes safely', () => {
  const h = hashPassword('super-secret-pass');
  assert.equal(verifyPassword('super-secret-pass', h), true);
  assert.equal(verifyPassword('wrong-pass', h), false);
});

test('RemoteWebServer enforces Cloudflare Access fail-closed auth and forwards actions over loopback', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmx-rem-cf-'));
  const actions = [];
  const srv = new RemoteWebServer({
    dataFile: path.join(dir, 'remote-access.json'),
    uiRoot: UI_ROOT,
    onAction: (a) => { actions.push(a); return { ok: true }; },
  });
  try {
    await srv.updateConfig({
      enabled: true,
      port: 0, // ephemeral test port
      authMode: 'cloudflare_access',
      allowedEmails: ['owner@lancegood.com'],
      allowLocalBypass: true,
    });
    // Start explicitly on port 0 if clampPort kept 18420; pick a random free high port
    await srv.stop();
    const port = 24000 + Math.floor(Math.random() * 10000);
    await srv.updateConfig({ enabled: true, port });
    const base = `http://127.0.0.1:${port}`;

    srv.publishSnapshot({
      updatedAt: Date.now(),
      theme: 'dark',
      modelName: 'Qwen 4',
      ctxRoom: 65536,
      ctxUsed: 12000,
      busy: false,
      supBusy: false,
      supReady: true,
      autoModeOn: true,
      activeChatId: 'c1',
      chats: [{ id: 'c1', title: 'N64 Plan', updated: Date.now(), hasAutonomous: true, stageLabel: 'S8/13' }],
      activeChat: { id: 'c1', title: 'N64 Plan', messages: [] },
    });

    // Health + static desktop CSS & remote shell load cleanly
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.app, 'LocalMaxxer');
    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /\/styles\.css/);
    assert.match(html, /\/js\/remote\.js/);

    // Proxied request (with cf-ray) WITHOUT Cloudflare Access headers MUST fail closed (401)
    const noCf = await fetch(`${base}/api/state`, { headers: { 'cf-ray': 'abc123-IAD' } });
    assert.equal(noCf.status, 401);

    // Wrong email MUST be rejected (401)
    const wrongEmail = await fetch(`${base}/api/state`, {
      headers: {
        'cf-ray': 'abc123-IAD',
        'cf-access-authenticated-user-email': 'intruder@example.com',
        'cf-access-jwt-assertion': 'eyJfake.jwt.token',
      },
    });
    assert.equal(wrongEmail.status, 401);

    // Valid Cloudflare Access headers with allowed email MUST succeed (200)
    const okState = await fetch(`${base}/api/state`, {
      headers: {
        'cf-ray': 'abc123-IAD',
        'cf-access-authenticated-user-email': 'owner@lancegood.com',
        'cf-access-jwt-assertion': 'eyJfake.jwt.token',
      },
    });
    assert.equal(okState.status, 200);
    const snap = await okState.json();
    assert.equal(snap.activeChatId, 'c1');

    // Action forwarding works
    const actRes = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'cf-ray': 'abc123-IAD',
        'cf-access-authenticated-user-email': 'owner@lancegood.com',
        'cf-access-jwt-assertion': 'eyJfake.jwt.token',
      },
      body: JSON.stringify({ type: 'send_message', chatId: 'c1', text: 'Focus on Stage 8 tests' }),
    });
    assert.equal(actRes.status, 200);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'send_message');
    assert.equal(actions[0].text, 'Focus on Stage 8 tests');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RemoteWebServer enforces password sessions, CSRF origin check, brute-force lockout, and session revocation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmx-rem-pw-'));
  const port = 34000 + Math.floor(Math.random() * 10000);
  const srv = new RemoteWebServer({
    dataFile: path.join(dir, 'remote-access.json'),
    uiRoot: UI_ROOT,
    onAction: () => ({ ok: true }),
  });
  try {
    srv.setPassword('my-strong-pw');
    await srv.updateConfig({ enabled: true, port, authMode: 'password', allowLocalBypass: false });
    const base = `http://127.0.0.1:${port}`;

    // Unauthenticated state rejected
    assert.equal((await fetch(`${base}/api/state`)).status, 401);

    // Cross-origin login blocked (CSRF)
    const csrf = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ password: 'my-strong-pw' }),
    });
    assert.equal(csrf.status, 403);

    // Valid login sets HttpOnly cookie and unlocks /api/state
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'my-strong-pw' }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^lmx_remote_sid=/);
    assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).status, 200);

    // Revoking sessions immediately invalidates the cookie
    srv.revokeSessions();
    assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).status, 401);

    // 5 failed logins trigger 429 lockout
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'my-strong-pw' }),
    });
    assert.equal(locked.status, 429);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RemoteTunnelManager manages permanent Named Tunnel lifecycle, encrypts token, redacts logs, and reconnects', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lmx-tun-'));
  try {
    assert.equal(normalizeHostname('https://lm.lancegood.com/'), 'lm.lancegood.com');
    assert.equal(normalizePublicUrl('lm.lancegood.com'), 'https://lm.lancegood.com');

    const spawned = [];
    const fakeSpawn = (bin, args) => {
      const child = new EventEmitter();
      child.pid = 99999;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      spawned.push({ bin, args, child });
      return child;
    };

    const xorCodec = {
      encrypt: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
      decrypt: (b) => b.toString('utf8').replace(/^ENC:/, ''),
    };

    const mgr = new RemoteTunnelManager({
      dataFile: path.join(dir, 'remote-tunnel.json'),
      tokenFile: path.join(dir, 'remote-tunnel-token.bin'),
      codec: xorCodec,
      findBinary: () => 'C:\\fake\\cloudflared.exe',
      spawnProc: fakeSpawn,
    });

    mgr.updateConfig({ mode: 'named', customHostname: 'lm.lancegood.com', autoStart: true });
    mgr.setToken('eyJsuperSecretTunnelToken12345');

    const started = mgr.start(18420);
    assert.equal(started.ok, true);
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args, ['tunnel', '--no-autoupdate', 'run', '--token', 'eyJsuperSecretTunnelToken12345']);

    // Emit registered connection -> online with permanent URL
    spawned[0].child.stderr.emit('data', 'INF Registered tunnel connection connIndex=0\n');
    assert.equal(mgr.getStatus().state, 'running');
    assert.equal(mgr.getStatus().url, 'https://lm.lancegood.com');

    // Token must be scrubbed from logs even if cloudflared echoes it
    spawned[0].child.stderr.emit('data', 'ERR debug token eyJsuperSecretTunnelToken12345\n');
    const allLogs = mgr.getStatus().logs.map((l) => l.text).join('\n');
    assert.doesNotMatch(allLogs, /eyJsuperSecretTunnelToken12345/);

    // Unexpected exit transitions to reconnecting instead of dying silently
    spawned[0].child.emit('exit', 1, null);
    assert.equal(mgr.getStatus().state, 'reconnecting');
    assert.equal(mgr.getStatus().reconnects, 1);

    mgr.stop();
    assert.equal(mgr.getStatus().state, 'stopped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
