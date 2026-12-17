package ai.openclaw.app.idv2

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.nio.ByteBuffer

class V2ChannelTest {
  private val gateway = ByteArray(32) { 8 }
  private val exporter = ByteArray(32) { 9 }
  private val deviceSeed = ByteArray(32) { 10 }
  private val client = "iroh:" + "aa".repeat(32)
  private val server = "iroh:" + "bb".repeat(32)
  private val grant =
    buildJsonObject {
      put("clawId", "claw")
      put("generation", "second")
      put("bindingDigest", b64(ByteArray(32) { 1 }))
      put("scopeDigest", b64(ByteArray(32) { 2 }))
      put("role", "owner")
      put("grantId", "grant")
    }
  private val route =
    buildJsonObject {
      put("serverKey", server)
      put(
        "checkpoint",
        buildJsonObject {
          put("bindingDigest", grant.str("bindingDigest"))
          put("revision", 4)
          put("routeDigest", b64(ByteArray(32) { 3 }))
        },
      )
    }

  private inner class Exchange(
    val badLength: Boolean = false,
    val badReceipt: Boolean = false,
  ) : V2Stream,
    V2Device {
    override val keys =
      buildJsonObject {
        put("ed25519", b64(ByteArray(32) { 4 }))
        put("mlDsa87", mlPublic(deviceSeed))
      }
    val dial =
      buildJsonObject {
        put("grant", grant)
        put("keys", keys)
        put("binding", buildJsonObject { put("gatewayKey", mlPublic(gateway)) })
      }
    var signatures = 0
    var finished = false
    private lateinit var input: ByteArrayInputStream
    private lateinit var body: String

    override fun sign(message: ByteArray): JsonObject {
      signatures++
      assertTrue(message.contentEquals(deviceTranscript(keys, grant, "channel", body.encodeToByteArray())))
      return buildJsonObject {
        put("ed25519", b64(ByteArray(64) { 5 }))
        put("mlDsa87", b64(signMl(deviceSeed, message)))
      }
    }

    override suspend fun write(data: ByteArray) {
      val size = ByteBuffer.wrap(data).int
      assertEquals(size, data.size - 4)
      val payload = data.copyOfRange(4, data.size)
      val reply =
        if (size == 32) {
          val nonce = ByteArray(32) { 6 }
          body =
            canonical(
              buildJsonObject {
                put("alpn", "openclaw/tunnel/2")
                put("v", 2)
                put("profile", "Ed25519+ML-DSA-87")
                grant.forEach { (name, value) -> put(name, value) }
                put("revision", 4)
                put("routeDigest", route.obj("checkpoint").str("routeDigest"))
                put("keys", keys)
                put("clientKey", client)
                put("serverKey", server)
                put("clientChallenge", b64(payload))
                put("gatewayChallenge", b64(nonce))
                put("connection", b64(exporter))
              },
            )
          nonce + signMl(gateway, "openclaw/gateway-channel/v2\u0000$body".encodeToByteArray())
        } else {
          assertEquals(4691, size)
          val accepted = "openclaw/channel-accepted/v2\u0000$body\u0000".encodeToByteArray() + sha256(payload)
          signMl(gateway, if (badReceipt) sha256(accepted) else accepted)
        }
      val prefix = ByteBuffer.allocate(4).putInt(if (badLength) Int.MAX_VALUE else reply.size).array()
      input = ByteArrayInputStream(prefix + reply)
    }

    override suspend fun read(maxBytes: Int): ByteArray? = if (input.available() == 0) null else input.readNBytes(minOf(17, maxBytes))

    override suspend fun finish() {
      finished = true
    }

    override fun close() = Unit

    fun run(
      binding: ByteArray = exporter,
      peer: String = server,
    ) = runBlocking {
      authenticateV2(dial, route, this@Exchange, client, peer, binding)
    }
  }

  @Test
  fun authenticatesWithFragmentedFramesAndFinishesBeforeAdmission() {
    val channel = Exchange()
    channel.run()
    assertTrue(channel.finished)
    assertEquals(1, channel.signatures)
  }

  @Test
  fun refusesDifferentConnectionOrWrongLengthBeforeDeviceSigns() {
    val channel = Exchange()
    assertThrows(IllegalArgumentException::class.java) { channel.run(ByteArray(32)) }
    assertThrows(IllegalArgumentException::class.java) { channel.run(peer = client) }
    assertEquals(0, channel.signatures)
    val malformed = Exchange(badLength = true)
    assertThrows(IllegalArgumentException::class.java) { malformed.run() }
    assertEquals(0, malformed.signatures)
  }

  @Test
  fun refusesReceiptNotCoveringTheExactResponse() {
    val channel = Exchange(badReceipt = true)
    assertThrows(IllegalArgumentException::class.java) { channel.run() }
    assertEquals(1, channel.signatures)
  }
}
