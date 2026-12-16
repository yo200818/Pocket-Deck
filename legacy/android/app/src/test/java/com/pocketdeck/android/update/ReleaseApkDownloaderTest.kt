package com.pocketdeck.android.update

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

class ReleaseApkDownloaderTest {
    private val server = MockWebServer()
    private lateinit var directory: File
    private lateinit var httpClient: OkHttpClient

    @Before
    fun startServer() {
        val certificate = HeldCertificate.Builder()
            .addSubjectAlternativeName("localhost")
            .addSubjectAlternativeName("127.0.0.1")
            .build()
        val certificates = HandshakeCertificates.Builder()
            .heldCertificate(certificate)
            .addTrustedCertificate(certificate.certificate)
            .build()
        server.useHttps(certificates.sslSocketFactory(), false)
        server.start()
        httpClient = OkHttpClient.Builder()
            .sslSocketFactory(certificates.sslSocketFactory(), certificates.trustManager)
            .build()
        directory = Files.createTempDirectory("flux-apk-download-").toFile()
    }

    @After
    fun stopServer() {
        server.shutdown()
        directory.deleteRecursively()
    }

    @Test
    fun followsHttpsRedirectAndReportsStreamingProgress() = runBlocking {
        val contents = ByteArray(192 * 1024) { (it % 251).toByte() }
        server.enqueue(
            MockResponse()
                .setResponseCode(302)
                .addHeader("Location", server.url("/asset.apk")),
        )
        server.enqueue(MockResponse().setBody(okio.Buffer().write(contents)))
        val progress = mutableListOf<Pair<Long, Long>>()
        val destination = File(directory, "Flux-0.1.1.apk")

        val downloaded = downloader().download(
            server.url("/release.apk").toString(),
            destination,
        ) { bytes, total -> progress += bytes to total }

        assertEquals(contents.size.toLong(), downloaded)
        assertTrue(destination.readBytes().contentEquals(contents))
        assertTrue(progress.any { (bytes, total) -> bytes > 0 && total == contents.size.toLong() })
        assertEquals("/release.apk", server.takeRequest(1, TimeUnit.SECONDS)?.path)
        assertEquals("/asset.apk", server.takeRequest(1, TimeUnit.SECONDS)?.path)
    }

    @Test
    fun reportsNonSuccessHttpStatusAndDoesNotLeaveAnApk() {
        server.enqueue(MockResponse().setResponseCode(503))
        val destination = File(directory, "Flux-0.1.1.apk")

        val failure = assertThrows(UpdateException::class.java) {
            runBlocking {
                downloader().download(server.url("/asset.apk").toString(), destination) { _, _ -> }
            }
        }

        assertTrue(failure.message.orEmpty().contains("HTTP 503"))
        assertFalse(destination.exists())
        assertFalse(File(directory, "Flux-0.1.1.apk.part").exists())
    }

    @Test
    fun interruptedBodyIsRejectedAndPartialFileIsRemoved() {
        server.enqueue(
            MockResponse()
                .setBody("partial APK")
                .setHeader("Content-Length", "100")
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
        )
        val destination = File(directory, "Flux-0.1.1.apk")

        assertThrows(UpdateException::class.java) {
            runBlocking {
                downloader().download(server.url("/asset.apk").toString(), destination) { _, _ -> }
            }
        }

        assertFalse(destination.exists())
        assertFalse(File(directory, "Flux-0.1.1.apk.part").exists())
    }

    @Test
    fun downloadIsBoundedWhenTheServerDoesNotRespond() {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        val destination = File(directory, "Flux-0.1.1.apk")

        val failure = assertThrows(UpdateException::class.java) {
            runBlocking {
                downloader(readTimeoutSeconds = 1)
                    .download(server.url("/asset.apk").toString(), destination) { _, _ -> }
            }
        }

        assertTrue(failure.message.orEmpty().contains("download failed"))
        assertFalse(destination.exists())
    }

    @Test
    fun checksumMismatchRemainsDetectableAfterDownload() = runBlocking {
        server.enqueue(MockResponse().setBody("APK bytes"))
        val destination = File(directory, "Flux-0.1.1.apk")
        downloader().download(server.url("/asset.apk").toString(), destination) { _, _ -> }

        assertFalse(UpdateValidation.sha256Matches(destination, "0".repeat(64)))
    }

    @Test
    fun rejectsRedirectsToUntrustedHostsBeforeFollowingThem() {
        server.enqueue(
            MockResponse()
                .setResponseCode(302)
                .addHeader("Location", "https://example.com/asset.apk"),
        )
        val destination = File(directory, "Flux-0.1.1.apk")

        val failure = assertThrows(UpdateException::class.java) {
            runBlocking {
                downloader().download(server.url("/asset.apk").toString(), destination) { _, _ -> }
            }
        }

        assertTrue(failure.message.orEmpty().contains("untrusted"))
        assertEquals(1, server.requestCount)
        assertFalse(destination.exists())
    }

    private fun downloader(readTimeoutSeconds: Long = 45) =
        ReleaseApkDownloader(
            httpClient = httpClient,
            allowedHosts = setOf(server.hostName),
            timeoutMillis = 5_000,
            readTimeoutSeconds = readTimeoutSeconds,
        )
}
