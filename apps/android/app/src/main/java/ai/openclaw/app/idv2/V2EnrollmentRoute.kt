package ai.openclaw.app.idv2

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun JsonObject.enrollmentId(name: String): String = str(name).also { require(it.isNotBlank() && it.length <= 256) { "Invalid $name" } }

internal fun enrollmentDigest(
  domain: String,
  body: JsonObject,
): String = b64(sha256("openclaw/$domain/v2\u0000${canonical(body)}".encodeToByteArray()))

private fun signingKeyId(
  purpose: String,
  key: String,
): String =
  enrollmentDigest(
    "key-id",
    buildJsonObject {
      put("profile", "ML-DSA-87")
      put("purpose", purpose)
      put("publicKey", key)
    },
  )

private fun checkPinnedBinding(
  binding: JsonObject,
  grant: JsonObject,
) {
  require(binding.size == 15 && binding.num("v") == 2L && binding.str("kind") == "claw-binding")
  require(binding.str("profile") == "ML-DSA-87" && binding.str("role") == "owner")
  val hostname = binding.str("hostname")
  val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
  require(hostname.length <= 253 && hostname.split('.').all(label::matches))
  val owner = binding.enrollmentId("accountId")
  val claw = binding.enrollmentId("clawId")
  val generation = binding.enrollmentId("generation")
  val pin = binding.str("rootPin")
  raw(pin, 32)
  raw(binding.str("grantDigest"), 32)
  val gatewayKey = binding.str("gatewayKey")
  val ownerKey = binding.str("ownerKey")
  raw(gatewayKey, 2592)
  raw(ownerKey, 2592)
  require(gatewayKey != ownerKey)
  val revision = binding.num("revision")
  require(binding.num("keyRevision") <= revision)
  if (revision == 0L) {
    require(binding["predecessorDigest"] == JsonNull)
    val initial =
      buildJsonObject {
        put("accountId", owner)
        put("clawId", claw)
        put("generation", generation)
        put("ownerKeyId", signingKeyId("ownership", ownerKey))
        put("gatewayKeyId", signingKeyId("gateway", gatewayKey))
      }
    require(pin == enrollmentDigest("initial-trust", initial)) { "Initial trust pin mismatch" }
  } else {
    raw(binding.str("predecessorDigest"), 32)
  }
  require(grant.size == 9 && grant.str("bindingDigest") == enrollmentDigest("claw-binding", binding)) {
    "Expected the approved binding"
  }
  val expectedRole = if (grant.enrollmentId("accountId") == owner) "owner" else "member"
  require(grant.str("role") == expectedRole && grant.str("clawId") == claw && grant.str("generation") == generation)
  require(grant.str("rootPin") == pin)
  grant.enrollmentId("grantId")
  raw(grant.str("scopeDigest"), 32)
  raw(grant.str("recoveryKey"), 2592)
  require(grant.str("recoveryKey") != gatewayKey && grant.str("recoveryKey") != ownerKey)
}

internal fun verifyV2Route(target: JsonObject): JsonObject {
  val binding = target.obj("binding")
  val grant = target.obj("grant")
  checkPinnedBinding(binding, grant)
  val bindingDigest = grant.str("bindingDigest")
  val text = target.str("routeText")
  require(text.length <= 8192)
  val route = parseObject(text)
  val serverKey = route.str("serverKey")
  require(Regex("iroh:[0-9a-f]{64}").matches(serverKey))
  val previous = if (target["previousRoute"] == JsonNull) null else target.obj("previousRoute")
  val resume = previous?.str("text") == text
  val predecessor =
    when {
      previous == null -> null
      !resume -> previous.obj("checkpoint")
      previous["predecessor"] == JsonNull -> null
      else -> previous.obj("predecessor")
    }
  val revision =
    if (predecessor == null) {
      require(binding.num("revision") == 0L)
      0L
    } else {
      require(predecessor.size == 3)
      val pinned = predecessor.str("bindingDigest")
      require(pinned == bindingDigest || predecessor["bindingDigest"] == binding["predecessorDigest"])
      raw(predecessor.str("routeDigest"), 32)
      val last = predecessor.num("revision")
      require(last < 9_007_199_254_740_991L)
      last + 1
    }
  val body =
    buildJsonObject {
      put("v", 2)
      put("profile", "ML-DSA-87")
      put("kind", "discovery-route")
      put("bindingDigest", bindingDigest)
      put("serverKey", serverKey)
      put("revision", revision)
      put("predecessorDigest", predecessor?.get("routeDigest") ?: JsonNull)
    }
  val signature = raw(route.str("signature"), 4627)
  require(text == canonical(JsonObject(body + ("signature" to route.getValue("signature")))))
  val message = "openclaw/discovery-route/v2\u0000${canonical(body)}".encodeToByteArray()
  require(verifyMl(binding.str("gatewayKey"), message, signature)) { "Invalid signed route" }
  val checkpoint =
    buildJsonObject {
      put("bindingDigest", bindingDigest)
      put("revision", revision)
      put("routeDigest", b64(sha256(message)))
    }
  if (resume) {
    require(previous.str("serverKey") == serverKey && previous.obj("checkpoint") == checkpoint) {
      "Route does not match the saved checkpoint"
    }
  }
  return buildJsonObject {
    put("serverKey", serverKey)
    put("checkpoint", checkpoint)
    put("text", text)
    put("predecessor", predecessor ?: JsonNull)
  }
}
