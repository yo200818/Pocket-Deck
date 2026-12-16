# Tasks: Device Pairing Security, Native Windows Actions & Mobile QR Onboarding

## Task 1: Extend shared TypeScript & Rust protocol schemas for pairing and new actions

**Description:** Update `packages/protocol/src/index.ts` and `apps/desktop/src-tauri/src/protocol.rs` to define `PAIR_REQUEST` and `PAIR_RESULT` message types and payloads, add `device_token` to `ActionRequestPayload`, and add `launch_app` (`app_path`) and `type_text` (`text`) to `ActionType` and `ActionParameters`.

**Acceptance criteria:**
- [x] `MessageType` includes `PAIR_REQUEST` and `PAIR_RESULT` identically in `packages/protocol/src/index.ts` and `protocol.rs`
- [x] `PairRequestPayload` and `PairResultPayload` structs/interfaces match across TypeScript and Rust
- [x] `ActionRequestPayload` includes `device_token: string` in both TypeScript and Rust, and `ActionType` / `ActionParameters` include `launch_app` (`app_path`) and `type_text` (`text`)

**Verification:**
- [x] Tests pass: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml protocol`
- [x] Build succeeds: `npm --workspace=apps/client run build && npm --workspace=apps/desktop run build`

**Dependencies:** None

**Files likely touched:**
- `packages/protocol/src/index.ts`
- `apps/desktop/src-tauri/src/protocol.rs`

**Estimated scope:** Small (2 files)

---

## Task 2: Build CSPRNG 6-digit PIN manager, QR SVG generator, and atomic `PairedDeviceStore`

**Description:** Create `apps/desktop/src-tauri/src/pairing.rs` implementing CSPRNG 6-digit PIN generation + brute-force cooldown, offline QR SVG generation (`qrcode` crate with `default-features = false`) for `http://<LAN-IP>:9420/deck?pin=<PIN>`, and `PairedDeviceStore` backed atomically by `app_data_dir/paired-devices.json` storing SHA-256 token digests and device metadata.

**Acceptance criteria:**
- [x] 6-digit zero-padded PIN is generated via CSPRNG without modulo bias, supports regeneration, and enforces failure cooldown after repeated invalid attempts
- [x] QR SVG is generated locally without external requests and encodes `http://<LAN-IP>:9420/deck?pin=<PIN>`
- [x] `PairedDeviceStore` creates, verifies (via SHA-256 digest), updates `last_seen`, lists public device metadata, and revokes devices using atomic temp-file + `sync_all` + `rename` writes

**Verification:**
- [x] Tests pass: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml pairing`
- [x] Build succeeds: `npm run check:rust`

**Dependencies:** Task 1

**Files likely touched:**
- `apps/desktop/src-tauri/Cargo.toml`
- `apps/desktop/src-tauri/src/pairing.rs`
- `apps/desktop/src-tauri/src/config.rs` (if sharing atomic write helper)

**Estimated scope:** Medium (2-3 files)

---

## Checkpoint: After Tasks 1-2
- [x] `cargo test` passes for protocol and pairing modules
- [x] `npm run check:rust` compiles without warnings or errors

---

## Task 3: Enforce unpaired `PAIR_REQUEST`-only WebSocket gate, token auth, and live revocation in `server.rs`

**Description:** Wire `PairingManager` and `PairedDeviceStore` into `ServerRuntime` (`server.rs` and `lib.rs`). Gate unpaired WebSocket connections so only `PAIR_REQUEST` is accepted and config broadcasts are suppressed until paired, support PIN pairing and `device_token` reconnects, and handle live device revocation across active sockets plus Tauri commands (`get_pairing_info`, `regenerate_pairing_pin`, `list_paired_devices`, `revoke_paired_device`).

**Acceptance criteria:**
- [x] Unpaired WebSocket clients attempting `SYNC_CHECK`, `ACTION_REQUEST`, or `PING` receive `ERROR` (`pairing_required`) and never receive `CONFIG_SNAPSHOT` / `CONFIG_PATCH` broadcasts
- [x] Valid `PAIR_REQUEST` with PIN issues a persistent `device_token` via `PAIR_RESULT`, registers the device atomically, and promotes `DeviceSession`; valid `PAIR_REQUEST` with `device_token` re-authorizes reconnecting clients
- [x] Revoking a paired device via Desktop UI/Tauri command persists the removal and immediately deauthorizes/notifies any live WebSocket session for that `device_id`

**Verification:**
- [x] Tests pass: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml server`
- [x] Build succeeds: `npm run check:rust`

**Dependencies:** Task 2

**Files likely touched:**
- `apps/desktop/src-tauri/src/server.rs`
- `apps/desktop/src-tauri/src/lib.rs`

**Estimated scope:** Medium (2 files)

---

## Task 4: Add `DeviceSession` token verification hook and asynchronous `spawn_blocking` action execution

**Description:** Replace the temporary `unauthenticated_lan_preview` session helper in `actions.rs` with real paired `DeviceSession` state and a `verify_action_token` hook validated against `PairedDeviceStore`. Execute validated `ACTION_REQUEST` handlers asynchronously inside `tokio::task::spawn_blocking` in `server.rs` and return `ACTION_RESULT` (`succeeded`, `failed`, or `rejected` with reason).

**Acceptance criteria:**
- [x] Every incoming `ACTION_REQUEST` validates `device_token` through `DeviceSession` and `PairedDeviceStore` before action lookup or execution
- [x] Missing, mismatched, or revoked tokens are rejected with `ACTION_RESULT` (`status: "rejected"`, `code: "unauthorized"` + clear reason)
- [x] Authorized actions execute inside `tokio::task::spawn_blocking` and return `ACTION_RESULT` (`succeeded` or `failed` + reason) with deduplication preserved

**Verification:**
- [x] Tests pass: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml actions`
- [x] Build succeeds: `npm run check:rust`

**Dependencies:** Task 3

**Files likely touched:**
- `apps/desktop/src-tauri/src/actions.rs`
- `apps/desktop/src-tauri/src/server.rs`

**Estimated scope:** Small (2 files)

---

## Checkpoint: After Tasks 3-4
- [x] All WebSocket pairing, token auth, revocation, and async action tests pass
- [x] `npm run check:rust` passes cleanly

---

## Task 5: Expand `config.rs` and `actions.rs` with allowlisted `launch_app`, `type_text`, and Win32 `pick_executable`

**Description:** Implement strict allowlist validation in `config.rs` for `launch_app` (absolute path, no `..` traversal, no quotes/control chars, `.exe` suffix) and `type_text` (1..=1000 chars, allowed text/whitespace only). Implement native Windows execution in `actions.rs` (`Command::new` direct spawn with zero shell/args for `launch_app`, `SendInput` `KEYEVENTF_UNICODE` for `type_text`), plus a `pick_executable` Tauri command using `GetOpenFileNameW` (`comdlg32`).

**Acceptance criteria:**
- [x] `validate_action` rejects relative paths, `..` traversal, non-`.exe` targets, extra parameters, empty snippets, or snippets with disallowed control chars
- [x] `launch_app` verifies the `.exe` exists on disk and launches directly without `cmd.exe` or arbitrary arguments, returning descriptive errors on failure
- [x] `type_text` sends Unicode key events via `SendInput` (`KEYEVENTF_UNICODE`), handling `\n` and `\t` cleanly, and `pick_executable` returns the selected `.exe` path or `null` on cancel

**Verification:**
- [x] Tests pass: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`
- [x] Build succeeds: `npm run check:rust`

**Dependencies:** Task 4

**Files likely touched:**
- `apps/desktop/src-tauri/src/config.rs`
- `apps/desktop/src-tauri/src/actions.rs`
- `apps/desktop/src-tauri/src/lib.rs`

**Estimated scope:** Medium (3 files)

---

## Checkpoint: After Task 5
- [x] Full Rust test suite (`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`) passes
- [x] Existing and new action types pass strict allowlist validation tests

---

## Task 6: Add QR onboarding card, 6-digit PIN controls, paired devices revocation UI, and `.exe` / snippet editor in `apps/desktop`

**Description:** Update `apps/desktop/src/App.tsx`, `apps/desktop/src/styles.css`, and add a `PairingPanel` component to display the scannable QR code (`http://<LAN-IP>:9420/deck?pin=<PIN>`), 6-digit PIN, `"Regenerate PIN"` button, mobile tip (`"Scan with Camera -> Add to Home Screen"`), and the paired devices list with `"Revoke"` buttons. Extend `DeckEditor.tsx` to configure `launch_app` (with `"Browse .exe..."` button invoking `pick_executable`) and `type_text` (`<textarea>` snippet input).

**Acceptance criteria:**
- [x] Desktop dashboard renders the QR SVG, 6-digit PIN, copyable pairing URL, `"Scan with Camera -> Add to Home Screen"` tip, and `"Regenerate PIN"` control
- [x] Desktop UI lists paired devices and revokes access immediately on click, updating via Tauri events
- [x] `DeckEditor.tsx` supports creating/editing `launch_app` (via native file picker) and `type_text` actions and broadcasts updates to paired clients

**Verification:**
- [x] Build succeeds: `npm --workspace=apps/desktop run build`
- [ ] Manual check: Verify QR SVG renders cleanly, file picker selects an `.exe`, and device revocation removes the device from the list

**Dependencies:** Task 5

**Files likely touched:**
- `apps/desktop/src/App.tsx`
- `apps/desktop/src/components/PairingPanel.tsx`
- `apps/desktop/src/components/DeckEditor.tsx`
- `apps/desktop/src/styles.css`

**Estimated scope:** Medium (4 files)

---

## Task 7: Implement `?pin=` auto-pair, `localStorage` device token persistence, PIN entry gate, and action error display in `apps/client`

**Description:** Update `apps/client/src/hooks/useDeckSocket.ts`, `apps/client/src/App.tsx`, and `apps/client/src/styles.css` to authenticate via `PAIR_REQUEST` on every WebSocket connect, consume `?pin=<PIN>` from the QR URL (auto-pairing and cleaning the URL), persist `device_id`/`device_token` in `localStorage`, render a touch-friendly 6-digit PIN pairing gate when unpaired/revoked (essential for iOS standalone PWAs), attach `device_token` to every `ACTION_REQUEST`, and display `ACTION_RESULT` failure/rejection reasons clearly.

**Acceptance criteria:**
- [x] Scanning `http://<LAN-IP>:9420/deck?pin=<PIN>` automatically pairs, stores `device_token` in `localStorage`, removes `?pin=` from the URL, and syncs the deck config
- [x] Unpaired or revoked clients (including newly installed iOS Home Screen PWAs with empty `localStorage`) show a clean 6-digit PIN entry screen and clear stale tokens on `device_revoked` / `invalid_token`
- [x] Every `ACTION_REQUEST` sends `device_token` and displays `ACTION_RESULT` `succeeded` or `failed`/`rejected` reason in the client UI

**Verification:**
- [x] Build succeeds: `npm --workspace=apps/client run build`
- [ ] Manual check: Test QR URL auto-pairing, page reload token reconnect, device revocation kick-out, and desktop `launch_app` / `type_text` execution from mobile/browser

**Dependencies:** Task 6

**Files likely touched:**
- `apps/client/src/hooks/useDeckSocket.ts`
- `apps/client/src/App.tsx`
- `apps/client/src/styles.css`

**Estimated scope:** Medium (3 files)

---

## Checkpoint: Full End-to-End Build & Verification
- [x] `npm run build` succeeds (builds `apps/client` embedded into `apps/desktop` and builds `apps/desktop`)
- [x] `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` passes all tests
- [x] `npm run check:rust` succeeds cleanly
- [ ] End-to-end flow works: QR scan / `?pin=` auto-pair -> A2HS PIN pair -> button tap runs `launch_app` / `type_text` -> desktop device revoke blocks subsequent actions immediately
