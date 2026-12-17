package ai.openclaw.app.idv2

import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.Closeable
import java.nio.ByteBuffer
import java.security.SecureRandom
import kotlin.coroutines.coroutineContext

internal const val V2_ALPN = "openclaw/tunnel/2"

internal fun JsonObject.str(name: String): String = getValue(name).jsonPrimitive.also { require(it.isString) }.content

internal fun JsonObject.obj(name: String): JsonObject = getValue(name).jsonObject

internal fun JsonObject.num(name: String): Long =
  getValue(name).jsonPrimitive.let {
    val value = it.long
    require(!it.isString && value in 0..9_007_199_254_740_991L && it.content == value.toString())
    value
  }

internal interface V2Device {
  val keys: JsonObject

  fun sign(message: ByteArray): JsonObject
}

internal interface V2Tunnel {
  suspend fun open(): V2Stream
}

internal interface V2Stream : Closeable {
  suspend fun write(data: ByteArray)

  suspend fun finish()

  suspend fun read(maxBytes: Int): ByteArray?
}

internal fun deviceTranscript(
  keys: JsonObject,
  grant: JsonObject,
  purpose: String,
  payload: ByteArray,
): ByteArray {
  require(purpose == "channel" || purpose == "enroll")
  val body =
    buildJsonObject {
      put("v", 2)
      put("profile", "Ed25519+ML-DSA-87")
      put("keys", keys)
      put("clawId", grant.str("clawId"))
      put("generation", grant.str("generation"))
      put("role", grant.str("role"))
      put("purpose", purpose)
      put("payload", b64(payload))
    }
  return "openclaw/browser-device/v2\u0000${canonical(body)}".encodeToByteArray()
}

private suspend fun V2Stream.exact(length: Int): ByteArray {
  val bytes = ByteArray(length)
  var offset = 0
  while (offset < length) {
    val chunk = checkNotNull(read(length - offset))
    require(chunk.size in 1..(length - offset))
    chunk.copyInto(bytes, offset)
    offset += chunk.size
  }
  return bytes
}

private suspend fun V2Stream.frame(length: Int): ByteArray {
  require(ByteBuffer.wrap(exact(4)).int == length)
  return exact(length)
}

private suspend fun V2Stream.sendFrame(bytes: ByteArray) =
  write(
    ByteBuffer
      .allocate(4 + bytes.size)
      .putInt(bytes.size)
      .put(bytes)
      .array(),
  )

internal suspend fun V2Stream.authenticateV2(
  dial: JsonObject,
  route: JsonObject,
  device: V2Device,
  clientKey: String,
  serverKey: String,
  exporter: ByteArray,
) {
  val grant = dial.obj("grant")
  val checkpoint = route.obj("checkpoint")
  val gatewayKey = dial.obj("binding").str("gatewayKey")
  require(clientKey.matches(Regex("iroh:[0-9a-f]{64}")) && clientKey != serverKey)
  require(serverKey == route.str("serverKey") && exporter.size == 32)
  require(checkpoint.str("bindingDigest") == grant.str("bindingDigest") && dial.obj("keys") == device.keys)
  val hello = ByteArray(32).also(SecureRandom()::nextBytes)
  sendFrame(hello)
  val challenge = frame(4659)
  val transcript =
    buildJsonObject {
      put("v", 2)
      put("alpn", V2_ALPN)
      put("profile", "Ed25519+ML-DSA-87")
      for (name in listOf("clawId", "generation", "bindingDigest", "role", "grantId", "scopeDigest")) put(name, grant.str(name))
      put("routeDigest", checkpoint.str("routeDigest"))
      put("revision", checkpoint.num("revision"))
      put("clientKey", clientKey)
      put("serverKey", serverKey)
      put("keys", device.keys)
      put("connection", b64(exporter))
      put("clientChallenge", b64(hello))
      put("gatewayChallenge", b64(challenge.copyOf(32)))
    }
  val body = canonical(transcript)
  require(verifyMl(gatewayKey, "openclaw/gateway-channel/v2\u0000$body".encodeToByteArray(), challenge.copyOfRange(32, 4659)))
  coroutineContext.ensureActive()
  val signed = device.sign(deviceTranscript(device.keys, grant, "channel", body.encodeToByteArray()))
  val proof = raw(signed.str("ed25519"), 64) + raw(signed.str("mlDsa87"), 4627)
  coroutineContext.ensureActive()
  sendFrame(proof)
  finish()
  val receipt = frame(4627)
  require(read(1) == null)
  val accepted = "openclaw/channel-accepted/v2\u0000$body\u0000".encodeToByteArray() + sha256(proof)
  require(verifyMl(gatewayKey, accepted, receipt))
}
