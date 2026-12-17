package ai.openclaw.app.idv2

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.crypto.params.MLDSAParameters
import org.bouncycastle.crypto.params.MLDSAPrivateKeyParameters
import org.bouncycastle.crypto.params.MLDSAPublicKeyParameters
import org.bouncycastle.crypto.params.ParametersWithRandom
import org.bouncycastle.crypto.signers.MLDSASigner
import java.math.BigDecimal
import java.math.MathContext
import java.math.RoundingMode
import java.security.MessageDigest
import java.util.Base64

@OptIn(ExperimentalSerializationApi::class)
private val wireJson =
  Json {
    exceptionsWithDebugInfo = false
    maxNestingDepth = 64
  }

internal fun parseObject(text: String): JsonObject =
  try {
    val value = wireJson.parseToJsonElement(text)
    require(value is JsonObject && render(value, sortKeys = false) == text)
    value
  } catch (_: IllegalArgumentException) {
    throw IllegalArgumentException("Invalid compact JSON object")
  }

internal fun canonical(value: JsonElement): String = render(value, sortKeys = true)

private fun render(
  value: JsonElement,
  sortKeys: Boolean,
): String =
  when (value) {
    is JsonObject -> {
      val keys = if (sortKeys) value.keys.sorted() else value.keys
      keys.joinToString(",", "{", "}") { "${quoted(it)}:${render(value.getValue(it), sortKeys)}" }
    }

    is JsonArray -> {
      value.joinToString(",", "[", "]") { render(it, sortKeys) }
    }

    is JsonPrimitive -> {
      when {
        value.isString -> quoted(value.content)
        value.content in listOf("true", "false", "null") -> value.content
        else -> jsNumber(value.content.toDouble())
      }
    }
  }

private fun quoted(text: String): String {
  require(text.codePoints().noneMatch { it in 0xd800..0xdfff })
  return JsonPrimitive(text).toString()
}

private fun jsNumber(value: Double): String {
  require(value.isFinite())
  if (value == value.toLong().toDouble() && kotlin.math.abs(value) <= 9_007_199_254_740_991.0) return value.toLong().toString()
  val exact = BigDecimal(value)
  for (precision in 1..17) {
    val nearest = exact.round(MathContext(precision, RoundingMode.HALF_EVEN))
    val shortest = if (nearest.toDouble() == value) nearest else exact.round(MathContext(precision, RoundingMode.UP))
    if (shortest.toDouble() != value) continue
    val decimal = shortest.stripTrailingZeros()
    val exponent = decimal.precision() - decimal.scale() - 1
    return if (exponent in -6..20) decimal.toPlainString() else decimal.toString().replace('E', 'e')
  }
  error("No round-trip decimal")
}

internal fun b64(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

internal fun raw(
  value: String,
  size: Int,
): ByteArray {
  require(value.length.toLong() == (size * 4L + 2) / 3)
  val bytes = Base64.getUrlDecoder().decode(value)
  require(bytes.size == size && b64(bytes) == value)
  return bytes
}

internal fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

private val ml87 = MLDSAParameters.ml_dsa_87

internal fun verifyMl(
  key: String,
  message: ByteArray,
  signature: ByteArray,
): Boolean {
  if (signature.size != 4627) return false
  return try {
    val signer = MLDSASigner()
    signer.init(false, MLDSAPublicKeyParameters(ml87, raw(key, 2592)))
    signer.update(message, 0, message.size)
    signer.verifySignature(signature)
  } catch (_: IllegalArgumentException) {
    false
  }
}

private inline fun <T> withMlKey(
  seed: ByteArray,
  use: (MLDSAPrivateKeyParameters) -> T,
): T {
  require(seed.size == 32)
  val key = MLDSAPrivateKeyParameters(ml87, seed.copyOf())
  return try {
    use(key)
  } finally {
    key.destroy()
  }
}

internal fun mlPublic(seed: ByteArray): String = withMlKey(seed) { b64(it.publicKey) }

internal fun signMl(
  seed: ByteArray,
  message: ByteArray,
): ByteArray =
  withMlKey(seed) { key ->
    val signer = MLDSASigner()
    signer.init(true, ParametersWithRandom(key))
    signer.update(message, 0, message.size)
    signer.generateSignature()
  }

internal fun recoverySeed(
  kit: String,
  grant: JsonObject,
): ByteArray {
  require(kit.length <= 8192)
  val artifact = parseObject(kit)
  val context =
    buildJsonObject {
      put("v", 2)
      put("kind", "client-recovery")
      for (name in listOf("accountId", "clawId", "generation", "rootPin", "role")) {
        val field = requireNotNull(grant[name] as? JsonPrimitive)
        require(field.isString && field.content.isNotBlank() && field.content.length <= 256)
        if (name == "role") require(field.content == "owner" || field.content == "member")
        put(name, field)
      }
    }
  val encoded = requireNotNull(artifact["secret"] as? JsonPrimitive)
  require(encoded.isString)
  val body = JsonObject(context + ("secret" to encoded))
  val checksum = b64(sha256(canonical(body).encodeToByteArray()))
  require(kit == canonical(JsonObject(body + ("checksum" to JsonPrimitive(checksum)))))
  val secret = raw(encoded.content, 32)
  return try {
    val hkdf = HKDFBytesGenerator(SHA256Digest())
    hkdf.init(HKDFParameters(secret, "openclaw/client-recovery/v2".encodeToByteArray(), canonical(context).encodeToByteArray()))
    ByteArray(32).also { hkdf.generateBytes(it, 0, it.size) }
  } finally {
    secret.fill(0)
  }
}
