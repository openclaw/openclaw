package ai.openclaw.app.gateway

import ai.openclaw.wear.shared.OperationTimeout
import android.annotation.SuppressLint
import android.net.http.X509TrustManagerExtensions
import androidx.annotation.Keep
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okio.ByteString.Companion.toByteString
import java.io.EOFException
import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLException
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager

/** A non-null value enables TLS; required platform trust remains mandatory even with a pin. */
data class GatewayTlsParams(
  val expectedFingerprint: String?,
  val requireSystemTrust: Boolean = false,
  val expectedFromSetupCode: Boolean = false,
)

internal const val GATEWAY_TLS_FINGERPRINT_MISMATCH = "TLS_FINGERPRINT_MISMATCH"
internal const val GATEWAY_TLS_FINGERPRINT_MISMATCH_MESSAGE = "gateway TLS fingerprint mismatch"

/** SSL primitives and configured route trust installed into OkHttp. */
class GatewayTlsConfig internal constructor(
  val sslSocketFactory: SSLSocketFactory,
  val trustManager: X509TrustManager,
  val hostnameVerifier: HostnameVerifier,
  val params: GatewayTlsParams,
)

/** Distinguishes non-TLS endpoints from unreachable endpoints during probing. */
enum class GatewayTlsProbeFailure {
  TLS_UNAVAILABLE,
  TLS_HANDSHAKE_TIMEOUT,
  ENDPOINT_UNREACHABLE,
}

/** Result of probing a gateway TLS endpoint for first-use fingerprint capture. */
data class GatewayTlsProbeResult(
  val fingerprintSha256: String? = null,
  val failure: GatewayTlsProbeFailure? = null,
  val systemTrusted: Boolean = false,
)

/** Final trust policy selected before opening gateway sessions. */
sealed interface GatewayTlsTrustDecision {
  data object SystemTrusted : GatewayTlsTrustDecision

  data class PinnedTrust(
    val fingerprintSha256: String,
  ) : GatewayTlsTrustDecision

  data class PromptRequired(
    val fingerprintSha256: String?,
    val previousFingerprintSha256: String?,
    val probeFailure: GatewayTlsProbeFailure? = null,
    val systemTrustAvailable: Boolean = false,
    val systemTrustLost: Boolean = false,
  ) : GatewayTlsTrustDecision

  data class Failed(
    val reason: GatewayTlsProbeFailure,
  ) : GatewayTlsTrustDecision
}

internal val GATEWAY_TLS_PROBE_CONNECT_TIMEOUT_MS get() = OperationTimeout.TlsProbeConnect.millis.toInt()
internal val GATEWAY_TLS_PROBE_HANDSHAKE_TIMEOUT_MS get() = OperationTimeout.TlsProbeHandshake.millis.toInt()
private const val GATEWAY_TLS_FALLBACK_TIMEOUT_FLOOR_MS = 250

/** Bounds the caller's wait without accumulating workers when native DNS ignores cancellation. */
internal class GatewayTlsProbeRunner(
  private val scope: CoroutineScope,
  private val probe: suspend (String, Int) -> GatewayTlsProbeResult,
  private val timeoutMs: Long? = null,
) {
  private val worker = AtomicReference<Deferred<GatewayTlsProbeResult>?>(null)

  fun cancel() {
    worker.get()?.cancel()
  }

  suspend fun probe(
    host: String,
    port: Int,
    onStarted: () -> Unit = {},
  ): GatewayTlsProbeResult {
    while (true) {
      currentCoroutineContext().ensureActive()
      val previous = worker.get()
      if (previous != null) {
        // Occupancy says nothing about this endpoint. Wait cancellably for the physical
        // worker to exit; superseded requests must never start another native DNS call.
        previous.join()
        continue
      }
      val task = scope.async(Dispatchers.IO, start = CoroutineStart.LAZY) { probe.invoke(host, port) }
      if (!worker.compareAndSet(null, task)) {
        task.cancel()
        continue
      }
      // Cancellation cannot free the slot until blocking DNS actually returns.
      task.invokeOnCompletion { worker.compareAndSet(task, null) }
      return try {
        currentCoroutineContext().ensureActive()
        onStarted()
        withTimeoutOrNull(timeoutMs ?: (GATEWAY_TLS_PROBE_CONNECT_TIMEOUT_MS.toLong() + GATEWAY_TLS_PROBE_HANDSHAKE_TIMEOUT_MS)) { task.await() }
          ?: GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
      } finally {
        task.cancel()
      }
    }
  }
}

internal data class GatewayTlsProbeTimeouts(
  val connectTimeoutMs: Int,
  val handshakeTimeoutMs: Int,
)

internal fun splitGatewayTlsFallbackProbeTimeouts(
  connectTimeoutMs: Int,
  handshakeTimeoutMs: Int,
  elapsedMs: Long,
): GatewayTlsProbeTimeouts? {
  val totalBudgetMs = connectTimeoutMs.toLong() + handshakeTimeoutMs.toLong()
  val remainingBudgetMs = (totalBudgetMs - elapsedMs).coerceIn(0, totalBudgetMs)
  val minimumBudgetMs = GATEWAY_TLS_FALLBACK_TIMEOUT_FLOOR_MS.toLong() * 2
  if (remainingBudgetMs < minimumBudgetMs) return null
  val remainingMs = remainingBudgetMs.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
  val proportionalConnectMs = ((remainingMs.toLong() * connectTimeoutMs) / totalBudgetMs).toInt()
  val fallbackConnectMs =
    proportionalConnectMs.coerceIn(
      GATEWAY_TLS_FALLBACK_TIMEOUT_FLOOR_MS,
      remainingMs - GATEWAY_TLS_FALLBACK_TIMEOUT_FLOOR_MS,
    )
  return GatewayTlsProbeTimeouts(
    connectTimeoutMs = fallbackConnectMs,
    handshakeTimeoutMs = remainingMs - fallbackConnectMs,
  )
}

/** Public-DNS candidates may use Android's CA store and HTTPS hostname validation. */
internal fun isGatewayTlsSystemTrustCandidate(rawHost: String): Boolean = normalizedGatewayTlsDnsHost(rawHost) != null

/** Resolves probe evidence and any stored pin into one exhaustive trust decision. */
internal fun decideGatewayTlsTrust(
  storedFingerprint: String?,
  systemTrustCandidate: Boolean,
  probeResult: GatewayTlsProbeResult,
  previouslyConnected: Boolean,
): GatewayTlsTrustDecision {
  val stored =
    storedFingerprint
      ?.takeIf { it.isNotBlank() }
      ?.let(::normalizeGatewayTlsFingerprintInput)
      ?: if (storedFingerprint.isNullOrBlank()) {
        null
      } else {
        return GatewayTlsTrustDecision.Failed(probeResult.failure ?: GatewayTlsProbeFailure.TLS_UNAVAILABLE)
      }
  val observed =
    probeResult.fingerprintSha256?.let { raw ->
      normalizeGatewayTlsFingerprintInput(raw)
        ?: return GatewayTlsTrustDecision.Failed(probeResult.failure ?: GatewayTlsProbeFailure.TLS_UNAVAILABLE)
    }

  if (stored == null && systemTrustCandidate && probeResult.systemTrusted) {
    return GatewayTlsTrustDecision.SystemTrusted
  }

  if (observed != null) {
    return if (stored == observed) {
      GatewayTlsTrustDecision.PinnedTrust(observed)
    } else {
      GatewayTlsTrustDecision.PromptRequired(
        fingerprintSha256 = observed,
        previousFingerprintSha256 = stored,
        systemTrustAvailable = stored != null && systemTrustCandidate && probeResult.systemTrusted,
        systemTrustLost = stored == null && systemTrustCandidate && previouslyConnected && !probeResult.systemTrusted,
      )
    }
  }
  if (stored != null) return GatewayTlsTrustDecision.PinnedTrust(stored)
  if (probeResult.failure == GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE) {
    return GatewayTlsTrustDecision.Failed(GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
  }
  // Recovery comes first; manual pin entry stays reachable from the recovery screen's advanced action.
  if (probeResult.failure == GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT) {
    return GatewayTlsTrustDecision.Failed(GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT)
  }
  return GatewayTlsTrustDecision.PromptRequired(
    fingerprintSha256 = null,
    previousFingerprintSha256 = null,
    probeFailure = probeResult.failure,
  )
}

/** Builds a TLS config using a stored fingerprint or platform trust. */
fun buildGatewayTlsConfig(params: GatewayTlsParams?): GatewayTlsConfig? = params?.let { buildGatewayTlsConfig(it, defaultTrustManager()) }

internal fun buildGatewayTlsConfig(
  params: GatewayTlsParams,
  defaultTrust: X509TrustManager,
): GatewayTlsConfig {
  val expectedInput = params.expectedFingerprint?.takeIf { it.isNotBlank() }
  val expected = expectedInput?.let(::normalizeGatewayTlsFingerprintInput)
  val usesPlatformTrust = expectedInput == null || params.requireSystemTrust

  fun verifyPinnedFingerprint(chain: Array<X509Certificate>) {
    if (expectedInput == null) return
    if (chain.isEmpty()) throw CertificateException("empty certificate chain")
    if (expected == null) throw CertificateException("invalid gateway TLS fingerprint")
    if (chain[0].sha256Fingerprint() != expected) throw CertificateException(GATEWAY_TLS_FINGERPRINT_MISMATCH_MESSAGE)
  }

  @SuppressLint("CustomX509TrustManager")
  val trustManager =
    object : X509ExtendedTrustManager() {
      override fun checkClientTrusted(
        chain: Array<X509Certificate>,
        authType: String,
      ) {
        defaultTrust.checkClientTrusted(chain, authType)
      }

      override fun checkClientTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        socket: Socket,
      ) {
        if (defaultTrust is X509ExtendedTrustManager) {
          defaultTrust.checkClientTrusted(chain, authType, socket)
        } else {
          checkClientTrusted(chain, authType)
        }
      }

      override fun checkClientTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        engine: SSLEngine,
      ) {
        if (defaultTrust is X509ExtendedTrustManager) {
          defaultTrust.checkClientTrusted(chain, authType, engine)
        } else {
          checkClientTrusted(chain, authType)
        }
      }

      override fun checkServerTrusted(
        chain: Array<X509Certificate>,
        authType: String,
      ) {
        if (chain.isEmpty()) throw CertificateException("empty certificate chain")
        if (usesPlatformTrust) defaultTrust.checkServerTrusted(chain, authType)
        verifyPinnedFingerprint(chain)
      }

      override fun checkServerTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        socket: Socket,
      ) {
        if (usesPlatformTrust && defaultTrust is X509ExtendedTrustManager) {
          // Preserve the connected hostname for Android's domain-aware platform trust manager.
          defaultTrust.checkServerTrusted(chain, authType, socket)
          verifyPinnedFingerprint(chain)
        } else {
          checkServerTrusted(chain, authType)
        }
      }

      override fun checkServerTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        engine: SSLEngine,
      ) {
        if (usesPlatformTrust && defaultTrust is X509ExtendedTrustManager) {
          defaultTrust.checkServerTrusted(chain, authType, engine)
          verifyPinnedFingerprint(chain)
        } else {
          checkServerTrusted(chain, authType)
        }
      }

      // Android looks this overload up by name. Without it OkHttp indexes every system CA
      // when constructing the client, even when the leaf pin is the only trust anchor.
      @Keep
      fun checkServerTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        host: String,
      ): List<X509Certificate> {
        if (!usesPlatformTrust) {
          checkServerTrusted(chain, authType)
          return listOf(chain.first())
        }
        return X509TrustManagerExtensions(defaultTrust).checkServerTrusted(chain, authType, host).also {
          verifyPinnedFingerprint(chain)
        }
      }

      override fun getAcceptedIssuers(): Array<X509Certificate> = defaultTrust.acceptedIssuers
    }

  val context = SSLContext.getInstance("TLS")
  context.init(null, arrayOf(trustManager), SecureRandom())
  val verifier =
    if (!usesPlatformTrust) {
      // Pin-only trust supports discovery IPs; required platform trust still verifies the hostname.
      HostnameVerifier { _, _ -> true }
    } else {
      HttpsURLConnection.getDefaultHostnameVerifier()
    }
  return GatewayTlsConfig(
    sslSocketFactory = context.socketFactory,
    trustManager = trustManager,
    hostnameVerifier = verifier,
    params = params.copy(expectedFingerprint = expected ?: expectedInput),
  )
}

/** Uses platform trust for public DNS, otherwise captures the presented cert hash. */
suspend fun probeGatewayTlsFingerprint(
  host: String,
  port: Int,
): GatewayTlsProbeResult =
  probeGatewayTlsFingerprint(
    host = host,
    port = port,
    connectTimeoutMs = GATEWAY_TLS_PROBE_CONNECT_TIMEOUT_MS,
    handshakeTimeoutMs = GATEWAY_TLS_PROBE_HANDSHAKE_TIMEOUT_MS,
  )

internal suspend fun probeGatewayTlsFingerprint(
  host: String,
  port: Int,
  connectTimeoutMs: Int,
  handshakeTimeoutMs: Int,
): GatewayTlsProbeResult {
  val trimmedHost = host.trim()
  if (trimmedHost.isEmpty()) return GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
  if (port !in 1..65535) return GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)
  if (connectTimeoutMs <= 0 || handshakeTimeoutMs <= 0) return GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE)

  return withContext(Dispatchers.IO) {
    val probeContext = currentCoroutineContext()
    val probeDeadlineNanos =
      System.nanoTime() +
        (connectTimeoutMs.toLong() + handshakeTimeoutMs.toLong()) * 1_000_000L
    var fallbackTimeouts = GatewayTlsProbeTimeouts(connectTimeoutMs, handshakeTimeoutMs)
    if (isGatewayTlsSystemTrustCandidate(trimmedHost)) {
      val fingerprintSha256 =
        probeGatewayTlsSystemTrust(
          host = trimmedHost,
          port = port,
          connectTimeoutMs = connectTimeoutMs,
          handshakeTimeoutMs = handshakeTimeoutMs,
          checkActive = { probeContext.ensureActive() },
        )
      if (fingerprintSha256 != null) {
        return@withContext GatewayTlsProbeResult(fingerprintSha256 = fingerprintSha256, systemTrusted = true)
      }
      // One probe budget total, not one budget for each trust attempt.
      val totalBudgetMs = connectTimeoutMs.toLong() + handshakeTimeoutMs.toLong()
      val remainingBudgetMs = ((probeDeadlineNanos - System.nanoTime()) / 1_000_000L).coerceAtLeast(0)
      fallbackTimeouts =
        splitGatewayTlsFallbackProbeTimeouts(
          connectTimeoutMs = connectTimeoutMs,
          handshakeTimeoutMs = handshakeTimeoutMs,
          elapsedMs = totalBudgetMs - remainingBudgetMs,
        ) ?: return@withContext GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT)
    }

    val fingerprintRef = AtomicReference<String?>(null)
    val probeTrustManager =
      @SuppressLint("CustomX509TrustManager")
      object : X509ExtendedTrustManager() {
        override fun checkClientTrusted(
          chain: Array<X509Certificate>,
          authType: String,
        ): Unit = throw CertificateException("gateway TLS check does not accept client certificates")

        override fun checkClientTrusted(
          chain: Array<X509Certificate>,
          authType: String,
          socket: Socket,
        ) = checkClientTrusted(chain, authType)

        override fun checkClientTrusted(
          chain: Array<X509Certificate>,
          authType: String,
          engine: SSLEngine,
        ) = checkClientTrusted(chain, authType)

        override fun checkServerTrusted(
          chain: Array<X509Certificate>,
          authType: String,
        ) {
          if (chain.isEmpty()) throw CertificateException("empty certificate chain")
          fingerprintRef.set(chain[0].sha256Fingerprint())
          // Abort validation after capture; the probe is not deciding trust.
          throw CertificateException("gateway TLS check captured fingerprint")
        }

        override fun checkServerTrusted(
          chain: Array<X509Certificate>,
          authType: String,
          socket: Socket,
        ) = checkServerTrusted(chain, authType)

        override fun checkServerTrusted(
          chain: Array<X509Certificate>,
          authType: String,
          engine: SSLEngine,
        ) = checkServerTrusted(chain, authType)

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
      }

    val context = SSLContext.getInstance("TLS")
    context.init(null, arrayOf(probeTrustManager), SecureRandom())

    val socket = (context.socketFactory.createSocket() as SSLSocket)
    var connected = false
    try {
      // TCP reachability and TLS handshake progress fail differently on mobile
      // tailnets; keep the budgets separate so a reachable-but-slow secure
      // endpoint does not collapse into generic gateway unreachable guidance.
      socket.soTimeout = fallbackTimeouts.handshakeTimeoutMs
      val address = InetSocketAddress(trimmedHost, port)
      // Native DNS can outlive cancellation; never open a socket for a retired attempt afterward.
      probeContext.ensureActive()
      socket.connect(address, fallbackTimeouts.connectTimeoutMs)
      connected = true
      probeContext.ensureActive()

      // Best-effort SNI for hostnames (avoid crashing on IP literals).
      try {
        if (trimmedHost.any { it.isLetter() }) {
          val params = SSLParameters()
          params.serverNames = listOf(SNIHostName(trimmedHost))
          socket.sslParameters = params
        }
      } catch (_: Throwable) {
        // SNI is only a probe hint. IP literals and odd Bonjour names should
        // still be probed instead of failing before the TLS handshake.
      }

      socket.startHandshake()
      val cert =
        socket.session.peerCertificates.firstOrNull() as? X509Certificate
          ?: return@withContext GatewayTlsProbeResult(failure = GatewayTlsProbeFailure.TLS_UNAVAILABLE)
      GatewayTlsProbeResult(fingerprintSha256 = cert.sha256Fingerprint())
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      fingerprintRef.get()?.let { return@withContext GatewayTlsProbeResult(fingerprintSha256 = it) }
      val failure =
        when {
          err is SSLException || err is EOFException -> GatewayTlsProbeFailure.TLS_UNAVAILABLE
          !connected || err is ConnectException || err is UnknownHostException -> GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE
          err is SocketTimeoutException -> GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT
          err is SocketException -> GatewayTlsProbeFailure.TLS_UNAVAILABLE
          else -> GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE
        }
      GatewayTlsProbeResult(failure = failure)
    } finally {
      runCatching { socket.close() }
    }
  }
}

private fun probeGatewayTlsSystemTrust(
  host: String,
  port: Int,
  connectTimeoutMs: Int,
  handshakeTimeoutMs: Int,
  checkActive: () -> Unit,
): String? {
  val dnsHost = normalizedGatewayTlsDnsHost(host) ?: return null
  val context = SSLContext.getInstance("TLS")
  context.init(null, arrayOf(defaultTrustManager()), SecureRandom())
  val socket = context.socketFactory.createSocket() as SSLSocket
  return try {
    socket.soTimeout = handshakeTimeoutMs
    val parameters = socket.sslParameters
    parameters.endpointIdentificationAlgorithm = "HTTPS"
    parameters.serverNames = listOf(SNIHostName(dnsHost))
    socket.sslParameters = parameters
    val address = InetSocketAddress(dnsHost, port)
    checkActive()
    socket.connect(address, connectTimeoutMs)
    checkActive()
    socket.startHandshake()
    val certificate = socket.session.peerCertificates.firstOrNull() as? X509Certificate ?: return null
    certificate.sha256Fingerprint()
  } catch (err: CancellationException) {
    throw err
  } catch (_: Exception) {
    null
  } finally {
    runCatching { socket.close() }
  }
}

private fun X509Certificate.sha256Fingerprint(): String = encoded.toByteString().sha256().hex()

private fun defaultTrustManager(): X509TrustManager {
  val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
  factory.init(null as java.security.KeyStore?)
  val trust =
    factory.trustManagers.firstOrNull { it is X509TrustManager } as? X509TrustManager
  return trust ?: throw IllegalStateException("No default X509TrustManager found")
}

/** Normalizes accepted fingerprint text to lowercase bare SHA-256 hex. */
fun normalizeGatewayTlsFingerprintInput(raw: String): String? {
  val stripped =
    raw
      .trim()
      .replace(Regex("^sha-?256\\s*:\\s*", RegexOption.IGNORE_CASE), "")
  val compact =
    stripped
      .filterNot { it == ':' || it.isWhitespace() }
      .lowercase(Locale.US)
  return compact.takeIf { value ->
    value.length == 64 && value.all { it in '0'..'9' || it in 'a'..'f' }
  }
}

private fun normalizedGatewayTlsDnsHost(rawHost: String): String? {
  val trimmed = rawHost.trim()
  if (trimmed.startsWith('[') || trimmed.endsWith(']')) return null
  val host = trimmed.trimEnd('.').lowercase(Locale.US)
  if (host.isEmpty() || host.length > 253 || host.endsWith(".local")) return null
  if (host.contains(':')) return null
  val labels = host.split('.')
  if (labels.size < 2 || labels.any { !isDnsHostnameLabel(it) }) return null
  if (labels.all { label -> label.all { it in '0'..'9' } }) return null
  return host
}
