package ai.openclaw.app.idv2

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.NodeApp
import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import java.io.Closeable
import kotlin.coroutines.coroutineContext

internal class V2CapabilityUnavailable : IllegalStateException()

private const val DISCOVERY = "http://127.0.0.1:17440"
private const val RELAY = "http://127.0.0.1:17337/"
private const val RECORD = "openclaw.id.v2.remote"
private const val PEER = "openclaw.id.v2.transport"
private val writer = Mutex()

internal class V2RemoteClient(
  context: Context,
) : Closeable {
  private val app = context.applicationContext as NodeApp
  private val prefs = app.prefs
  private var active: Closeable? = null
  private var closed = false

  init {
    check(BuildConfig.DEBUG && BuildConfig.OPENCLAW_ID_V2)
  }

  private fun peerSeed(): ByteArray {
    val stored = prefs.getString(PEER)
    if (stored != null) return raw(stored, 32)
    check(prefs.getString(RECORD) == null)
    return randomSeed().also { check(prefs.commitSecureStrings(mapOf(PEER to b64(it)))) }
  }

  suspend fun peerKey(): String =
    withContext(Dispatchers.IO) {
      writer.withLock {
        val seed = peerSeed()
        try {
          "iroh:" + Ed25519PrivateKeyParameters(seed, 0).generatePublicKey().encoded.toHexString()
        } finally {
          seed.fill(0)
        }
      }
    }

  suspend fun enroll(
    target: String,
    kit: String,
    idToken: String,
  ) = withContext(Dispatchers.IO) {
    writer.withLock {
      if (!app.idV2TransportReady) throw V2CapabilityUnavailable()
      val approved = parseObject(target)
      require(approved.str("relayUrl") == RELAY)
      verifyV2Route(approved)
      val previous = prefs.getString(RECORD)?.let(::parseObject)
      peerSeed().fill(0)
      val identity =
        try {
          V2Keystore.create()
        } catch (_: java.security.GeneralSecurityException) {
          throw V2CapabilityUnavailable()
        } catch (_: java.security.ProviderException) {
          throw V2CapabilityUnavailable()
        }
      identity.use { device ->
        var saved = false
        try {
          val dial = enrollV2(DISCOVERY, idToken, approved, kit, device)
          val pinned = pin(dial)
          coroutineContext.ensureActive()
          check(prefs.commitSecureStrings(mapOf(RECORD to device.record(pinned))))
          saved = true
        } finally {
          if (!saved) V2Keystore.delete(device.alias)
        }
      }
      previous?.let { V2Keystore.delete(it.str("alias")) }
      Unit
    }
  }

  private fun pin(dial: JsonObject): JsonObject {
    val route = verifyV2Route(dial)
    return buildJsonObject {
      dial.forEach { (name, value) -> put(name, value) }
      put("previousRoute", route)
    }
  }

  suspend fun open(): String =
    withContext(Dispatchers.IO) {
      writer.withLock {
        if (!app.idV2TransportReady) throw V2CapabilityUnavailable()
        val record = parseObject(checkNotNull(prefs.getString(RECORD)))
        val dial = record.obj("dial")
        require(dial.str("relayUrl") == RELAY)
        val seed = peerSeed()
        var pending: Closeable? = null
        try {
          V2Keystore.restore(record).use { device ->
            val tunnel = V2NativeTunnel.connect(dial, device, seed)
            pending = tunnel
            val control = V2Control(tunnel, dial.obj("binding").str("hostname"))
            val session =
              Closeable {
                try {
                  control.close()
                } finally {
                  tunnel.close()
                }
              }
            pending = session
            val url = control.start()
            coroutineContext.ensureActive()
            synchronized(this@V2RemoteClient) {
              check(!closed && active == null)
              active = session
              pending = null
            }
            url
          }
        } finally {
          seed.fill(0)
          pending?.close()
        }
      }
    }

  @Synchronized
  override fun close() {
    closed = true
    active?.close()
    active = null
  }
}
