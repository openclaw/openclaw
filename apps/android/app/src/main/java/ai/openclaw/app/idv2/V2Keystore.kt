package ai.openclaw.app.idv2

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo
import java.io.Closeable
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID

private const val STORE = "AndroidKeyStore"
private const val PREFIX = "openclaw.id.v2."

internal fun randomSeed(): ByteArray = ByteArray(32).also(SecureRandom()::nextBytes)

internal class V2Keystore private constructor(
  val alias: String,
  private val seed: ByteArray,
) : V2Device,
  Closeable {
  private val store = KeyStore.getInstance(STORE).apply { load(null) }
  private val ed = store.getKey(alias, null) as PrivateKey
  private val public = checkNotNull(store.getCertificate(alias)).publicKey
  override val keys =
    buildJsonObject {
      val info = SubjectPublicKeyInfo.getInstance(public.encoded)
      check(ed.encoded == null && info.algorithm.algorithm.id == "1.3.101.112")
      put("ed25519", b64(info.publicKeyData.octets.also { check(it.size == 32) }))
      put("mlDsa87", mlPublic(seed))
    }

  override fun sign(message: ByteArray): JsonObject {
    val signature =
      Signature.getInstance("Ed25519").run {
        initSign(ed)
        update(message)
        sign()
      }
    val pq = signMl(seed, message)
    return buildJsonObject {
      put("ed25519", b64(signature.also { check(it.size == 64) }))
      put("mlDsa87", b64(pq.also { check(it.size == 4627) }))
    }
  }

  private fun selfTest() {
    val challenge = randomSeed()
    val proof = sign(challenge)
    val valid =
      Signature.getInstance("Ed25519").run {
        initVerify(public)
        update(challenge)
        verify(raw(proof.str("ed25519"), 64))
      }
    check(valid && verifyMl(keys.str("mlDsa87"), challenge, raw(proof.str("mlDsa87"), 4627)))
  }

  fun record(dial: JsonObject): String {
    require(dial.obj("keys") == keys)
    return canonical(
      buildJsonObject {
        put("alias", alias)
        put("seed", b64(seed))
        put("dial", dial)
      },
    )
  }

  override fun close() = seed.fill(0)

  companion object {
    fun create(): V2Keystore {
      val alias = PREFIX + UUID.randomUUID()
      val parameters =
        KeyGenParameterSpec
          .Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
          .setAlgorithmParameterSpec(ECGenParameterSpec("ed25519"))
          .setDigests(KeyProperties.DIGEST_NONE)
          .build()
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).apply {
        initialize(parameters)
        generateKeyPair()
      }
      try {
        return load(alias, randomSeed(), null)
      } catch (failure: Throwable) {
        delete(alias)
        throw failure
      }
    }

    fun restore(record: JsonObject): V2Keystore = load(record.str("alias"), raw(record.str("seed"), 32), record.obj("dial").obj("keys"))

    private fun load(
      alias: String,
      seed: ByteArray,
      approved: JsonObject?,
    ): V2Keystore {
      try {
        require(alias.startsWith(PREFIX))
        return V2Keystore(alias, seed).also {
          require(approved == null || it.keys == approved)
          it.selfTest()
        }
      } catch (failure: Throwable) {
        seed.fill(0)
        throw failure
      }
    }

    fun delete(alias: String) {
      require(alias.startsWith(PREFIX))
      KeyStore.getInstance(STORE).apply { load(null) }.deleteEntry(alias)
    }
  }
}
