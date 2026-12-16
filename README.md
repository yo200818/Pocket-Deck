# PocketDeck

PocketDeck turns any phone or tablet on your local network into a responsive, tactile control deck for Windows—compiled into a single lightweight **Tauri v2 Rust + React/Vite** Windows executable with zero Python or external background daemons.

## Architecture

- **`apps/desktop`** — Windows Configuration Studio & Tray Host:
  - **Embedded Rust Backend (`apps/desktop/src-tauri`)**: Runs an in-process `axum` HTTP + WebSocket server on `0.0.0.0:9420`, embeds the compiled mobile web client via `rust-embed`, advertises `_pocketdeck._tcp.local.` via `mdns-sd`, persists `deck-config.json`, `paired-devices.json`, and `obs-settings.json` atomically with monotonic `revision` increments, and minimizes cleanly to the Windows System Tray.
  - **3-Pane Studio UI (`apps/desktop/src`)**: Profiles/Pages/Grid presets (`3×2`, `4×3`, `5×3`) sidebar, beveled hardware live deck preview with HTML5 drag-and-drop move/swap, an inspector with starter presets, HSL/RGB color wheel + saved swatches, custom icon upload, `.exe` logo & website favicon extraction, Win32 `WH_KEYBOARD_LL` shortcut recording, multi-action sequences & folders, live **Test Action** execution, and in-app auto-update checking.
- **`apps/client`** — Mobile / Web Deck & Tauri Mobile Shell:
  - Served at `http://<LAN-IP>:9420/deck` with `Cache-Control: no-store, no-cache, must-revalidate` bundle headers.
  - Apple Control Center-inspired dark chassis UI using pure CSS container queries (`--key`) and transitions, auto-transposing grids between portrait and landscape, horizontal swipe page navigation, 500ms long-press action peek sheet, `navigator.vibrate` haptic taps, fullscreen toggle, and `navigator.wakeLock` + silent-video LAN HTTP keep-awake fallback.
  - Packages into a native Android `.apk` (and iOS shell) via `apps/client/src-tauri` with edge-to-edge portrait/landscape viewport handling, LAN `ws://` cleartext transport support, and persistent host IP & device token storage.
- **`packages/protocol`** — Shared TypeScript protocol types (`PROTOCOL_VERSION = 2`), incremental `applyConfigPatch` reducer, icon/color presets, and `DeckIcon` renderer (built-in SVG icons + extracted/custom `data:image/...` logos).

## Device Pairing & Security

1. Launch PocketDeck Desktop and open **Pair & Devices** in the Studio header.
2. Choose either pairing flow:
   - **Browser / iOS & Android PWA**: Scan the offline-generated QR code with your phone camera (opens `http://<LAN-IP>:9420/deck?pin=XXXXXX`), or browse to `http://<LAN-IP>:9420/deck` and enter the 6-digit PIN manually. Use **Share → Add to Home Screen** (iOS Safari) or **Install App** (Android Chrome) for a standalone app.
   - **Native Android Companion APK**: Open the PocketDeck app, enter your Windows host IP / `.local` address (or tap **Paste QR URL** after copying `http://<LAN-IP>:9420/deck?pin=XXXXXX`), and enter the 6-digit PIN. Host IP and credentials persist across app launches; if your PC's LAN IP changes, tap **Switch Host** / **Change Host / Re-pair**.
3. The host validates the rate-limited PIN and issues a per-device token (`PAIR_RESULT`) stored locally on the client and hashed (`sha256`) in `paired-devices.json` on Windows.
4. Every `ACTION_REQUEST` is authenticated against the paired session token, deduplicated by `message_id`, and validated against the strict Rust allowlist before execution. Devices can be revoked at any time from **Pair & Devices**.

## OBS Studio WebSocket v5 Integration

1. In OBS Studio, enable **Tools → WebSocket Server Settings → Enable WebSocket server** (default port `4455`, optional password).
2. In PocketDeck Studio's top bar, click **OBS** to configure the `127.0.0.1` port, optional password, and automatic reconnection toggle.
3. Bind deck buttons to OBS actions (`obs_toggle_stream`, `obs_toggle_record`, `obs_set_scene`, `obs_toggle_mute`). Active streaming/recording indicators, active scenes, and mute states sync live to all connected decks.

## Native Windows Actions (`windows_host`)

- **`open_url`**: Opens validated `http://` or `https://` URLs via `ShellExecuteW`, with automatic website favicon fetching (`winhttp.dll`) in the Studio.
- **`launch_app`**: Launches allowlisted `.exe` paths directly without shell syntax, with automatic 48×48 icon extraction (`PrivateExtractIconsW` / `SHGetFileInfoW`).
- **`keyboard_shortcut`**: Dispatches validated chords (`CTRL`, `SHIFT`, `ALT`, `WIN` + key, or standalone `F1`–`F24` / navigation keys) via `SendInput` with `MapVirtualKeyW` hardware scan codes, plus a temporary `WH_KEYBOARD_LL` recording hook in the Studio that blocks OS shortcuts while recording.
- **`system_control`**: Volume Up, Volume Down, Speaker Mute, **Mic Mute / Unmute** (`mic_mute` via Windows Core Audio `IAudioEndpointVolume` COM on `eCapture`), Play/Pause, Next Track, Previous Track, and Stop Media.
- **`type_text`**: Types bounded Unicode text snippets (`<= 1000` chars) via `KEYEVENTF_UNICODE`.
- **`sequence` & `folder`**: Multi-step ordered action macros and nested key folders.
- **`host_ping`**: Diagnostic latency/connectivity check.

## Windows Release Packaging & Auto-Updater

`apps/desktop` uses **Tauri v2** (`tauri-plugin-updater` + `tauri-plugin-process`) to build Windows NSIS (`.exe`) and WiX (`.msi`) installers and check GitHub Releases `latest.json` from the Studio top-bar **Check Updates** button.

### 1. Generate Tauri Signing Keys

Generate a minisign keypair once using the Tauri CLI:

```bash
npm --workspace=apps/desktop run tauri -- signer generate -w ~/.tauri/pocketdeck.key
```

This writes your private key to `~/.tauri/pocketdeck.key` and prints the public key string.

### 2. Configure Repository Slug & Public Key

Update `plugins.updater` in [apps/desktop/src-tauri/tauri.conf.json](apps/desktop/src-tauri/tauri.conf.json):

- Replace `OWNER/REPO` in `endpoints` with your GitHub repository slug:
  `https://github.com/<OWNER>/<REPO>/releases/latest/download/latest.json`
- Replace `REPLACE_WITH_TAURI_SIGNING_PUBLIC_KEY` in `pubkey` with the generated public key string.

### 3. Build Windows Installers Locally

```bash
# Build client bundle + desktop frontend + NSIS (.exe) and MSI (.msi) installers
npm run tauri:build
```

To also produce `.sig` updater signature files locally, export `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if encrypted) and pass `--config` with `"bundle": { "createUpdaterArtifacts": true }`.

## Native Android Companion Build (`apps/client/src-tauri`)

Prerequisites: **Java 17**, **Android SDK** (`platforms;android-36`, `build-tools;36.0.0`, `platform-tools`), **Android NDK**, and Rust Android targets (`aarch64-linux-android`, `armv7-linux-androideabi`, `i686-linux-android`, `x86_64-linux-android`).

```bash
# 1. Initialize the generated Android project (gitignored under apps/client/src-tauri/gen/android)
npm --workspace=apps/client run tauri -- android init --ci

# 2. Patch AndroidManifest.xml (LAN ws:// cleartext traffic, WAKE_LOCK, orientation configChanges)
npm --workspace=apps/client run android:prepare

# 3. Build the Android APK (outputs under apps/client/src-tauri/gen/android/app/build/outputs/apk/)
npm --workspace=apps/client run tauri -- android build --apk
```

For signed release APKs, create `apps/client/src-tauri/gen/android/keystore.properties` (`storePassword`, `keyPassword`, `keyAlias`, `storeFile`) or configure the GitHub Actions secrets below.

## GitHub Actions Release Pipeline (`.github/workflows/release.yml`)

Pushing a version tag (`v*.*.*`, e.g., `git tag v0.1.0 && git push origin v0.1.0`) or triggering **Actions → Release → Run workflow** runs the 4-job release pipeline:

1. **`build-frontend`**: Type-checks `packages/protocol`, `apps/client`, and `apps/desktop`, and builds `apps/client/dist` and `apps/client/dist-tauri`.
2. **`build-windows`**: Runs `cargo check` and `cargo test`, builds the Windows NSIS `.exe` and `.msi` installers, and when `TAURI_SIGNING_PRIVATE_KEY` is configured, signs the installers and generates `latest.json`.
3. **`build-android`**: Installs Java 17 and Android SDK/NDK, initializes and prepares the Android project, and builds the Android `.apk`.
4. **`release`**: Publishes all Windows installers, updater signatures/`latest.json`, and the Android `.apk` to the GitHub Release.

### Recommended Repository Secrets

- **`TAURI_SIGNING_PRIVATE_KEY`** *(required for auto-updates)*: Contents of `~/.tauri/pocketdeck.key`.
- **`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`** *(optional)*: Passphrase for the Tauri signing key, if set.
- **`TAURI_SIGNING_PUBLIC_KEY`** *(optional)*: Overrides `plugins.updater.pubkey` at build time if not committed to `tauri.conf.json`.
- **`ANDROID_KEYSTORE_BASE64`**, **`ANDROID_KEYSTORE_PASSWORD`**, **`ANDROID_KEY_ALIAS`**, **`ANDROID_KEY_PASSWORD`** *(optional)*: Base64-encoded `.jks` keystore and credentials for signing the release `.apk`.

## Development & Verification

```bash
# Install workspace dependencies
npm install

# Build mobile client first (embedded via rust-embed) and desktop Studio
npm run build

# Run Tauri desktop app in dev mode
npm run tauri:dev

# Verify Rust compilation and run all backend unit/integration tests
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```
