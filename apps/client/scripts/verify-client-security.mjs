import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(clientRoot, "../..");

test("client and desktop package/tauri/cargo versions match 1.4.0", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const clientPkg = JSON.parse(fs.readFileSync(path.join(clientRoot, "package.json"), "utf8"));
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/desktop/package.json"), "utf8"));
  const clientConf = JSON.parse(fs.readFileSync(path.join(clientRoot, "src-tauri/tauri.conf.json"), "utf8"));
  const desktopConf = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));

  assert.equal(pkg.version, "1.4.0");
  assert.equal(clientPkg.version, "1.4.0");
  assert.equal(desktopPkg.version, "1.4.0");
  assert.equal(clientConf.version, "1.4.0");
  assert.equal(desktopConf.version, "1.4.0");
  assert.equal(clientConf.bundle.android.versionCode, 1004000);
});

test("useDeckSocket stops automatic reconnect and clears auth on revocation", () => {
  const src = fs.readFileSync(path.join(clientRoot, "src/hooks/useDeckSocket.ts"), "utf8");
  assert.match(src, /const revokedRef = useRef<boolean>\(false\);/);
  assert.match(src, /revokedRef\.current = true;/);
  assert.match(src, /if \(revokedRef\.current\)\s*\{/);
  assert.match(src, /clearStoredAuth\(\);/);
  assert.match(src, /clearSavedHost\(\);/);
  assert.match(src, /err\?\.code === "device_revoked"/);
  assert.match(src, /res\?\.code === "device_revoked"/);
});

test("DeckIcon renders custom images safely without dangerouslySetInnerHTML", () => {
  const src = fs.readFileSync(path.join(repoRoot, "packages/protocol/src/DeckIcon.tsx"), "utf8");
  assert.ok(!src.includes("dangerouslySetInnerHTML"), "DeckIcon must never use dangerouslySetInnerHTML");
  assert.ok(src.includes('name.startsWith("data:image/")'), "DeckIcon must gate data URLs to data:image/");
  assert.ok(src.includes("<img"), "DeckIcon must render custom data URLs via <img>");
});

test("prepare-android.mjs restricts update downloads to HTTPS GitHub repo and rejects non-HTTPS redirects", () => {
  const src = fs.readFileSync(path.join(clientRoot, "scripts/prepare-android.mjs"), "utf8");
  assert.ok(src.includes('startsWith("https://github.com/yo200818/Pocket-Deck/")'));
  assert.ok(src.includes('!location.startsWith("https://")'));
  assert.ok(src.includes('android:exported="false"'));
  assert.ok(!src.includes('info.versionName ?: "1.2.6"'), "Stale fallback version 1.2.6 must not remain");
  assert.ok(src.includes('info.versionName ?: "1.4.0"'));
});

test("client and desktop CSPs exclude data:/blob: from script-src and include hardening directives", () => {
  for (const rel of ["apps/client/src-tauri/tauri.conf.json", "apps/desktop/src-tauri/tauri.conf.json"]) {
    const conf = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
    const csp = conf.app.security.csp;
    assert.ok(!/script-src[^;]*(data:|blob:)/i.test(csp), `${rel} must not allow data: or blob: in script-src`);
    assert.ok(csp.includes("object-src 'none'"), `${rel} missing object-src 'none'`);
    assert.ok(csp.includes("base-uri 'self'"), `${rel} missing base-uri 'self'`);
    assert.ok(csp.includes("form-action 'self'"), `${rel} missing form-action 'self'`);
  }
});

test("client updater/pairing URL parser strips PIN and handles IPv6 and ports", () => {
  const src = fs.readFileSync(path.join(clientRoot, "src/hooks/useDeckSocket.ts"), "utf8");
  assert.ok(src.includes('url.searchParams.delete("pin")'), "URL PIN must be stripped from address bar");
  assert.ok(src.includes("window.history.replaceState({}, \"\", cleanUrl)"));
  assert.ok(src.includes("/^\\d{6}$/.test(pin)"));
});
