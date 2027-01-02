# Remote Web Access (Permanent Cloudflare Named Tunnel + Mobile Companion)

Monitor and steer LocalMaxxer chats and Autonomous Projects from your phone or any browser using a permanent custom domain (e.g. `https://lm.lancegood.com`) with **zero router port forwarding** and **no Quick Tunnel inactivity timeouts**.

## Architecture

- **1:1 Desktop UI Parity (`app/ui/remote.html`, `app/ui/remote.css`, `app/src/renderer/remote.ts`)**:
  - Serves LocalMaxxer's own desktop stylesheet (`/styles.css`) and native renderer modules (`/js/dom.js`, `/js/markdown.js`, `/js/agent.js`, `/js/autonomous.js`) so chat bubbles, Markdown, code highlighting, collapsible thinking blocks, tool-step groups, Stage Handoff cards, Cloud Supervisor cards, the Autonomous Project bar, and the composer match the desktop app 1:1.
  - Adds a thin responsive layer (`/remote.css`) for phone slide-over chat drawers, iOS safe-area insets, and PWA ("Add to Home Screen") support.
- **Single Source of Truth (`app/src/main/remoteServer.ts`)**:
  - Lightweight loopback-only HTTP + SSE server bound strictly to `127.0.0.1:<port>` (default `18420`).
  - Streams throttled live snapshots from the desktop renderer to connected phone clients over Server-Sent Events (`/api/events`) with 20s keepalive heartbeats.
  - Forwards actions (`send_message`, `select_chat`, `new_chat`, `stop`, `pause_autonomous`, `resume_autonomous`, `ask_supervisor`, `toggle_autonomous`) directly to the running desktop window so desktop and phone stay 100% in sync.
- **Permanent Cloudflare Named Tunnel (`app/src/main/remoteTunnel.ts`)**:
  - Supports **Named Tunnels** (`cloudflared tunnel --no-autoupdate run --token <token>`) with encrypted token storage (Electron `safeStorage` / OS keychain), automatic reconnect backoff on disconnect, and optional auto-start on launch.
  - Also supports temporary **Quick Tunnels** (`*.trycloudflare.com`) for zero-domain testing.

## Security Model

Because LocalMaxxer can run local shell and file tools, remote exposure is fail-closed:

1. **Loopback-only binding**: Server listens exclusively on `127.0.0.1`.
2. **Cloudflare Access (Zero Trust) — Recommended**:
   - In `cloudflare_access` auth mode, any proxied request (`cf-ray`, `cf-connecting-ip`, or `x-forwarded-*`) **must** include valid `Cf-Access-Authenticated-User-Email` and `Cf-Access-Jwt-Assertion` headers from Cloudflare Access (optionally restricted to an allowlist of emails).
   - No separate LocalMaxxer password is required when using Cloudflare Access.
3. **Built-in Password Auth (Optional / Quick Tunnel)**:
   - Salted `scrypt` password hashes + HMAC-SHA256 signed `HttpOnly; SameSite=Lax` (and `Secure` over HTTPS) cookies, 5-attempt brute-force lockout, CSRF `Origin` validation on all `POST` requests, and one-click **Revoke sessions**.
4. **Encrypted Secrets**: Tunnel tokens are encrypted at rest via `safeStorage` and redacted from logs.

## Permanent Custom Domain Setup (Cloudflare Zero Trust)

If your domain (e.g. `lancegood.com`) is already on Cloudflare DNS:

1. Open **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**.
2. Name it (e.g. `localmaxxer-home`) and copy the **tunnel token** (`eyJ...`).
3. Under the tunnel's **Public Hostname** tab, add:
   - **Subdomain**: `lm` · **Domain**: `lancegood.com`
   - **Service**: `HTTP` → `127.0.0.1:18420`
4. *(Recommended)* Under **Cloudflare Zero Trust → Access → Applications → Add an application → Self-hosted**:
   - Domain: `lm.lancegood.com`
   - Policy: **Allow** → Include **Emails** → your email address.
5. In **LocalMaxxer → Settings → Remote Access**:
   - Turn on **Remote Web Access** (port `18420`).
   - Set **Authentication** to **Cloudflare Access (Zero Trust)** (optionally add your email under **Allowed emails**).
   - Set **Cloudflare Tunnel mode** to **Permanent Custom Domain (Named Tunnel)**.
   - Enter `lm.lancegood.com`, paste and **Save token**, turn on **Auto-start tunnel with LocalMaxxer**, and click **Start Tunnel**.
6. Open `https://lm.lancegood.com` on your iPhone (and tap **Share → Add to Home Screen** for a full-screen app icon).
