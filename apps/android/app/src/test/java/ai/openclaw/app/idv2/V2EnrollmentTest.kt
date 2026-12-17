package ai.openclaw.app.idv2

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class V2EnrollmentTest {
  private val pin = "Cg5BkwSqi4z_iWYuAolaIJ3CwpRC9XxQq9w2aVvQuPg"
  private val bindingDigest = "MlVlZdaHwBOP2HjISizLCblacuoZJmJtgLFNilI_ycg"
  private val firstDigest = "u8ZTxmMUyRK01Sg9uqjwshqhyvlBUHNRiSErjDt5DRU"
  private val endpoint = "iroh:" + "ab".repeat(32)
  private val gateway = ByteArray(32) { 2 }
  private val binding =
    buildJsonObject {
      put("v", 2)
      put("kind", "claw-binding")
      put("profile", "ML-DSA-87")
      put("accountId", "owner")
      put("clawId", "claw")
      put("generation", "generation")
      put("role", "owner")
      put("rootPin", pin)
      put("hostname", "example.test")
      put("ownerKey", mlPublic(ByteArray(32) { 1 }))
      put("gatewayKey", mlPublic(gateway))
      put("revision", 0)
      put("keyRevision", 0)
      put("predecessorDigest", JsonNull)
      put("grantDigest", b64(ByteArray(32) { 3 }))
    }
  private val identity =
    buildJsonObject {
      put("accountId", "member")
      put("clawId", "claw")
      put("generation", "generation")
      put("role", "member")
      put("rootPin", pin)
    }
  private val kit =
    run {
      val body =
        buildJsonObject {
          identity.forEach { (key, value) -> put(key, value) }
          put("v", 2)
          put("kind", "client-recovery")
          put("secret", b64(ByteArray(32) { 4 }))
        }
      canonical(body.with("checksum", JsonPrimitive(b64(sha256(canonical(body).encodeToByteArray())))))
    }
  private val grant =
    buildJsonObject {
      identity.forEach { (key, value) -> put(key, value) }
      put("grantId", "grant")
      put("bindingDigest", bindingDigest)
      put("scopeDigest", b64(ByteArray(32) { 5 }))
      put("recoveryKey", mlPublic(recoverySeed(kit, identity)))
    }
  private val device =
    object : V2Device {
      private val ed = Ed25519PrivateKeyParameters(ByteArray(32) { 6 }, 0)
      private val ml = ByteArray(32) { 7 }
      override val keys =
        buildJsonObject {
          put("ed25519", b64(ed.generatePublicKey().encoded))
          put("mlDsa87", mlPublic(ml))
        }

      override fun sign(message: ByteArray): JsonObject {
        val signer = Ed25519Signer()
        signer.init(true, ed)
        signer.update(message, 0, message.size)
        return buildJsonObject {
          put("ed25519", b64(signer.generateSignature()))
          put("mlDsa87", b64(signMl(ml, message)))
        }
      }
    }

  private fun JsonObject.with(
    name: String,
    value: JsonElement,
  ) = JsonObject(this + (name to value))

  private fun signedRoute(
    revision: Int = 0,
    previous: String? = null,
  ): String {
    val body =
      buildJsonObject {
        put("v", 2)
        put("kind", "discovery-route")
        put("profile", "ML-DSA-87")
        put("serverKey", endpoint)
        put("bindingDigest", bindingDigest)
        put("revision", revision)
        put("predecessorDigest", JsonPrimitive(previous))
      }
    val signature = signMl(gateway, "openclaw/discovery-route/v2\u0000${canonical(body)}".encodeToByteArray())
    return canonical(body.with("signature", JsonPrimitive(b64(signature))))
  }

  private val target =
    buildJsonObject {
      put("binding", binding)
      put("grant", grant)
      put("relayUrl", "https://relay.example.test")
      put("routeText", signedRoute())
      put("previousRoute", JsonNull)
    }

  @Test
  fun signedRouteResumesOnlyAtItsExactCheckpoint() {
    val first = verifyV2Route(target)
    assertEquals(firstDigest, first.obj("checkpoint").str("routeDigest"))
    val saved = target.with("previousRoute", first)
    assertEquals(first, verifyV2Route(saved))
    val badCheckpoint = first.obj("checkpoint").with("revision", JsonPrimitive(1))
    assertThrows(IllegalArgumentException::class.java) {
      verifyV2Route(saved.with("previousRoute", first.with("checkpoint", badCheckpoint)))
    }
    assertThrows(IllegalArgumentException::class.java) {
      verifyV2Route(saved.with("routeText", JsonPrimitive(signedRoute(2, firstDigest))))
    }
    assertThrows(IllegalArgumentException::class.java) {
      verifyV2Route(target.with("routeText", JsonPrimitive(target.str("routeText").replace(endpoint, "iroh:" + "cd".repeat(32)))))
    }
    assertThrows(IllegalArgumentException::class.java) {
      verifyV2Route(target.with("grant", grant.with("role", JsonPrimitive("owner"))))
    }
  }

  private val now = System.currentTimeMillis()
  private val challenge =
    buildJsonObject {
      grant.forEach { (key, value) -> put(key, value) }
      put("keys", device.keys)
      put("challenge", b64(ByteArray(32) { 8 }))
      put("operationId", "operation")
      put("predecessorDigest", b64(ByteArray(32) { 9 }))
      put("predecessorRevision", 1)
      put("expiresAtMs", now + 90_000)
    }

  private fun token(authTime: Long = now / 1000): String {
    val claims = """{"auth_time":$authTime,"exp":${now / 1000 + 600},"sub":"member"}"""
    return "header.${b64(claims.encodeToByteArray())}.signature"
  }

  private fun MockWebServer.beginEnrollment(request: JsonObject = challenge) {
    enqueue(MockResponse().setResponseCode(201).setBody("""{"session":"ds_test","account_id":"member"}"""))
    enqueue(MockResponse().setResponseCode(201).setBody("""{"requestId":"pending"}"""))
    enqueue(MockResponse().setBody("""{"request":$request}"""))
  }

  private fun MockWebServer.enroll(idToken: String = token()) = runBlocking { enrollV2(url("/").toString(), idToken, target, kit, device) }

  @Test
  fun enrollsAgainstTheApprovedGrantAndVerifiesTheSuccessor() {
    MockWebServer().use { server ->
      server.beginEnrollment()
      server.enqueue(MockResponse().setResponseCode(204))
      val next = signedRoute(1, firstDigest)
      server.enqueue(MockResponse().setBody("""{"request":$challenge,"result":{"ok":true,"route":${JsonPrimitive(next)}}}"""))
      val dial = server.enroll()
      assertEquals(verifyV2Route(target), dial.obj("previousRoute"))
      assertEquals(1L, verifyV2Route(dial).obj("checkpoint").num("revision"))
      assertEquals(grant, dial.obj("grant"))
      assertEquals(device.keys, dial.obj("keys"))
      assertEquals(5, server.requestCount)
      val calls = List(5) { server.takeRequest() }
      val path = "/v2/claws/claw/enroll-requests"
      assertEquals(listOf("/v1/sessions", path, "$path/pending", "$path/pending/proof", "$path/pending"), calls.map { it.path })
      assertEquals(listOf("POST", "POST", "GET", "POST", "GET"), calls.map { it.method })
      calls.forEachIndexed { index, call ->
        assertEquals(if (index < 2) "Bearer ${token()}" else "Bearer ds_test", call.getHeader("Authorization"))
        assertFalse(
          call.body
            .clone()
            .readUtf8()
            .contains(parseObject(kit).str("secret")),
        )
      }
      val proof = parseObject(calls[3].body.readUtf8()).obj("proof")
      val statement =
        challenge
          .with("v", JsonPrimitive(2))
          .with("kind", JsonPrimitive("client-recovery-request"))
          .with("profile", JsonPrimitive("Ed25519+ML-DSA-87"))
      val digest = b64(sha256("openclaw/client-recovery/request/v2\u0000${canonical(statement)}".encodeToByteArray()))
      val payload =
        buildJsonObject {
          put("kind", "client-recovery-enrollment")
          put("profile", "ML-DSA-87")
          put("accountId", "member")
          put("rootPin", pin)
          put("recoveryKey", grant.str("recoveryKey"))
          put("challenge", challenge.str("challenge"))
          put("requestDigest", digest)
        }
      val bytes = deviceTranscript(device.keys, grant, "enroll", canonical(payload).encodeToByteArray())
      val recoveryBytes = "openclaw/client-recovery/enroll/v2\u0000".encodeToByteArray() + bytes
      assertTrue(verifyMl(grant.str("recoveryKey"), recoveryBytes, raw(proof.str("recovery"), 4627)))
      assertTrue(verifyMl(device.keys.str("mlDsa87"), bytes, raw(proof.obj("device").str("mlDsa87"), 4627)))
      assertEquals(device.sign(bytes).str("ed25519"), proof.obj("device").str("ed25519"))
    }
  }

  @Test
  fun refusesChangedRequestDeniedResultOrForgedSuccessor() {
    val changed = challenge.with("operationId", JsonPrimitive("different"))
    val forged = signedRoute(1, firstDigest).replace(endpoint, "iroh:" + "ef".repeat(32))
    val responses =
      listOf(
        """{"request":$changed,"result":{"ok":true}}""",
        """{"result":{"ok":false}}""",
        """{"result":{"ok":true,"route":${JsonPrimitive(forged)}}}""",
      )
    MockWebServer().use { server ->
      for (response in responses) {
        server.beginEnrollment()
        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(MockResponse().setBody(response))
        assertThrows(IllegalArgumentException::class.java) { server.enroll() }
      }
      assertEquals(15, server.requestCount)
    }
  }

  @Test
  fun stopsBeforeProofOnStaleSignInWrongAccountOrChangedGrant() {
    MockWebServer().use { server ->
      assertThrows(IllegalArgumentException::class.java) { server.enroll(token(now / 1000 - 301)) }
      assertEquals(0, server.requestCount)
      server.enqueue(MockResponse().setResponseCode(201).setBody("""{"session":"ds_test","account_id":"other"}"""))
      assertThrows(IllegalArgumentException::class.java) { server.enroll() }
      assertEquals(1, server.requestCount)
      server.beginEnrollment(challenge.with("scopeDigest", JsonPrimitive(firstDigest)))
      assertThrows(IllegalArgumentException::class.java) { server.enroll() }
      assertEquals(4, server.requestCount)
      server.beginEnrollment(challenge.with("expiresAtMs", JsonPrimitive(now - 1)))
      assertThrows(IllegalArgumentException::class.java) { server.enroll() }
      assertEquals(7, server.requestCount)
    }
  }
}
