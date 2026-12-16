import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidAppDir = path.resolve(
  __dirname,
  "../src-tauri/gen/android/app",
);
const androidMainDir = path.join(androidAppDir, "src/main");
const manifestPath = path.join(androidMainDir, "AndroidManifest.xml");
const appGradlePath = path.join(androidAppDir, "build.gradle.kts");
const networkSecurityDir = path.join(androidMainDir, "res/xml");
const networkSecurityPath = path.join(
  networkSecurityDir,
  "network_security_config.xml",
);

if (!fs.existsSync(manifestPath)) {
  process.exit(0);
}

const desiredNetworkSecurityConfig = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true" />
</network-security-config>
`;
fs.mkdirSync(networkSecurityDir, { recursive: true });
if (
  !fs.existsSync(networkSecurityPath) ||
  fs.readFileSync(networkSecurityPath, "utf8") !== desiredNetworkSecurityConfig
) {
  fs.writeFileSync(networkSecurityPath, desiredNetworkSecurityConfig, "utf8");
  console.log("[prepare-android] Wrote res/xml/network_security_config.xml for LAN cleartext traffic.");
}

let manifest = fs.readFileSync(manifestPath, "utf8");
let manifestChanged = false;

const requiredPermissions = [
  "android.permission.INTERNET",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.WAKE_LOCK",
];

for (const perm of requiredPermissions) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      /(<manifest[^>]*>)/i,
      `$1\n    <uses-permission android:name="${perm}" />`,
    );
    manifestChanged = true;
  }
}

// Allow LAN ws:// and http:// traffic to the local PocketDeck Windows host on Android 9+.
if (/android:usesCleartextTraffic\s*=\s*"[^"]*"/i.test(manifest)) {
  const updated = manifest.replace(
    /android:usesCleartextTraffic\s*=\s*"[^"]*"/gi,
    'android:usesCleartextTraffic="true"',
  );
  if (updated !== manifest) {
    manifest = updated;
    manifestChanged = true;
  }
} else {
  manifest = manifest.replace(
    /<application\b([^>]*)>/i,
    '<application$1\n        android:usesCleartextTraffic="true">',
  );
  manifestChanged = true;
}

if (/android:networkSecurityConfig\s*=\s*"[^"]*"/i.test(manifest)) {
  const updated = manifest.replace(
    /android:networkSecurityConfig\s*=\s*"[^"]*"/gi,
    'android:networkSecurityConfig="@xml/network_security_config"',
  );
  if (updated !== manifest) {
    manifest = updated;
    manifestChanged = true;
  }
} else {
  manifest = manifest.replace(
    /<application\b([^>]*)>/i,
    '<application$1\n        android:networkSecurityConfig="@xml/network_security_config">',
  );
  manifestChanged = true;
}

// Keep WebView alive across portrait/landscape orientation changes and resize with soft keyboard.
if (!manifest.includes("android:windowSoftInputMode")) {
  manifest = manifest.replace(
    /<activity\b([^>]*)>/i,
    '<activity$1\n            android:windowSoftInputMode="adjustResize">',
  );
  manifestChanged = true;
}

if (!manifest.includes("android:configChanges")) {
  manifest = manifest.replace(
    /<activity\b([^>]*)>/i,
    '<activity$1\n            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode">',
  );
  manifestChanged = true;
}

if (manifestChanged) {
  fs.writeFileSync(manifestPath, manifest, "utf8");
  console.log("[prepare-android] Patched AndroidManifest.xml for LAN ws:// & orientation handling.");
}

// Pin compileSdk to 36 (required by :tauri-android AAR metadata), targetSdk to 35,
// and ensure cleartext placeholder is enabled for release builds.
if (fs.existsSync(appGradlePath)) {
  const gradle = fs.readFileSync(appGradlePath, "utf8");
  const nextGradle = gradle
    .replace(/\bcompileSdk\s*=\s*\d+/g, "compileSdk = 36")
    .replace(/\bcompileSdkVersion\s+\d+/g, "compileSdkVersion 36")
    .replace(/\btargetSdk\s*=\s*\d+/g, "targetSdk = 35")
    .replace(/\btargetSdkVersion\s+\d+/g, "targetSdkVersion 35")
    .replace(
      /manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"false"/g,
      'manifestPlaceholders["usesCleartextTraffic"] = "true"',
    );
  if (nextGradle !== gradle) {
    fs.writeFileSync(appGradlePath, nextGradle, "utf8");
    console.log("[prepare-android] Pinned compileSdk=36 and targetSdk=35 in app/build.gradle.kts.");
  }
}

// Ensure edge-to-edge fallback on older Android versions if the generated MainActivity doesn't already call it.
const javaRoot = path.join(androidMainDir, "java");
function findMainActivity(dir) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findMainActivity(full);
      if (found) return found;
    } else if (entry.name === "MainActivity.kt") {
      return full;
    }
  }
  return null;
}

const mainActivityPath = findMainActivity(javaRoot);
if (mainActivityPath) {
  let kt = fs.readFileSync(mainActivityPath, "utf8");
  if (
    !kt.includes("enableEdgeToEdge") &&
    !kt.includes("setDecorFitsSystemWindows")
  ) {
    if (!kt.includes("import android.os.Bundle")) {
      kt = kt.replace(
        /(package [^\r\n]+[\r\n]+)/,
        "$1\nimport android.os.Bundle\nimport androidx.core.view.WindowCompat\n",
      );
    } else if (!kt.includes("WindowCompat")) {
      kt = kt.replace(
        "import android.os.Bundle",
        "import android.os.Bundle\nimport androidx.core.view.WindowCompat",
      );
    }

    if (!kt.includes("override fun onCreate")) {
      kt = kt.replace(
        /(class\s+MainActivity\s*:\s*TauriActivity\(\)\s*\{)/,
        `$1\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n    WindowCompat.setDecorFitsSystemWindows(window, false)\n  }\n`,
      );
      fs.writeFileSync(mainActivityPath, kt, "utf8");
      console.log("[prepare-android] Enabled WindowCompat edge-to-edge in MainActivity.kt.");
    }
  }
}
