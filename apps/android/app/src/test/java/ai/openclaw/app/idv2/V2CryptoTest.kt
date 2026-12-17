package ai.openclaw.app.idv2

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.math.ec.rfc8032.Ed25519
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class V2CryptoTest {
  private fun fixture(name: String): JsonObject {
    val file =
      generateSequence(File("").absoluteFile) { it.parentFile }
        .map { File(it, "packages/openclaw-id-protocol/fixtures/v2/$name.json") }
        .first { it.isFile }
    return Json.parseToJsonElement(file.readText()).jsonObject
  }

  private fun JsonObject.fields(vararg names: String) = names.associateWith { getValue(it) }

  private fun message(
    domain: String,
    body: JsonObject,
  ) = "openclaw/$domain/v2\u0000${canonical(body)}".encodeToByteArray()

  private fun keyId(
    purpose: String,
    key: String,
  ): String {
    val body =
      buildJsonObject {
        put("profile", "ML-DSA-87")
        put("purpose", purpose)
        put("publicKey", key)
      }
    return b64(sha256(message("key-id", body)))
  }

  @Test
  fun canonicalizesUtf16KeysEscapesAndEcmaNumbers() {
    val input = Json.parseToJsonElement("""{"דּ":3,"😀":5,"\r":2,"1":4,"€":1,"ö":7,"\u0080":6}""")
    assertEquals("""{"\r":2,"1":4,"${'\u0080'}":6,"ö":7,"€":1,"😀":5,"דּ":3}""", canonical(input))
    assertEquals(""""\u0000\b\t\n\u000b\f\r\u001f/\\\""""", canonical(JsonPrimitive("\u0000\b\t\n\u000b\u000c\r\u001f/\\\"")))
    val numbers = Json.parseToJsonElement("[-0,1e21,1e20,1e-6,1e-7,0.1,333333333.33333329,4.50,5e-324,1e23]")
    assertEquals("[0,1e+21,100000000000000000000,0.000001,1e-7,0.1,333333333.3333333,4.5,5e-324,1e+23]", canonical(numbers))
    assertThrows(IllegalArgumentException::class.java) { canonical(JsonPrimitive(Double.NaN)) }
    assertThrows(IllegalArgumentException::class.java) { canonical(JsonPrimitive("\ud800")) }
  }

  @Test
  fun requiresCompactObjectsWithoutDuplicateOrMalformedFields() {
    val text = """{"z":false,"a":[{"a":null},"a",1]}"""
    assertEquals(Json.parseToJsonElement(text), parseObject(text))
    val deep = "[".repeat(100) + "]".repeat(100)
    assertThrows(IllegalArgumentException::class.java) { parseObject("{\"deep\":$deep}") }
    for (bad in listOf("[]", "$text\n", "{ }", """{"a":1,"a":2}""", """{"a":[{"z":1,"\u007a":1}]}""", """{"a":NaN}""", """{"\udfff":0}""")) {
      assertThrows(IllegalArgumentException::class.java) { parseObject(bad) }
    }
  }

  @Test
  fun requiresCanonicalUnpaddedBase64urlAndExactLengths() {
    assertEquals("_w", b64(raw("_w", 1)))
    for (bad in listOf("_x", "_w==", "/w", "_w\n", "_", "_wA")) {
      assertThrows(IllegalArgumentException::class.java) { raw(bad, 1) }
    }
    assertThrows(IllegalArgumentException::class.java) { mlPublic(ByteArray(31)) }
    assertThrows(IllegalArgumentException::class.java) { signMl(ByteArray(33), byteArrayOf()) }
  }

  @Test
  fun derivesOwnerRecoveryKeyAndHashesOwnershipChallenge() {
    val vector = fixture("ownership")
    val challenge = vector.obj("challenge")
    val seed = recoverySeed(vector.str("kit"), challenge)
    assertEquals(vector.str("recoveryKeyId"), keyId("client-recovery", mlPublic(seed)))
    val body =
      buildJsonObject {
        put("v", 2)
        put("profile", "ML-DSA-87")
        challenge.forEach { (name, value) -> put(name, value) }
      }
    assertEquals(vector.str("transcriptSha256"), b64(sha256(message("ownership-proof", body))))
  }

  @Test
  fun rejectsNoncanonicalKitsAndMismatchedGrantContext() {
    val vector = fixture("ownership")
    val grant = vector.obj("challenge")
    val kit = vector.str("kit")
    for (name in listOf("accountId", "clawId", "generation", "role", "rootPin")) {
      val changed = JsonObject(grant + (name to JsonPrimitive(if (name == "role") "member" else "other")))
      assertThrows(IllegalArgumentException::class.java) { recoverySeed(kit, changed) }
    }
    val invalid = listOf("$kit\n", kit.replaceFirst("{", "{\"extra\":1,"), kit.replace("\"v\":2", "\"v\":1"), kit.replace("AAECAw", "BAECAw"))
    for (bad in invalid) {
      assertThrows(IllegalArgumentException::class.java) { recoverySeed(bad, grant) }
    }
  }

  @Test
  fun verifiesHybridDeviceAndRecoverySignaturesAndSeededSigning() {
    val vector = fixture("client-recovery")
    val expected = vector.obj("expected")
    val keys = vector.obj("keys")
    val proof = vector.obj("proof")
    val device = proof.obj("device")
    val payload =
      buildJsonObject {
        put("kind", "client-recovery-enrollment")
        put("profile", "ML-DSA-87")
        expected.fields("accountId", "rootPin", "recoveryKey", "challenge", "requestDigest").forEach { (k, v) -> put(k, v) }
      }
    val transcript = deviceTranscript(keys, expected, "enroll", canonical(payload).encodeToByteArray())
    assertEquals(vector.str("deviceSha256"), b64(sha256(transcript)))
    val ed = Ed25519PublicKeyParameters(raw(keys.str("ed25519"), 32))
    assertTrue(ed.verify(Ed25519.Algorithm.Ed25519, null, transcript, 0, transcript.size, raw(device.str("ed25519"), 64), 0))
    assertEquals(keys.str("mlDsa87"), mlPublic(ByteArray(32) { 3 }))
    assertTrue(verifyMl(keys.str("mlDsa87"), transcript, raw(device.str("mlDsa87"), 4627)))

    val recovery = "openclaw/client-recovery/enroll/v2\u0000".encodeToByteArray() + transcript
    assertEquals(vector.str("recoverySha256"), b64(sha256(recovery)))
    val kit =
      """{"accountId":"acct-a","checksum":"0yFBLOFfLWr_5hN5li8zuFMRL09wfR2Qa7N-4ZZ_Vm4","clawId":"claw-a","generation":"g1","kind":"client-recovery","role":"member","rootPin":"pin-a","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}"""
    val seed = recoverySeed(kit, expected)
    val original = seed.copyOf()
    val key = expected.str("recoveryKey")
    assertEquals(key, mlPublic(seed))
    assertTrue(seed.contentEquals(original))
    val signature = raw(proof.str("recovery"), 4627)
    assertTrue(verifyMl(key, recovery, signature))
    assertTrue(verifyMl(key, recovery, signMl(seed, recovery)))
    assertTrue(seed.contentEquals(original))
    assertFalse(verifyMl(key, transcript, signature))
    assertFalse(verifyMl(keys.str("mlDsa87"), recovery, signature))
    assertFalse(verifyMl("bad", recovery, signature))
    assertFalse(verifyMl(key, recovery, signature.copyOf(4626)))
  }

  @Test
  fun verifiesSetupReceiptGrantPublicationAndLostHostUnlink() {
    val vector = fixture("grant-publication")
    val request = vector.obj("request")
    val receipt = parseObject(vector.str("receipt"))
    val binding = receipt.obj("binding")
    val checkpoint = vector.obj("checkpoint")
    val digest = b64(sha256(message("claw-binding", binding)))
    assertEquals(checkpoint.str("bindingDigest"), digest)
    val owner = request.str("ownerKey")
    val gateway = request.str("gatewayKey")
    assertEquals(gateway, mlPublic(ByteArray(32) { 1 }))
    assertEquals(owner, mlPublic(ByteArray(32) { 2 }))
    assertEquals(request.str("grantDigest"), binding.str("grantDigest"))
    assertEquals(binding.str("grantDigest"), checkpoint.str("grantDigest"))
    assertEquals(owner, binding.str("ownerKey"))
    assertEquals(gateway, binding.str("gatewayKey"))
    request.obj("initial").forEach { (k, v) -> assertEquals(v, binding[k]) }

    fun statement(
      intent: String,
      source: JsonObject,
      isGateway: Boolean = false,
    ) = buildJsonObject {
      put("v", 2)
      put("profile", "ML-DSA-87")
      put("intent", intent)
      put("bindingDigest", digest)
      put("audience", source.str("audience"))
      put("challenge", source.str("challenge"))
      if (isGateway) {
        put("role", "gateway")
      } else {
        put("ownerKeyId", keyId("ownership", owner))
        binding.fields("role", "clawId", "accountId", "generation", "rootPin", "keyRevision").forEach { (k, v) -> put(k, v) }
      }
    }
    val ownership = message("ownership-proof", statement("establish-binding", request))
    val gatewayProof = message("gateway-binding", statement("establish-binding", request, isGateway = true))
    assertTrue(verifyMl(owner, ownership, raw(receipt.str("owner"), 4627)))
    assertTrue(verifyMl(gateway, gatewayProof, raw(receipt.str("gateway"), 4627)))

    val publication = parseObject(vector.str("publication"))
    val published = message("grant-publication", JsonObject(publication - "signature"))
    assertEquals(checkpoint.str("publicationDigest"), b64(sha256(published)))
    assertEquals(checkpoint - "publicationDigest", publication.fields("bindingDigest", "grantDigest", "membershipRevision", "issuedAtMs"))
    assertTrue(verifyMl(gateway, published, raw(publication.str("signature"), 4627)))

    val unlink = fixture("lost-host-unlink")
    val transcript = message("ownership-proof", statement("unlink-lost-host", unlink))
    assertEquals(unlink.str("transcriptSha256"), b64(sha256(transcript)))
    assertTrue(verifyMl(owner, transcript, raw(unlink.str("signature"), 4627)))
  }
}
