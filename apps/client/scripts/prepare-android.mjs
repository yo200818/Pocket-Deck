import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidMainDir = path.resolve(
  __dirname,
  "../src-tauri/gen/android/app/src/main",
);
const manifestPath = path.join(androidMainDir, "AndroidManifest.xml");

if (!fs.existsSync(manifestPath)) {
  process.exit(0);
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
if (!manifest.includes("android:usesCleartextTraffic")) {
  manifest = manifest.replace(
    /<application\b([^>]*)>/i,
    '<application$1\n        android:usesCleartextTraffic="true">',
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
