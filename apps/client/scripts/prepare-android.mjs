import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidAppDir = process.env.POCKETDECK_ANDROID_APP_DIR
  ? path.resolve(process.env.POCKETDECK_ANDROID_APP_DIR)
  : path.resolve(__dirname, "../src-tauri/gen/android/app");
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
  "android.permission.ACCESS_WIFI_STATE",
  "android.permission.CHANGE_WIFI_MULTICAST_STATE",
  "android.permission.WAKE_LOCK",
  "android.permission.VIBRATE",
  "android.permission.REQUEST_INSTALL_PACKAGES",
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

const xmlResDir = path.join(androidMainDir, "res", "xml");
fs.mkdirSync(xmlResDir, { recursive: true });
const filePathsXmlPath = path.join(xmlResDir, "file_paths.xml");
const desiredFilePathsXml = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <cache-path name="apk_updates" path="updates/" />
</paths>
`;
if (
  !fs.existsSync(filePathsXmlPath) ||
  fs.readFileSync(filePathsXmlPath, "utf8") !== desiredFilePathsXml
) {
  fs.writeFileSync(filePathsXmlPath, desiredFilePathsXml, "utf8");
  console.log("[prepare-android] Wrote res/xml/file_paths.xml for FileProvider APK updates.");
}

if (!manifest.includes("androidx.core.content.FileProvider")) {
  const providerBlock = `        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>`;
  manifest = manifest.replace(
    /<\/application>/i,
    `${providerBlock}\n    </application>`,
  );
  manifestChanged = true;
}

if (manifestChanged) {
  fs.writeFileSync(manifestPath, manifest, "utf8");
  console.log("[prepare-android] Patched AndroidManifest.xml for LAN ws://, FileProvider & orientation handling.");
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

  const proguardPath = path.join(path.dirname(appGradlePath), "proguard-pocketdeck.pro");
  const desiredProguard = `-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class **.PocketDeckAndroidBridge { *; }
`;
  if (
    !fs.existsSync(proguardPath) ||
    fs.readFileSync(proguardPath, "utf8") !== desiredProguard
  ) {
    fs.writeFileSync(proguardPath, desiredProguard, "utf8");
    console.log("[prepare-android] Wrote proguard-pocketdeck.pro to preserve WebView JS bridge.");
  }
}

// Ensure edge-to-edge fallback and register PocketDeckAndroidBridge in MainActivity.kt.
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
  let ktChanged = false;

  const pkgMatch = kt.match(/^\s*package\s+([^\r\n]+)/m);
  if (pkgMatch) {
    const pkgName = pkgMatch[1].trim();
    const bridgePath = path.join(path.dirname(mainActivityPath), "PocketDeckAndroidBridge.kt");
    const bridgeSource = `package ${pkgName}

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

class PocketDeckAndroidBridge(
  private val activity: Activity,
  private val webView: WebView,
) {
  private val downloading = AtomicBoolean(false)
  private val discovering = AtomicBoolean(false)

  private fun emitUpdateEvent(
    status: String,
    progress: Int? = null,
    version: String? = null,
    message: String? = null,
  ) {
    val payload = JSONObject().apply {
      put("status", status)
      if (progress != null) put("progress", progress)
      if (version != null) put("version", version)
      if (message != null) put("message", message)
    }
    val script = "window.__pocketdeckUpdateEvent && window.__pocketdeckUpdateEvent($payload);"
    webView.post {
      webView.evaluateJavascript(script, null)
    }
  }

  private fun updatesApkFile(): File {
    val updatesDir = File(activity.cacheDir, "updates")
    if (!updatesDir.exists()) {
      updatesDir.mkdirs()
    }
    return File(updatesDir, "PocketDeck-update.apk")
  }

  private fun launchApkInstaller(apkFile: File): Boolean {
    return try {
      val authority = "\${activity.packageName}.fileprovider"
      val contentUri = FileProvider.getUriForFile(activity, authority, apkFile)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(intent)
      emitUpdateEvent("installing", 100, null, "Android installer launched.")
      true
    } catch (err: Exception) {
      emitUpdateEvent("error", null, null, "Failed to open installer: \${err.message ?: err}")
      false
    }
  }

  @JavascriptInterface
  fun triggerHaptic(durationMs: Int = 10) {
    val clamped = durationMs.coerceIn(5, 60).toLong()
    webView.post {
      webView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
    }
    try {
      val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val mgr = activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        mgr?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      }
      if (vibrator?.hasVibrator() == true) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          vibrator.vibrate(VibrationEffect.createOneShot(clamped, VibrationEffect.DEFAULT_AMPLITUDE))
        } else {
          @Suppress("DEPRECATION")
          vibrator.vibrate(clamped)
        }
      }
    } catch (_: Exception) {
      // Haptic View feedback already dispatched above.
    }
  }

  @JavascriptInterface
  fun getAppVersion(): String {
    return try {
      val pm = activity.packageManager
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(activity.packageName, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(activity.packageName, 0)
      }
      info.versionName ?: "1.2.6"
    } catch (_: Exception) {
      "1.2.6"
    }
  }

  @JavascriptInterface
  fun discoverDesktops() {
    if (!discovering.compareAndSet(false, true)) {
      return
    }

    thread(name = "PocketDeckDiscovery") {
      val discovered = LinkedHashMap<String, JSONObject>()
      var multicastLock: WifiManager.MulticastLock? = null
      var socket: DatagramSocket? = null
      try {
        val wifiMgr = activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        if (wifiMgr != null) {
          try {
            multicastLock = wifiMgr.createMulticastLock("PocketDeckDiscovery").apply {
              setReferenceCounted(false)
              acquire()
            }
          } catch (_: Exception) {
            multicastLock = null
          }
        }

        val targets = LinkedHashSet<InetAddress>()
        try {
          val interfaces = NetworkInterface.getNetworkInterfaces()
          while (interfaces != null && interfaces.hasMoreElements()) {
            val iface = interfaces.nextElement()
            if (!iface.isUp || iface.isLoopback) continue
            for (addr in iface.interfaceAddresses) {
              val bcast = addr.broadcast
              if (bcast is Inet4Address) {
                targets.add(bcast)
              }
            }
          }
        } catch (_: Exception) {
          // Always fall back to limited broadcast 255.255.255.255 below.
        }
        try {
          targets.add(InetAddress.getByName("255.255.255.255"))
        } catch (_: Exception) {
          // Ignore malformed broadcast fallback.
        }

        val discoveryPort = 9421
        val probeBytes = "POCKETDECK_DISCOVER".toByteArray(Charsets.UTF_8)
        socket = DatagramSocket().apply {
          broadcast = true
          soTimeout = 250
        }

        fun sendProbe() {
          for (target in targets) {
            try {
              val pkt = DatagramPacket(probeBytes, probeBytes.size, target, discoveryPort)
              socket?.send(pkt)
            } catch (_: Exception) {
              // Ignore per-interface send errors (e.g. cellular/VPN interfaces).
            }
          }
        }

        sendProbe()
        val startedAt = System.currentTimeMillis()
        val deadline = startedAt + 1500L
        var sentSecondProbe = false
        val recvBuf = ByteArray(2048)

        while (System.currentTimeMillis() < deadline) {
          if (!sentSecondProbe && System.currentTimeMillis() - startedAt >= 350L) {
            sentSecondProbe = true
            sendProbe()
          }
          try {
            val recvPkt = DatagramPacket(recvBuf, recvBuf.size)
            socket.receive(recvPkt)
            val sourceIp = recvPkt.address?.hostAddress?.trim()
            if (sourceIp.isNullOrEmpty()) continue
            val text = String(recvPkt.data, recvPkt.offset, recvPkt.length, Charsets.UTF_8).trim()
            val json = JSONObject(text)
            if (json.optString("service") != "pocketdeck") continue
            val pcId = json.optString("pcId").trim()
            if (pcId.isEmpty()) continue
            val pcName = json.optString("pcName").trim().ifEmpty { "PocketDeck PC" }
            val port = json.optInt("port", 9420).let { if (it in 1..65535) it else 9420 }
            val version = json.optString("version").trim()
            discovered[pcId] = JSONObject().apply {
              put("pcId", pcId)
              put("pcName", pcName)
              put("ip", sourceIp)
              put("port", port)
              put("version", version)
            }
          } catch (_: Exception) {
            // Timeout tick or malformed UDP packet; continue listening until deadline.
          }
        }
      } catch (_: Exception) {
        // Return any desktops discovered so far.
      } finally {
        try {
          socket?.close()
        } catch (_: Exception) {
          // Ignore close errors.
        }
        try {
          if (multicastLock?.isHeld == true) {
            multicastLock.release()
          }
        } catch (_: Exception) {
          // Ignore lock release errors.
        }
        discovering.set(false)
        val results = JSONArray()
        for (entry in discovered.values) {
          results.put(entry)
        }
        val script = "window.__pocketdeckDiscoveryResult && window.__pocketdeckDiscoveryResult($results);"
        webView.post {
          webView.evaluateJavascript(script, null)
        }
      }
    }
  }

  @JavascriptInterface
  fun setFullscreen(enabled: Boolean): Boolean {
    activity.runOnUiThread {
      val window = activity.window
      WindowCompat.setDecorFitsSystemWindows(window, !enabled)
      val controller = WindowCompat.getInsetsController(window, webView)
      controller.systemBarsBehavior =
        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      if (enabled) {
        controller.hide(WindowInsetsCompat.Type.systemBars())
      } else {
        controller.show(WindowInsetsCompat.Type.systemBars())
      }
    }
    return enabled
  }

  @JavascriptInterface
  fun setKeepScreenOn(enabled: Boolean): Boolean {
    activity.runOnUiThread {
      if (enabled) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
    return enabled
  }

  @JavascriptInterface
  fun canInstallPackages(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      activity.packageManager.canRequestPackageInstalls()
    } else {
      true
    }
  }

  @JavascriptInterface
  fun openInstallPermissionSettings() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val intent = Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:\${activity.packageName}"),
      ).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      activity.startActivity(intent)
    }
  }

  @JavascriptInterface
  fun fetchUpdateManifest(urlString: String) {
    if (!urlString.startsWith("https://github.com/yo200818/Pocket-Deck/")) {
      val payload = JSONObject().apply {
        put("ok", false)
        put("status", 0)
        put("error", "Blocked untrusted update manifest URL.")
      }
      webView.post {
        webView.evaluateJavascript("window.__pocketdeckUpdateManifestResult && window.__pocketdeckUpdateManifestResult($payload);", null)
      }
      return
    }

    thread(name = "PocketDeckUpdateCheck") {
      fun respond(ok: Boolean, status: Int, body: String? = null, error: String? = null) {
        val payload = JSONObject().apply {
          put("ok", ok)
          put("status", status)
          if (body != null) put("body", body)
          if (error != null) put("error", error)
        }
        val script = "window.__pocketdeckUpdateManifestResult && window.__pocketdeckUpdateManifestResult($payload);"
        webView.post {
          webView.evaluateJavascript(script, null)
        }
      }

      try {
        var currentUrl = urlString
        var conn: HttpURLConnection? = null
        for (hop in 0..5) {
          val candidate = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = true
            useCaches = false
            connectTimeout = 15_000
            readTimeout = 20_000
            setRequestProperty("User-Agent", "PocketDeck-Android-Updater")
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Cache-Control", "no-cache")
          }
          val code = candidate.responseCode
          if (code in 300..399) {
            val location = candidate.getHeaderField("Location")
            candidate.disconnect()
            if (location.isNullOrBlank() || !location.startsWith("https://")) {
              respond(false, code, null, "Invalid HTTPS redirect (HTTP \$code) from update server.")
              return@thread
            }
            currentUrl = location
          } else {
            conn = candidate
            break
          }
        }

        val activeConn = conn
        if (activeConn == null) {
          respond(false, 0, null, "Too many redirects while checking for updates.")
          return@thread
        }

        try {
          val statusCode = activeConn.responseCode
          if (statusCode !in 200..299) {
            val errDetail = try {
              activeConn.errorStream?.let { stream ->
                BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
              }?.trim()?.take(240)
            } catch (_: Exception) {
              null
            }
            val msg = if (statusCode == 404) {
              "HTTP 404 — No published Android update manifest found yet."
            } else if (!errDetail.isNullOrBlank()) {
              "HTTP \$statusCode — \$errDetail"
            } else {
              val reason = activeConn.responseMessage?.takeIf { it.isNotBlank() } ?: "Request failed"
              "HTTP \$statusCode — \$reason"
            }
            respond(false, statusCode, null, msg)
            return@thread
          }

          val body = BufferedReader(InputStreamReader(activeConn.inputStream, Charsets.UTF_8)).use {
            it.readText()
          }
          respond(true, statusCode, body, null)
        } finally {
          activeConn.disconnect()
        }
      } catch (err: Exception) {
        val detail = err.message?.takeIf { it.isNotBlank() } ?: err.javaClass.simpleName
        respond(false, 0, null, "\${err.javaClass.simpleName}: \$detail")
      }
    }
  }

  @JavascriptInterface
  fun installDownloadedUpdate(): Boolean {
    val apkFile = updatesApkFile()
    if (!apkFile.exists()) {
      emitUpdateEvent("error", null, null, "Downloaded update APK not found.")
      return false
    }
    if (!canInstallPackages()) {
      emitUpdateEvent("permission_required", 100, null, "Allow installing unknown apps to update PocketDeck.")
      openInstallPermissionSettings()
      return false
    }
    return launchApkInstaller(apkFile)
  }

  @JavascriptInterface
  fun downloadAndInstallUpdate(urlString: String, version: String) {
    if (!urlString.startsWith("https://github.com/yo200818/Pocket-Deck/")) {
      emitUpdateEvent("error", null, version, "Blocked untrusted update URL.")
      return
    }
    if (!downloading.compareAndSet(false, true)) {
      return
    }

    thread(name = "PocketDeckUpdater") {
      val destFile = updatesApkFile()
      val partFile = File(destFile.parentFile, "PocketDeck-update.apk.part")
      try {
        emitUpdateEvent("downloading", 0, version, "Downloading PocketDeck v\$version...")

        var currentUrl = urlString
        var conn: HttpURLConnection? = null
        for (hop in 0..5) {
          val candidate = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15_000
            readTimeout = 30_000
            setRequestProperty("User-Agent", "PocketDeck-Android-Updater")
          }
          val code = candidate.responseCode
          if (code in 300..399) {
            val location = candidate.getHeaderField("Location")
            candidate.disconnect()
            if (location.isNullOrBlank() || !location.startsWith("https://")) {
              throw IllegalStateException("Invalid HTTPS redirect during update download")
            }
            currentUrl = location
          } else {
            conn = candidate
            break
          }
        }

        val activeConn = conn ?: throw IllegalStateException("Too many redirects downloading APK")
        try {
          val statusCode = activeConn.responseCode
          if (statusCode !in 200..299) {
            throw IllegalStateException("HTTP \$statusCode while downloading APK")
          }

          val totalBytes = activeConn.contentLengthLong
          var downloadedBytes = 0L
          var lastReportedPct = -1
          var lastReportedAt = 0L

          activeConn.inputStream.use { input ->
            FileOutputStream(partFile).use { output ->
              val buffer = ByteArray(16 * 1024)
              while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                output.write(buffer, 0, read)
                downloadedBytes += read
                val now = System.currentTimeMillis()
                val pct = if (totalBytes > 0) {
                  ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 99)
                } else {
                  0
                }
                if (pct != lastReportedPct && (pct - lastReportedPct >= 2 || now - lastReportedAt >= 180)) {
                  lastReportedPct = pct
                  lastReportedAt = now
                  emitUpdateEvent("downloading", pct, version, "Downloading PocketDeck v\$version...")
                }
              }
              output.fd.sync()
            }
          }

          if (destFile.exists()) {
            destFile.delete()
          }
          if (!partFile.renameTo(destFile)) {
            throw IllegalStateException("Failed to finalize downloaded APK")
          }
        } finally {
          activeConn.disconnect()
        }

        if (!canInstallPackages()) {
          emitUpdateEvent(
            "permission_required",
            100,
            version,
            "Allow installing unknown apps to finish updating to v\$version.",
          )
          openInstallPermissionSettings()
        } else {
          emitUpdateEvent("ready", 100, version, "Update v\$version ready to install.")
          launchApkInstaller(destFile)
        }
      } catch (err: Exception) {
        partFile.delete()
        emitUpdateEvent("error", null, version, "Update download failed: \${err.message ?: err}")
      } finally {
        downloading.set(false)
      }
    }
  }
}
`;
    if (!fs.existsSync(bridgePath) || fs.readFileSync(bridgePath, "utf8") !== bridgeSource) {
      fs.writeFileSync(bridgePath, bridgeSource, "utf8");
      console.log("[prepare-android] Wrote PocketDeckAndroidBridge.kt.");
    }
  }

  if (
    !kt.includes("enableEdgeToEdge") &&
    !kt.includes("setDecorFitsSystemWindows")
  ) {
    if (!kt.includes("import android.os.Bundle")) {
      kt = kt.replace(
        /(package [^\r\n]+[\r\n]+)/,
        "$1\nimport android.os.Bundle\nimport androidx.core.view.WindowCompat\n",
      );
      ktChanged = true;
    } else if (!kt.includes("WindowCompat")) {
      kt = kt.replace(
        "import android.os.Bundle",
        "import android.os.Bundle\nimport androidx.core.view.WindowCompat",
      );
      ktChanged = true;
    }

    if (!kt.includes("override fun onCreate")) {
      kt = kt.replace(
        /(class\s+MainActivity\s*:\s*TauriActivity\(\)\s*\{)/,
        `$1\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n    WindowCompat.setDecorFitsSystemWindows(window, false)\n  }\n`,
      );
      ktChanged = true;
    }
  }

  if (!kt.includes("PocketDeckAndroidBridge")) {
    if (!kt.includes("import android.webkit.WebView")) {
      kt = kt.replace(
        /(package [^\r\n]+[\r\n]+)/,
        "$1import android.webkit.WebView\n",
      );
    }
    kt = kt.replace(
      /(class\s+MainActivity\s*:\s*TauriActivity\(\)\s*\{)/,
      `$1\n  override fun onWebViewCreate(webView: WebView) {\n    super.onWebViewCreate(webView)\n    webView.addJavascriptInterface(PocketDeckAndroidBridge(this, webView), "PocketDeckAndroid")\n  }\n`,
    );
    ktChanged = true;
  }

  if (ktChanged) {
    fs.writeFileSync(mainActivityPath, kt, "utf8");
    console.log("[prepare-android] Patched MainActivity.kt.");
  }
}
