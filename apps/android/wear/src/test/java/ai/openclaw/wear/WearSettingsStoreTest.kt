package ai.openclaw.wear

import ai.openclaw.wear.shared.OperationTimeoutSettings
import ai.openclaw.wear.shared.WearRpcMethod
import android.content.Context
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
class WearSettingsStoreTest {
  @Test
  fun defaultsAreStableWithoutWritingPreferenceRows() {
    val preferences = freshPreferences()

    val settings = WearSettingsStore(preferences).read()

    assertEquals(WearThemeMode.Dark, settings.themeMode)
    assertFalse(settings.autoSpeak)
    assertTrue(preferences.all.isEmpty())
  }

  @Test
  fun oneStoreOwnsThemeAndAutoSpeakAcrossProcessRestart() {
    val preferences = freshPreferences()
    WearSettingsStore(preferences).apply {
      writeThemeMode(WearThemeMode.Light)
      writeAutoSpeak(true)
    }

    val restored = WearSettingsStore(preferences).read()

    assertEquals(WearThemeMode.Light, restored.themeMode)
    assertTrue(restored.autoSpeak)
    assertEquals(setOf("appearance.themeMode", "conversation.autoSpeak"), preferences.all.keys)
  }

  @Test
  fun unknownThemeFallsBackWithoutResettingOtherSettings() {
    val preferences = freshPreferences()
    preferences
      .edit()
      .putString("appearance.themeMode", "future-theme")
      .putBoolean("conversation.autoSpeak", true)
      .commit()

    val restored = WearSettingsStore(preferences).read()

    assertEquals(WearThemeMode.Dark, restored.themeMode)
    assertTrue(restored.autoSpeak)
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun persistedBudgetEndsTheWatchRequestAtItsConfiguredTime() =
    runTest {
      val store = freshPreferences()
      OperationTimeoutSettings.install(store, watch = true)
      val client = WearProxyClient(WearNodeResolver { "phone" }, WearMessageTransport { _, _, _ -> })

      suspend fun assertWait(expected: Long) {
        val started = testScheduler.currentTime
        val error = runCatching { client.request(WearRpcMethod.ProxyStatus, buildJsonObject {}, expectedNodeId = null) }.exceptionOrNull()
        assertEquals("timeout", (error as WearProxyException).code)
        assertEquals(expected, testScheduler.currentTime - started)
      }
      assertWait(10_000)
      for (ms in listOf(125L, 50_000L)) {
        assertTrue(OperationTimeoutSettings.save("""{"watchRpc":$ms}"""))
        OperationTimeoutSettings.install(store, watch = true)
        for (value in listOf("0", "-1", "10.5", "\"12\"", "2147483648")) {
          assertFalse(OperationTimeoutSettings.save("""{"watchRpc":$value}"""))
        }
        assertFalse(OperationTimeoutSettings.save("""{"gatewayConnect":10}"""))
        assertFalse(OperationTimeoutSettings.save("""{"watchNotificationReply":5001}"""))
        assertWait(ms)
      }
      assertTrue(OperationTimeoutSettings.save("{}"))
      assertWait(10_000)
    }

  private fun freshPreferences() =
    RuntimeEnvironment
      .getApplication()
      .getSharedPreferences("wear-settings-${UUID.randomUUID()}", Context.MODE_PRIVATE)
}
