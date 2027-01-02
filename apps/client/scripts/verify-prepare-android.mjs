import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prepareScript = path.join(__dirname, "prepare-android.mjs");

function checkBalanced(source, label) {
  let braces = 0;
  let parens = 0;
  let inString = false;
  let inLineComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      assert.ok(
        ch !== "\n" && ch !== "\r",
        `${label}: raw newline inside single-line Kotlin string literal at index ${i}`,
      );
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") braces += 1;
    else if (ch === "}") braces -= 1;
    else if (ch === "(") parens += 1;
    else if (ch === ")") parens -= 1;
    assert.ok(braces >= 0, `${label}: unexpected '}' at index ${i}`);
    assert.ok(parens >= 0, `${label}: unexpected ')' at index ${i}`);
  }
  assert.equal(inString, false, `${label}: unclosed string literal`);
  assert.equal(braces, 0, `${label}: unbalanced braces (${braces})`);
  assert.equal(parens, 0, `${label}: unbalanced parens (${parens})`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pocketdeck-android-verify-"));
try {
  const pkgDir = path.join(tempRoot, "src/main/java/com/pocketdeck/mobile");
  fs.mkdirSync(pkgDir, { recursive: true });

  const manifestPath = path.join(tempRoot, "src/main/AndroidManifest.xml");
  const gradlePath = path.join(tempRoot, "build.gradle.kts");
  const mainActivityPath = path.join(pkgDir, "MainActivity.kt");
  const bridgePath = path.join(pkgDir, "PocketDeckAndroidBridge.kt");

  fs.writeFileSync(
    manifestPath,
    `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="PocketDeck">
        <activity android:name=".MainActivity" android:exported="true" />
    </application>
</manifest>
`,
    "utf8",
  );
  fs.writeFileSync(
    gradlePath,
    `android {
    compileSdk = 34
    defaultConfig {
        targetSdk = 34
        manifestPlaceholders["usesCleartextTraffic"] = "false"
    }
}
`,
    "utf8",
  );
  fs.writeFileSync(
    mainActivityPath,
    `package com.pocketdeck.mobile

class MainActivity : TauriActivity() {
}
`,
    "utf8",
  );

  const env = { ...process.env, POCKETDECK_ANDROID_APP_DIR: tempRoot };
  // Run twice to verify idempotency.
  execFileSync(process.execPath, [prepareScript], { env, stdio: "inherit" });
  const firstMain = fs.readFileSync(mainActivityPath, "utf8");
  const firstBridge = fs.readFileSync(bridgePath, "utf8");
  const firstManifest = fs.readFileSync(manifestPath, "utf8");
  const firstGradle = fs.readFileSync(gradlePath, "utf8");

  execFileSync(process.execPath, [prepareScript], { env, stdio: "inherit" });
  assert.equal(fs.readFileSync(mainActivityPath, "utf8"), firstMain, "MainActivity.kt must be idempotent");
  assert.equal(fs.readFileSync(bridgePath, "utf8"), firstBridge, "PocketDeckAndroidBridge.kt must be idempotent");
  assert.equal(fs.readFileSync(manifestPath, "utf8"), firstManifest, "AndroidManifest.xml must be idempotent");
  assert.equal(fs.readFileSync(gradlePath, "utf8"), firstGradle, "build.gradle.kts must be idempotent");

  // Validate AndroidManifest.xml
  for (const perm of [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.ACCESS_WIFI_STATE",
    "android.permission.CHANGE_WIFI_MULTICAST_STATE",
    "android.permission.WAKE_LOCK",
    "android.permission.VIBRATE",
    "android.permission.REQUEST_INSTALL_PACKAGES",
  ]) {
    assert.ok(firstManifest.includes(perm), `Missing permission ${perm}`);
  }
  assert.ok(firstManifest.includes('android:usesCleartextTraffic="false"'));
  assert.ok(firstManifest.includes('android:authorities="${applicationId}.fileprovider"'));
  assert.ok(!firstManifest.includes("\\${applicationId}"), "Escaped backslash leaked into AndroidManifest.xml");

  const netSecPath = path.join(tempRoot, "src/main/res/xml/network_security_config.xml");
  const netSecXml = fs.readFileSync(netSecPath, "utf8");
  assert.ok(netSecXml.includes('cleartextTrafficPermitted="false"'), "network_security_config.xml must disable cleartext");

  // Validate build.gradle.kts
  assert.ok(firstGradle.includes("compileSdk = 36"));
  assert.ok(firstGradle.includes("targetSdk = 35"));
  assert.ok(firstGradle.includes('manifestPlaceholders["usesCleartextTraffic"] = "false"'));

  // Validate PocketDeckSecureStore.kt and PocketDeckWssClient.kt
  const secureStorePath = path.join(pkgDir, "PocketDeckSecureStore.kt");
  const wssClientPath = path.join(pkgDir, "PocketDeckWssClient.kt");
  const secureStoreKt = fs.readFileSync(secureStorePath, "utf8");
  const wssClientKt = fs.readFileSync(wssClientPath, "utf8");
  assert.ok(secureStoreKt.includes("AndroidKeyStore"), "Missing AndroidKeyStore usage");
  assert.ok(secureStoreKt.includes("AES/GCM/NoPadding"), "Missing AES-256-GCM encryption");
  checkBalanced(secureStoreKt, "PocketDeckSecureStore.kt");

  assert.ok(wssClientKt.includes("TLSv1.3"), "Native WSS client must enforce TLS 1.3");
  assert.ok(wssClientKt.includes("SPKI pin rejected"), "Native WSS client must enforce SPKI pinning");
  assert.ok(wssClientKt.includes('payload.remove("device_token")'), "Native WSS client must strip device_token before JS");
  assert.ok(wssClientKt.includes("GET /ws HTTP/1.1\\r\\n"), "Native WSS client must emit escaped \\r\\n in HTTP upgrade request");
  assert.ok(wssClientKt.includes("Sec-WebSocket-Version: 13\\r\\n\\r\\n"), "Native WSS client must terminate HTTP upgrade request with \\r\\n\\r\\n");
  checkBalanced(wssClientKt, "PocketDeckWssClient.kt");

  // Validate PocketDeckAndroidBridge.kt imports, escapes, and syntax balance.
  for (const imp of [
    "import android.app.Activity",
    "import android.content.Context",
    "import android.content.Intent",
    "import android.content.pm.PackageManager",
    "import android.net.Uri",
    "import android.net.wifi.WifiManager",
    "import android.os.Build",
    "import android.os.VibrationEffect",
    "import android.os.Vibrator",
    "import android.os.VibratorManager",
    "import android.provider.Settings",
    "import android.view.HapticFeedbackConstants",
    "import android.view.WindowManager",
    "import android.webkit.JavascriptInterface",
    "import android.webkit.WebView",
    "import androidx.core.content.FileProvider",
    "import androidx.core.view.WindowCompat",
    "import androidx.core.view.WindowInsetsCompat",
    "import androidx.core.view.WindowInsetsControllerCompat",
    "import org.json.JSONArray",
    "import org.json.JSONObject",
    "import java.io.BufferedReader",
    "import java.io.File",
    "import java.io.FileOutputStream",
    "import java.io.InputStreamReader",
    "import java.net.DatagramPacket",
    "import java.net.DatagramSocket",
    "import java.net.HttpURLConnection",
    "import java.net.Inet4Address",
    "import java.net.InetAddress",
    "import java.net.NetworkInterface",
    "import java.net.URL",
    "import java.util.concurrent.atomic.AtomicBoolean",
    "import kotlin.concurrent.thread",
  ]) {
    assert.ok(firstBridge.includes(imp), `PocketDeckAndroidBridge.kt missing ${imp}`);
  }
  assert.ok(firstBridge.includes("fun discoverDesktops()"), "Missing discoverDesktops()");
  assert.ok(firstBridge.includes("MulticastLock"), "Missing WifiManager.MulticastLock");
  assert.ok(firstBridge.includes("POCKETDECK_DISCOVER"), "Missing POCKETDECK_DISCOVER probe");
  assert.ok(firstBridge.includes("255.255.255.255"), "Missing 255.255.255.255 broadcast target");
  assert.ok(firstBridge.includes("9421"), "Missing discovery port 9421");
  assert.ok(firstBridge.startsWith("package com.pocketdeck.mobile\n"));
  assert.ok(!firstBridge.includes("\\$"), "Broken template escape '\\$' found in PocketDeckAndroidBridge.kt");
  assert.ok(!firstBridge.includes("undefined"), "'undefined' leaked into PocketDeckAndroidBridge.kt");
  assert.ok(!firstBridge.includes("[object Object]"), "'[object Object]' leaked into PocketDeckAndroidBridge.kt");
  checkBalanced(firstBridge, "PocketDeckAndroidBridge.kt");

  // Validate MainActivity.kt imports, bridge registration, and syntax balance.
  for (const token of [
    "package com.pocketdeck.mobile",
    "import android.os.Bundle",
    "import androidx.core.view.WindowCompat",
    "import android.webkit.WebView",
    "override fun onCreate(savedInstanceState: Bundle?)",
    "override fun onWebViewCreate(webView: WebView)",
    'webView.addJavascriptInterface(PocketDeckAndroidBridge(this, webView), "PocketDeckAndroid")',
  ]) {
    assert.ok(firstMain.includes(token), `MainActivity.kt missing '${token}'`);
  }
  checkBalanced(firstMain, "MainActivity.kt");

  // Verify scenario where MainActivity.kt already had onCreate without WindowCompat/Bundle imports.
  const mainWithOnCreate = path.join(pkgDir, "MainActivity.kt");
  fs.writeFileSync(
    mainWithOnCreate,
    `package com.pocketdeck.mobile

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
  }
}
`,
    "utf8",
  );
  execFileSync(process.execPath, [prepareScript], { env, stdio: "inherit" });
  const patchedExisting = fs.readFileSync(mainWithOnCreate, "utf8");
  assert.ok(patchedExisting.includes("import android.os.Bundle"), "Must add Bundle import when missing");
  assert.ok(patchedExisting.includes("import androidx.core.view.WindowCompat"), "Must add WindowCompat import when missing");
  assert.ok(patchedExisting.includes("import android.webkit.WebView"), "Must add WebView import when missing");
  checkBalanced(patchedExisting, "MainActivity.kt (existing onCreate)");

  console.log("[verify-prepare-android] OK — manifest, gradle, PocketDeckAndroidBridge.kt, and MainActivity.kt verified.");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
