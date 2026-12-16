# Cloudborne Desktop contributor notes

## Verification commands

Run from this directory:

```sh
npm install
npm run build
npm test -- --run
cargo test --manifest-path src-tauri/Cargo.toml
```

Use `CLOUDBORNE_HOME=<directory>` for isolated configuration tests; do not touch a developer's real tool configuration in tests.

## Project boundaries

- React/Tailwind UI lives in `src/`; Tauri/Rust integration lives in `src-tauri/src/`.
- Tool detection and configuration adapters are under `src-tauri/src/tools/`; preserve backup and atomic-write behavior when changing them.
- Windows ZCode detection must not assume `C:` or `%LOCALAPPDATA%`; keep per-user/machine 32/64-bit registry and App Paths fallbacks covered by tests.
- Keep credentials, updater private keys, and machine-specific configuration out of source, docs, and commits.
- Windows WebView2 draws native `<select>` popups from the element's own colors, so translucent dark-mode fills become unreadable there while macOS looks fine. Give new selects `className="field"` so the opaque option colors in `src/styles/core.css` apply.
- Scope DDZ state classes with `ddz-`; the chat `.turn` class changes layout spacing. Keep avatar/status slots stable across turns and fit the game to the actual pane width and height.
- After changing the pinned Codex `VERSION` in `src-tauri/src/agent/runtime.rs`, run the ignored agent tests (README 开发); `request_user_input` in Default mode depends on an under-development Codex feature.
- Browser simulation and release checks do not establish native Tauri live-game acceptance. DDZ behavior, evidence and rollback boundaries live in [the DDZ document](docs/DOUDIZHU-IMPROVEMENT-2026-10-15.md).
- Card-pack UI (`src/lottery/`, `FoilPack`, `PackPortal`, `PrizeCard`): `.pk-face` and `.pk-back` declare `container-type: inline-size`, so never use `cqw` for padding on those containers themselves (CSS resolves self `cqw` against the viewport); use `%` instead. Keep `.pk-core-star-anchor` aligned to the cutout coordinates in `brand/dist/mark-path.json`.
- Card-pack business boundaries: dragging 0–55% and releasing must never call `api.lotteryOpen`; in 2–10× openings, Epic/Legendary draws land face-down and the top summary pill must not spoil unflipped dollar totals; sound mute state persists in `localStorage['cloudborne.lottery.sound']`. The card face must not show anything derived from draw ids or site-wide counts (a `NO.xxx` serial was removed in v0.9.36), and `SlotDigits` must keep the real amount hidden (zeros) until its reels spin. First-open boost applies strictly to non-bought earn-pool chests (`bonus.first_earn_pos` / `earn_chests` / `next_open_boosted` from Relay `.212`, safely falling back to `dailyUnopened > 0` on older relays): never stamp `首开 ×2` on buy-pool packs, label `source === 'bonus' && pool === 'buy'` as `购包奖励` / `Buy bonus`, share a `LatestSeqGuard` + account-scoped `App.tsx` reconciliation across `LotteryView` / `PackPortal`, keep open/buy mutually exclusive, and lock stale commits across Shanghai midnight/activity boundaries.
- Local Remote MCP config management (`src-tauri/src/mcp.rs`): keep Codex MCP in its own `# >>> cloudborne-mcp` block in `~/.codex/config.toml` so it coexists with `# >>> cloudborne-desktop`; never overwrite credential-bearing unmanaged Claude MCP entries in `~/.claude.json`; redact secrets from TOML parse diagnostics and verify the pre-write file snapshot before atomic replace.
- Agent PAT Step-Up (`src/components/AgentAccessView.tsx`, `src/components/TotpStepUpDialog.tsx`, `src-tauri/src/api/relay.rs`, `src-tauri/src/error.rs`): handle `POST /api/v1/user/totp/step-up` (`{"code": "..."}`) and preserve structured HTTP 403 `STEP_UP_REQUIRED` / `STEP_UP_TOTP_NOT_ENABLED` without triggering JWT refresh or logout.
- Dual-station isolation (`src-tauri/src/station.rs`, `src-tauri/src/session.rs`): Global (`api.cloudborne.cn`) retains legacy storage keys (`accounts`, `session.<uid>`, `password.<uid>`, `agent-pat-<uid>`) for zero-relogin upgrades; CN (`cn.cloudborne.cn`) uses `cn`-prefixed keys and custom `CLOUDBORNE_ORIGIN` origins hash-isolate by origin and disable hot switching. Because SG and CN databases assign overlapping numeric user IDs, every client hook, localStorage key, built-in assistant session, and UI `<main>` key must scope by `<station>:<userId>`.
- Dual-station online payment & resume (`src/paymentAccess.ts`, `src/components/WalletView.tsx`, `src-tauri/src/api/relay.rs`, `src-tauri/src/error.rs`): mirror Relay `.206` `canUseOnlineTopup` / `canViewPaymentOrders` (allowing synced retail & synced admin accounts on CN when `payment_enabled && !payment_balance_disabled`, while blocking `managed_by_partner` and CN-local `admin@cn.cloudborne.cn` / `operator`). Rust `payment_create_order` and `payment_order_resume` fill missing/blank `return_url` from the active station origin and decode known `Error::coded` payment reasons even on 5xx/408 (`PAYMENT_PROXY_UNAVAILABLE`). Keep per-order resume/verify/cancel locks and settled state in the `<station>:<userId>`-scoped `PaymentOrderTracker` so tab/view remounts cannot bypass mutual exclusion, serialize `already_paid` cancel handling by verifying authoritative status before refreshing balance, and restrict desktop resume handoff to balance orders with a `pay_url` (directing QR-only or subscription orders to the web console).
- Membership discount contract (`src/membership.ts`): Relay `discount_percent` is the **payable** percentage (`100` = standard/no discount, `95` = `95折` / `5% off`, `90` = `9折` / `10% off`, `85` = `85折` / `15% off`), matching Relay `membershipDiscount.ts`; never invert it as `(100 - p) / 10`. Before adapting any Relay API field in Desktop, verify its exact unit and semantics in the Relay backend/frontend source rather than inferring from the field name.
- Theme & CSS architecture (`src/theme.ts`, `src/styles/`): 3-state appearance (`system | light | dark`) sets `html[data-theme="light"|"dark"]` and `.dark` synchronously before mount; never introduce `@media (prefers-color-scheme: dark)` in CSS—always gate dark styles on `html[data-theme='dark']`.
- Channel Monitor V2 (`src/components/StatusView.tsx`, `src-tauri/src/api/relay.rs`): default to zero-number 3-state V2 (`GET /api/v1/channel-monitor-v2/public-status`) when `channel_monitor_mode !== 'v1'`, falling back to legacy V1 on CN (`v1`) or HTTP 404. Never render percentages, counts, latencies, or internal IDs in V2 mode.
- Built-in task assistant MCP (`src-tauri/src/agent/`): isolate sessions by `account_id + origin`, degrade gracefully without blocking chat when a relay returns 404/5xx on PAT endpoints, and revoke assistant PATs on logout/account removal (retrying pending revocations).
- Desktop Passkey auth (`src-tauri/src/desktop_auth.rs`, `src-tauri/src/api.rs`, `src/components/Login.tsx`): bind the RFC 8252 loopback listener strictly to `127.0.0.1:0` with bounded concurrency (`Semaphore` + `JoinSet`), disable redirects (`Policy::none()`) on `POST /api/v1/auth/desktop/exchange`, gate session commits on monotonic `attempt_id` (revoking unused refresh tokens on cancel), preserve saved passwords and `pending_2fa` isolation, and keep closed-port assertions (`assert_closed`) outside short timeouts (e.g. `500ms`) in Rust tests because Windows loopback `ECONNREFUSED` takes ~2s.

## Release checklist

Keep the version synchronized in `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`, and commit the matching `package-lock.json` and `src-tauri/Cargo.lock` bumps with them. Run the verification commands before tagging `v*`; CI builds the macOS and Windows installers and publishes updater metadata through the GitHub Release workflow.
