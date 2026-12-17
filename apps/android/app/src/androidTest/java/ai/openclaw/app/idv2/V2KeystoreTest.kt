package ai.openclaw.app.idv2

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class V2KeystoreTest {
  @Test
  fun restoresBothEnrolledKeysAndDoesNotReplaceAMissingKeystoreEntry() {
    val device = V2Keystore.create()
    val record =
      try {
        device.use { parseObject(it.record(buildJsonObject { put("keys", it.keys) })) }.also { saved ->
          V2Keystore.restore(saved).use { restored ->
            assertEquals(device.keys, restored.keys)
            val message = randomSeed()
            val proof = restored.sign(message)
            assertEquals(64, raw(proof.str("ed25519"), 64).size)
            assertTrue(verifyMl(device.keys.str("mlDsa87"), message, raw(proof.str("mlDsa87"), 4627)))
          }
        }
      } finally {
        V2Keystore.delete(device.alias)
      }
    assertTrue(runCatching { V2Keystore.restore(record).close() }.isFailure)
  }
}
