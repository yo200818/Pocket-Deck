# Implementation Plan: Device Pairing Security, Native Windows Actions & Mobile QR Onboarding

## Overview

Add end-to-end device pairing authentication, an expanded allowlisted native Windows action execution engine (`launch_app` and `type_text`), and mobile QR + PWA onboarding across `packages/protocol`, `apps/desktop`, and `apps/client`. Unpaired WebSocket clients will only be permitted to send `PAIR_REQUEST`; once validated via a CSPRNG 6-digit PIN or an existing paired `device_token`, the session is bound to a `DeviceSession` that enforces per-action token validation against an atomic paired-device store and executes allowlisted Windows actions asynchronously off the Tokio reactor thread.

## Architecture Decisions

1. **Unified `PAIR_REQUEST` + `PAIR_RESULT` Handshake on Unpaired Sockets:**
   - Unpaired WebSocket connections start with `DeviceSession { authorized: false }` and are strictly gated so only `PAIR_REQUEST` is accepted (all other message types, including `SYNC_CHECK` and `ACTION_REQUEST`, return `ERROR` with `code: "pairing_required"`). Broadcast config patches/snapshots are suppressed until the session is authorized.
   - `PAIR_REQUEST` supports either `{ pin, device_name? }` (first-time pairing) or `{ device_token, device_id? }` (reconnect authentication from `localStorage`), keeping `PAIR_REQUEST` as the sole message allowed prior to authorization.

2. **Hashed Persistent Device Tokens + Atomic Store (`paired-devices.json`):**
   - Pairing issues a 256-bit CSPRNG `device_token` returned once in `PAIR_RESULT` and stored in client `localStorage`.
   - `apps/desktop` persists only the SHA-256 token digest and device metadata (`device_id`, `device_name`, `paired_at_epoch_ms`, `last_seen_epoch_ms`) atomically to `app_data_dir/paired-devices.json` using temp-file + `sync_all` + `rename`.
   - Revoking a device removes it atomically from disk and broadcasts an internal revocation signal so any active WebSocket for that `device_id` immediately deauthorizes, sends `ERROR` (`device_revoked`), and drops access.

3. **`DeviceSession` Validation Hook + Asynchronous Execution (`actions.rs` & `server.rs`):**
   - `ACTION_REQUEST` includes `device_token`. Before executing, `handle_action_request` validates `device_token` via `DeviceSession::verify_action_token` against both the session's bound identity and the live `PairedDeviceStore` (catching mid-session revocations).
   - Validated action execution (`ShellExecuteW`, `SendInput`, `Command::spawn`) runs inside `tokio::task::spawn_blocking` so the Axum/Tokio event loop never blocks, then returns `ACTION_RESULT` (`succeeded`, `failed`, or `rejected` with reason) and feeds the `ActionDeduplicator`.

4. **Offline SVG QR Code + iOS Safari / Standalone PWA Onboarding:**
   - Rust generates the 6-digit CSPRNG PIN (rate-limited against LAN brute force) and renders the QR code for `http://<LAN-IP>:9420/deck?pin=<PIN>` offline as SVG using the `qrcode` crate (`default-features = false`), keeping zero external network calls and strict Tauri CSP compliance.
   - Because iOS Safari and an installed Home Screen PWA (`start_url: "/deck/"`) use isolated `localStorage` containers, `apps/client` supports both `?pin=<PIN>` auto-pairing in Safari and a touch-friendly 6-digit PIN keypad screen when opened without a stored `device_token`.

5. **Zero-Shell Native Windows Actions & Zero-Dep File Picker:**
   - `launch_app` enforces strict path allowlist rules (absolute path, no `..` traversal, no quotes/control chars, `.exe` extension) and spawns directly via `std::process::Command::new(path)` with zero shell (`cmd.exe`) and zero client-supplied arguments.
   - `type_text` validates length (`1..=1000` chars) and allowed characters (printable + `\n`, `\r\n`, `\t`), dispatching UTF-16 code units via Win32 `SendInput` (`KEYEVENTF_UNICODE`).
   - Desktop `.exe` browsing uses a native Win32 `GetOpenFileNameW` (`comdlg32`) `pick_executable` Tauri command inside `spawn_blocking`, avoiding extra Tauri plugin weight and keeping the release binary well under 20 MB.

## Task List

### Phase 1: Protocol & Pairing Security Foundation
- [ ] Task 1: Extend shared TypeScript & Rust protocol schemas for pairing and new actions
- [ ] Task 2: Build CSPRNG 6-digit PIN manager, QR SVG generator, and atomic `PairedDeviceStore`

### Checkpoint: Phase 1 Verification
- [ ] Rust unit tests pass for protocol serialization, PIN generation/rate-limiting, and atomic paired-device persistence/revocation

### Phase 2: WebSocket Auth Gate & `DeviceSession` Execution Pipeline
- [ ] Task 3: Enforce unpaired `PAIR_REQUEST`-only WebSocket gate, token auth, and live revocation in `server.rs`
- [ ] Task 4: Add `DeviceSession` token verification hook and asynchronous `spawn_blocking` action execution

### Checkpoint: Phase 2 Verification
- [ ] Integration unit tests pass for unpaired rejection, PIN pairing, token reconnect, device revocation, and `ACTION_REQUEST` token validation

### Phase 3: Native Windows Action Execution (`launch_app` & `type_text`)
- [ ] Task 5: Expand `config.rs` and `actions.rs` with allowlisted `launch_app`, `type_text`, and Win32 `pick_executable`

### Checkpoint: Phase 3 Verification
- [ ] `cargo test` and `cargo check` pass cleanly for all `config`, `actions`, `pairing`, and `server` tests

### Phase 4: Desktop & Mobile Client UI + End-to-End Verification
- [ ] Task 6: Add QR onboarding card, 6-digit PIN controls, paired devices revocation UI, and `.exe` / snippet editor in `apps/desktop`
- [ ] Task 7: Implement `?pin=` auto-pair, `localStorage` device token persistence, PIN entry gate, and action error display in `apps/client`

### Checkpoint: Full End-to-End Build & Verification
- [ ] `npm run build`, `npm run check:rust`, and `cargo test` succeed with client bundle embedded cleanly
- [ ] Manual end-to-end verification checklist passes

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| iOS Safari and installed Home Screen PWA do not share `localStorage`, so `?pin=` paired in Safari isn't present in the PWA | High | Provide a clean 6-digit PIN keypad screen in `apps/client` whenever no `device_token` is present in `localStorage`, alongside `?pin=` auto-pairing in Safari |
| Brute-force guessing of 6-digit PIN over LAN | Medium | Rate-limit failed PIN attempts (exponential cooldown / auto-lock after 5 consecutive failures) and allow one-click PIN regeneration in Desktop UI |
| `SendInput` `KEYEVENTF_UNICODE` drops newlines or high-surrogate characters if formatted improperly | Medium | Map `\r\n` / `\n` to `VK_RETURN`, `\t` to `VK_TAB`, validate allowed characters in `config.rs`, and send paired down/up `KEYBDINPUT` events per UTF-16 code unit |
| `GetOpenFileNameW` blocks UI thread or fails on non-main thread | Low | Run `GetOpenFileNameW` inside `tokio::task::spawn_blocking` with `OFN_NOCHANGEDIR` so process CWD is never mutated |
| Release binary size bloat toward 20 MB cap | Low | Reuse existing `Cargo.lock` dependencies (`sha2`, `getrandom`) and enable `qrcode` with `default-features = false` |

## Open Questions

None — all requirements fit cleanly into the existing Tauri v2 + Axum + React/Vite architecture. Ready for review and implementation approval.
