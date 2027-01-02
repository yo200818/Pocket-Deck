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

// v1.4.0: Disable cleartext HTTP/WS globally. All LAN communication uses TLS 1.3 (WSS/HTTPS)
// with SPKI public-key pinning inside the native Android layer.
const desiredNetworkSecurityConfig = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
</network-security-config>
`;
fs.mkdirSync(networkSecurityDir, { recursive: true });
if (
  !fs.existsSync(networkSecurityPath) ||
  fs.readFileSync(networkSecurityPath, "utf8") !== desiredNetworkSecurityConfig
) {
  fs.writeFileSync(networkSecurityPath, desiredNetworkSecurityConfig, "utf8");
  console.log("[prepare-android] Wrote res/xml/network_security_config.xml (cleartext disabled).");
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

// Strictly disable blanket cleartext traffic on Android 9+.
if (/android:usesCleartextTraffic\s*=\s*"[^"]*"/i.test(manifest)) {
  const updated = manifest.replace(
    /android:usesCleartextTraffic\s*=\s*"[^"]*"/gi,
    'android:usesCleartextTraffic="false"',
  );
  if (updated !== manifest) {
    manifest = updated;
    manifestChanged = true;
  }
} else {
  manifest = manifest.replace(
    /<application\b([^>]*)>/i,
    '<application$1\n        android:usesCleartextTraffic="false">',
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
  console.log("[prepare-android] Patched AndroidManifest.xml (TLS 1.3 only, FileProvider & orientation handling).");
}

// Pin compileSdk=36, targetSdk=35, and keep usesCleartextTraffic disabled.
if (fs.existsSync(appGradlePath)) {
  const gradle = fs.readFileSync(appGradlePath, "utf8");
  const nextGradle = gradle
    .replace(/\bcompileSdk\s*=\s*\d+/g, "compileSdk = 36")
    .replace(/\bcompileSdkVersion\s+\d+/g, "compileSdkVersion 36")
    .replace(/\btargetSdk\s*=\s*\d+/g, "targetSdk = 35")
    .replace(/\btargetSdkVersion\s+\d+/g, "targetSdkVersion 35")
    .replace(
      /manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"true"/g,
      'manifestPlaceholders["usesCleartextTraffic"] = "false"',
    );
  if (nextGradle !== gradle) {
    fs.writeFileSync(appGradlePath, nextGradle, "utf8");
    console.log("[prepare-android] Pinned compileSdk=36, targetSdk=35, usesCleartextTraffic=false in app/build.gradle.kts.");
  }

  const proguardPath = path.join(path.dirname(appGradlePath), "proguard-pocketdeck.pro");
  const desiredProguard = `-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class **.PocketDeckAndroidBridge { *; }
-keep class **.PocketDeckSecureStore { *; }
-keep class **.PocketDeckWssClient { *; }
`;
  if (
    !fs.existsSync(proguardPath) ||
    fs.readFileSync(proguardPath, "utf8") !== desiredProguard
  ) {
    fs.writeFileSync(proguardPath, desiredProguard, "utf8");
    console.log("[prepare-android] Wrote proguard-pocketdeck.pro to preserve native security bridge.");
  }
}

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
    const pkgDir = path.dirname(mainActivityPath);

    // 1. Android Keystore-backed AES-256-GCM encrypted storage.
    const secureStorePath = path.join(pkgDir, "PocketDeckSecureStore.kt");
    const secureStoreSource = `package ${pkgName}

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class PocketDeckSecureStore(context: Context) {
  private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  private fun getOrCreateKey(): SecretKey {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = ks.getKey(KEY_ALIAS, null)
    if (existing is SecretKey) return existing

    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    gen.init(spec)
    return gen.generateKey()
  }

  private fun encrypt(plaintext: String): String {
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
    val iv = cipher.iv
    val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
    return Base64.encodeToString(iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP)
  }

  private fun decrypt(blob: String): String? {
    return try {
      val sep = blob.indexOf(':')
      if (sep <= 0) return null
      val iv = Base64.decode(blob.substring(0, sep), Base64.NO_WRAP)
      val ct = Base64.decode(blob.substring(sep + 1), Base64.NO_WRAP)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
      String(cipher.doFinal(ct), Charsets.UTF_8)
    } catch (_: Exception) {
      null
    }
  }

  fun savePairing(record: JSONObject) {
    val encoded = encrypt(record.toString())
    prefs.edit().putString(KEY_PAIRING_RECORD, encoded).apply()
  }

  fun loadPairing(): JSONObject? {
    val raw = prefs.getString(KEY_PAIRING_RECORD, null) ?: return null
    val jsonStr = decrypt(raw) ?: return null
    return try {
      JSONObject(jsonStr)
    } catch (_: Exception) {
      null
    }
  }

  fun clearPairing() {
    prefs.edit().remove(KEY_PAIRING_RECORD).apply()
  }

  fun publicSummary(): JSONObject {
    val rec = loadPairing()
    val out = JSONObject()
    if (rec == null) {
      out.put("paired", false)
      return out
    }
    val fp = rec.optString("hostPublicKeySha256", "")
    val shortFp = fp.uppercase().take(16).chunked(4).joinToString("-")
    out.put("paired", true)
    out.put("pcId", rec.optString("pcId", ""))
    out.put("pcName", rec.optString("pcName", "PocketDeck PC"))
    out.put("deviceName", rec.optString("deviceName", "Android"))
    out.put("lastHost", rec.optString("lastHost", ""))
    out.put("hostPublicKeySha256", fp)
    out.put("fingerprintShort", shortFp)
    out.put("securityVersion", rec.optInt("securityVersion", 2))
    return out
  }

  companion object {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "pocketdeck_master_key_v1"
    private const val PREFS_NAME = "pocketdeck_secure_vault"
    private const val KEY_PAIRING_RECORD = "pairing_record_v2"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
  }
}
`;
    if (!fs.existsSync(secureStorePath) || fs.readFileSync(secureStorePath, "utf8") !== secureStoreSource) {
      fs.writeFileSync(secureStorePath, secureStoreSource, "utf8");
      console.log("[prepare-android] Wrote PocketDeckSecureStore.kt.");
    }

    // 2. Native TLS 1.3 WSS Client with SPKI SHA-256 pinning (credentials stay out of WebView JS).
    const wssClientPath = path.join(pkgDir, "PocketDeckWssClient.kt");
    const wssClientSource = `package ${pkgName}

import android.util.Base64
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlin.concurrent.thread

class PocketDeckWssClient(
  private val secureStore: PocketDeckSecureStore,
  private val onEvent: (JSONObject) -> Unit,
) {
  private val running = AtomicBoolean(false)
  private val writeLock = Any()
  @Volatile private var activeSocket: SSLSocket? = null
  @Volatile private var output: BufferedOutputStream? = null
  @Volatile private var peerSpkiSha256: String = ""
  @Volatile private var connectedHost: String = ""
  private val random = SecureRandom()

  fun isConnected(): Boolean = running.get() && activeSocket?.isClosed == false

  private fun constantTimeEquals(a: String, b: String): Boolean {
    val ab = a.lowercase().toByteArray(Charsets.UTF_8)
    val bb = b.lowercase().toByteArray(Charsets.UTF_8)
    if (ab.size != bb.size) return false
    var diff = 0
    for (i in ab.indices) diff = diff or (ab[i].toInt() xor bb[i].toInt())
    return diff == 0
  }

  private fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) sb.append(String.format("%02x", b))
    return sb.toString()
  }

  fun connect(hostPort: String, expectedSpkiSha256: String?, onOpen: (() -> Unit)? = null) {
    disconnect()
    val parts = hostPort.trim().split(":")
    val host = parts[0].trim()
    val port = if (parts.size >= 2) parts[1].toIntOrNull() ?: 9420 else 9420
    if (host.isEmpty()) {
      onEvent(JSONObject().put("event", "error").put("message", "Invalid host address"))
      return
    }
    val pinned = expectedSpkiSha256?.trim()?.lowercase()?.takeIf { it.length == 64 }
      ?: secureStore.loadPairing()?.optString("hostPublicKeySha256", "")?.lowercase()?.takeIf { it.length == 64 }
    if (pinned == null) {
      onEvent(JSONObject().put("event", "error").put("code", "pin_required").put("message", "Host public key fingerprint required before connecting."))
      return
    }

    running.set(true)
    connectedHost = host + ":" + port

    thread(name = "PocketDeckNativeWss") {
      try {
        val tm = object : X509TrustManager {
          override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
          override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
          override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            if (chain.isEmpty()) throw CertificateException("Empty server certificate chain")
            val spkiHex = sha256Hex(chain[0].publicKey.encoded)
            if (!constantTimeEquals(spkiHex, pinned)) {
              throw CertificateException("Host identity mismatch (SPKI pin rejected)")
            }
            peerSpkiSha256 = spkiHex
          }
        }
        val sslCtx = SSLContext.getInstance("TLSv1.3")
        sslCtx.init(null, arrayOf<TrustManager>(tm), random)
        val socket = sslCtx.socketFactory.createSocket() as SSLSocket
        socket.enabledProtocols = arrayOf("TLSv1.3")
        socket.soTimeout = 15_000
        socket.connect(InetSocketAddress(host, port), 8_000)
        socket.startHandshake()
        socket.soTimeout = 0
        activeSocket = socket

        val inStream = BufferedInputStream(socket.getInputStream())
        val outStream = BufferedOutputStream(socket.getOutputStream())
        output = outStream

        val wsKeyBytes = ByteArray(16).also { random.nextBytes(it) }
        val wsKey = Base64.encodeToString(wsKeyBytes, Base64.NO_WRAP)
        val req = "GET /ws HTTP/1.1\\r\\n" +
          "Host: " + host + ":" + port + "\\r\\n" +
          "Upgrade: websocket\\r\\n" +
          "Connection: Upgrade\\r\\n" +
          "Origin: https://tauri.localhost\\r\\n" +
          "Sec-WebSocket-Key: " + wsKey + "\\r\\n" +
          "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
        outStream.write(req.toByteArray(Charsets.UTF_8))
        outStream.flush()

        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        while (true) {
          val b = inStream.read()
          if (b < 0) throw IllegalStateException("EOF during WSS handshake")
          headerBuf.write(b)
          matched = when {
            matched == 0 && b == 13 -> 1
            matched == 1 && b == 10 -> 2
            matched == 2 && b == 13 -> 3
            matched == 3 && b == 10 -> 4
            else -> 0
          }
          if (matched == 4) break
          if (headerBuf.size() > 8192) throw IllegalStateException("Handshake header too large")
        }
        val headers = headerBuf.toString("UTF-8")
        if (!headers.startsWith("HTTP/1.1 101")) {
          throw IllegalStateException("WSS upgrade rejected")
        }

        onEvent(JSONObject().put("event", "open").put("host", connectedHost).put("fingerprint", peerSpkiSha256))
        onOpen?.invoke()

        readLoop(inStream)
      } catch (err: Exception) {
        onEvent(JSONObject().put("event", "error").put("message", err.message ?: "TLS connection failed"))
      } finally {
        disconnect()
        onEvent(JSONObject().put("event", "close").put("host", connectedHost))
      }
    }
  }

  private fun readLoop(inStream: BufferedInputStream) {
    while (running.get()) {
      val b0 = inStream.read()
      if (b0 < 0) break
      val b1 = inStream.read()
      if (b1 < 0) break
      val opcode = b0 and 0x0F
      val masked = (b1 and 0x80) != 0
      var length = (b1 and 0x7F).toLong()
      if (length == 126L) {
        val hi = inStream.read()
        val lo = inStream.read()
        if (hi < 0 || lo < 0) break
        length = ((hi shl 8) or lo).toLong()
      } else if (length == 127L) {
        var acc = 0L
        for (i in 0 until 8) {
          val v = inStream.read()
          if (v < 0) return
          acc = (acc shl 8) or v.toLong()
        }
        length = acc
      }
      if (length > 128 * 1024) break
      val mask = if (masked) ByteArray(4).also { readFully(inStream, it) } else null
      val data = ByteArray(length.toInt())
      readFully(inStream, data)
      if (mask != null) {
        for (i in data.indices) data[i] = (data[i].toInt() xor mask[i % 4].toInt()).toByte()
      }
      when (opcode) {
        0x1 -> handleServerText(String(data, Charsets.UTF_8))
        0x9 -> sendFrame(0xA, data)
        0x8 -> break
      }
    }
  }

  private fun readFully(inStream: BufferedInputStream, dst: ByteArray) {
    var offset = 0
    while (offset < dst.size) {
      val n = inStream.read(dst, offset, dst.size - offset)
      if (n <= 0) throw IllegalStateException("Unexpected EOF")
      offset += n
    }
  }

  private fun handleServerText(text: String) {
    val env = try {
      JSONObject(text)
    } catch (_: Exception) {
      return
    }
    val type = env.optString("type")
    if (type == "PAIR_RESULT") {
      val payload = env.optJSONObject("payload")
      if (payload != null && payload.optBoolean("paired")) {
        val existing = secureStore.loadPairing() ?: JSONObject()
        val newToken = payload.optString("device_token", "")
        if (newToken.isNotEmpty()) existing.put("deviceToken", newToken)
        val devId = payload.optString("device_id", "")
        if (devId.isNotEmpty()) existing.put("deviceId", devId)
        val devName = payload.optString("device_name", "Android")
        existing.put("deviceName", devName)
        existing.put("pcId", payload.optString("pc_id", existing.optString("pcId", "")))
        existing.put("pcName", payload.optString("pc_name", existing.optString("pcName", "PocketDeck PC")))
        existing.put("hostPublicKeySha256", peerSpkiSha256)
        existing.put("lastHost", connectedHost)
        existing.put("securityVersion", payload.optInt("security_version", 2))
        secureStore.savePairing(existing)
        // Strip device_token before forwarding event to WebView JS!
        payload.remove("device_token")
      } else if (payload != null) {
        val code = payload.optString("code")
        if (code == "device_revoked" || code == "invalid_token" || code == "re_pair_required") {
          secureStore.clearPairing()
        }
      }
    }
    onEvent(JSONObject().put("event", "message").put("envelope", env))
  }

  fun sendEnvelope(type: String, payload: JSONObject, revision: Long = 0L): Boolean {
    if (type == "ACTION_REQUEST") {
      val token = secureStore.loadPairing()?.optString("deviceToken", "") ?: ""
      if (token.isEmpty()) return false
      payload.put("device_token", token)
    } else if (type == "PAIR_REQUEST" && !payload.has("qr_token") && !payload.has("pin")) {
      val rec = secureStore.loadPairing() ?: return false
      payload.put("device_token", rec.optString("deviceToken", ""))
      payload.put("device_id", rec.optString("deviceId", ""))
    }
    val env = JSONObject()
      .put("protocol_version", 2)
      .put("revision", revision)
      .put("message_id", UUID.randomUUID().toString())
      .put("type", type)
      .put("payload", payload)
    return sendFrame(0x1, env.toString().toByteArray(Charsets.UTF_8))
  }

  private fun sendFrame(opcode: Int, payload: ByteArray): Boolean {
    val out = output ?: return false
    synchronized(writeLock) {
      return try {
        val mask = ByteArray(4).also { random.nextBytes(it) }
        out.write(0x80 or (opcode and 0x0F))
        val len = payload.size
        when {
          len <= 125 -> out.write(0x80 or len)
          len <= 65535 -> {
            out.write(0x80 or 126)
            out.write((len shr 8) and 0xFF)
            out.write(len and 0xFF)
          }
          else -> {
            out.write(0x80 or 127)
            for (i in 7 downTo 0) out.write(((len.toLong() shr (i * 8)) and 0xFF).toInt())
          }
        }
        out.write(mask)
        val masked = ByteArray(len)
        for (i in 0 until len) masked[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
        out.write(masked)
        out.flush()
        true
      } catch (_: Exception) {
        false
      }
    }
  }

  fun disconnect() {
    running.set(false)
    output = null
    try {
      activeSocket?.close()
    } catch (_: Exception) {
      // Ignore close errors.
    }
    activeSocket = null
  }
}
`;
    if (!fs.existsSync(wssClientPath) || fs.readFileSync(wssClientPath, "utf8") !== wssClientSource) {
      fs.writeFileSync(wssClientPath, wssClientSource, "utf8");
      console.log("[prepare-android] Wrote PocketDeckWssClient.kt.");
    }

    // 3. Bridge exposing secure native WSS, discovery, haptics, and HTTPS updater to WebView JS.
    const bridgePath = path.join(pkgDir, "PocketDeckAndroidBridge.kt");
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
  private val secureStore = PocketDeckSecureStore(activity.applicationContext)
  private val wssClient = PocketDeckWssClient(secureStore) { event ->
    val script = "window.__pocketdeckNativeWsEvent && window.__pocketdeckNativeWsEvent($event);"
    webView.post {
      webView.evaluateJavascript(script, null)
    }
  }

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
  fun hasSecurePairing(): Boolean = secureStore.loadPairing() != null

  @JavascriptInterface
  fun getPairedHostInfo(): String = secureStore.publicSummary().toString()

  @JavascriptInterface
  fun connectSecure(host: String, expectedFingerprint: String?) {
    wssClient.connect(host, expectedFingerprint) {
      wssClient.sendEnvelope("PAIR_REQUEST", JSONObject())
    }
  }

  @JavascriptInterface
  fun pairWithQr(host: String, expectedFingerprint: String, qrToken: String, deviceName: String) {
    wssClient.connect(host, expectedFingerprint) {
      val payload = JSONObject()
        .put("qr_token", qrToken)
        .put("device_name", deviceName)
      wssClient.sendEnvelope("PAIR_REQUEST", payload)
    }
  }

  @JavascriptInterface
  fun sendSecureMessage(type: String, payloadJson: String, revision: Long): Boolean {
    val obj = try {
      JSONObject(payloadJson)
    } catch (_: Exception) {
      return false
    }
    return wssClient.sendEnvelope(type, obj, revision)
  }

  @JavascriptInterface
  fun disconnectSecure() {
    wssClient.disconnect()
  }

  @JavascriptInterface
  fun clearSecurePairing() {
    wssClient.disconnect()
    secureStore.clearPairing()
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
      info.versionName ?: "1.4.0"
    } catch (_: Exception) {
      "1.4.0"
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
            val tls = json.optBoolean("tls", false)
            val pubKeyFp = json.optString("publicKeySha256", "").trim()
            discovered[pcId] = JSONObject().apply {
              put("pcId", pcId)
              put("pcName", pcName)
              put("ip", sourceIp)
              put("port", port)
              put("version", version)
              put("tls", tls)
              if (pubKeyFp.isNotEmpty()) put("publicKeySha256", pubKeyFp)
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
