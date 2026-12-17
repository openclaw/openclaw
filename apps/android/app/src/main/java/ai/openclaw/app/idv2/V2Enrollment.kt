package ai.openclaw.app.idv2

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.Base64
import java.util.concurrent.TimeUnit

private const val ENROLLMENT_WINDOW_MS = 120_000L
private val discoveryClient =
  OkHttpClient
    .Builder()
    .followRedirects(false)
    .retryOnConnectionFailure(false)
    .callTimeout(15, TimeUnit.SECONDS)
    .build()

private fun HttpUrl.child(id: String): HttpUrl {
  require(id != "." && id != "..")
  return newBuilder().addPathSegment(id).build()
}

private suspend fun discoveryCall(
  url: HttpUrl,
  bearer: String,
  body: JsonObject? = null,
  status: Int = 200,
): JsonObject {
  val request =
    Request
      .Builder()
      .url(url)
      .header("Authorization", "Bearer $bearer")
      .header("Cache-Control", "no-store")
      .apply { if (body != null) post(canonical(body).toRequestBody("application/json".toMediaType())) }
      .build()
  val call = discoveryClient.newCall(request)
  return suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { call.cancel() }
    continuation.resumeWith(
      runCatching {
        call.execute().use { response ->
          require(response.code == status) { "Discovery refused enrollment (${response.code})" }
          if (status == 204) return@use JsonObject(emptyMap())
          val source = response.body.source()
          require(!source.request(262_145L)) { "Oversized Discovery response" }
          parseObject(source.readByteArray().decodeToString(throwOnInvalidSequence = true))
        }
      },
    )
  }
}

private fun before(deadline: Long) {
  require(System.currentTimeMillis() < deadline) { "Expired v2 enrollment or sign-in" }
}

private fun freshUntil(
  token: String,
  accountId: String,
): Long {
  val parts = token.split('.', limit = 3)
  val segment = Regex("[A-Za-z0-9_-]+")
  require(parts.size == 3 && parts.all(segment::matches)) { "Expected a signed ID token" }
  val bytes = Base64.getUrlDecoder().decode(parts[1])
  val claims =
    try {
      Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)).jsonObject
    } catch (_: IllegalArgumentException) {
      throw IllegalArgumentException("Invalid ID token claims")
    }
  val signedIn = claims.num("auth_time")
  require(claims.str("sub") == accountId && signedIn <= System.currentTimeMillis() / 1000) { "Expected a fresh sign-in for this account" }
  return minOf(claims.num("exp"), signedIn + 300) * 1000
}

private suspend fun waitForEnrollment(
  url: HttpUrl,
  session: String,
  deadline: Long,
  request: JsonObject? = null,
): JsonObject {
  while (true) {
    before(deadline)
    val pending = discoveryCall(url, session)
    before(deadline)
    val challenge = pending["request"]?.takeUnless { it == JsonNull }?.jsonObject
    val result = pending["result"]?.takeUnless { it == JsonNull }?.jsonObject
    if (request == null) {
      require(result == null) { "Enrollment ended before proof" }
      if (challenge != null) return challenge
    } else {
      require(challenge == null || challenge == request) { "Changed enrollment request" }
      if (result != null) return result
    }
    delay(1000)
  }
}

private fun enrollmentProof(
  grant: JsonObject,
  device: V2Device,
  kit: String,
  request: JsonObject,
): JsonObject {
  val keys = device.keys
  require(request.size == 15 && grant.all { (key, value) -> request[key] == value } && request.obj("keys") == keys) {
    "Unexpected recovery grant or device"
  }
  require(keys.size == 2 && keys.str("mlDsa87") != grant.str("recoveryKey"))
  raw(keys.str("ed25519"), 32)
  raw(keys.str("mlDsa87"), 2592)
  raw(request.str("challenge"), 32)
  raw(request.str("predecessorDigest"), 32)
  request.num("predecessorRevision")
  request.enrollmentId("operationId")
  val statement =
    buildJsonObject {
      put("v", 2)
      put("kind", "client-recovery-request")
      put("profile", "Ed25519+ML-DSA-87")
      request.forEach { (name, value) -> put(name, value) }
    }
  val payload =
    buildJsonObject {
      put("kind", "client-recovery-enrollment")
      put("profile", "ML-DSA-87")
      put("accountId", grant.str("accountId"))
      put("rootPin", grant.str("rootPin"))
      put("recoveryKey", grant.str("recoveryKey"))
      put("challenge", request.str("challenge"))
      put("requestDigest", enrollmentDigest("client-recovery/request", statement))
    }
  val message = deviceTranscript(keys, grant, "enroll", canonical(payload).encodeToByteArray())
  val seed = recoverySeed(kit, grant)
  val recovery =
    try {
      signMl(seed, "openclaw/client-recovery/enroll/v2\u0000".encodeToByteArray() + message)
    } finally {
      seed.fill(0)
    }
  require(recovery.size == 4627)
  return buildJsonObject {
    put("recovery", b64(recovery))
    put("device", device.sign(message))
  }
}

internal suspend fun enrollV2(
  discovery: String,
  idToken: String,
  target: JsonObject,
  kit: String,
  device: V2Device,
): JsonObject =
  withContext(Dispatchers.IO) {
    val previous = verifyV2Route(target)
    val relayUrl = target.str("relayUrl")
    val grant = target.obj("grant")
    val account = grant.str("accountId")
    val fresh = freshUntil(idToken, account)
    before(fresh)
    val seed = recoverySeed(kit, grant)
    try {
      require(mlPublic(seed) == grant.str("recoveryKey")) { "Wrong recovery kit" }
    } finally {
      seed.fill(0)
    }
    val base = discovery.trimEnd('/').toHttpUrl()
    before(fresh)
    val login = discoveryCall(base.child("v1").child("sessions"), idToken, JsonObject(emptyMap()), 201)
    val session = login.str("session")
    require(login.str("account_id") == account && session.startsWith("ds_")) { "Discovery account mismatch" }
    val url =
      base
        .child("v2")
        .child("claws")
        .child(grant.str("clawId"))
        .child("enroll-requests")
    withTimeout(ENROLLMENT_WINDOW_MS) {
      val deadline = System.currentTimeMillis() + ENROLLMENT_WINDOW_MS
      before(fresh)
      val created = discoveryCall(url, idToken, buildJsonObject { put("keys", device.keys) }, 201)
      val pending = url.child(created.enrollmentId("requestId"))
      val request = waitForEnrollment(pending, session, deadline)
      val expiry = request.num("expiresAtMs")
      require(expiry <= System.currentTimeMillis() + ENROLLMENT_WINDOW_MS) { "Invalid enrollment expiry" }
      val end = minOf(deadline, expiry)
      before(end)
      val proof = enrollmentProof(grant, device, kit, request)
      before(end)
      discoveryCall(pending.child("proof"), session, buildJsonObject { put("proof", proof) }, 204)
      val result = waitForEnrollment(pending, session, end, request)
      require(result["ok"] == JsonPrimitive(true)) { "Enrollment refused" }
      val text = if ("route" in result) result.str("route") else target.str("routeText")
      val dial =
        buildJsonObject {
          put("binding", target.obj("binding"))
          put("grant", grant)
          put("keys", device.keys)
          put("relayUrl", relayUrl)
          put("previousRoute", previous)
          put("routeText", text)
        }
      if (text != previous.str("text")) verifyV2Route(dial)
      dial
    }
  }
