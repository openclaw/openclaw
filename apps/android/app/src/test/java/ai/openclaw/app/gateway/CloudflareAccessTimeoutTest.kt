package ai.openclaw.app.gateway

import ai.openclaw.wear.shared.OperationTimeout
import ai.openclaw.wear.shared.OperationTimeoutSettings
import android.content.Context
import kotlinx.coroutines.runBlocking
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], shadows = [AccessCallShadow::class], instrumentedPackages = ["okhttp3"])
class CloudflareAccessTimeoutTest {
  @Test
  fun savedReadBudgetOverridesOnlyTheReadAtCallCreation() {
    val store = RuntimeEnvironment.getApplication().getSharedPreferences("access-timeouts", Context.MODE_PRIVATE)
    OperationTimeoutSettings.install(store, watch = false)

    fun checkCall(
      operation: OperationTimeout?,
      callMs: Long,
      readMs: Int,
    ) {
      val request =
        Request
          .Builder()
          .url("https://gateway.example.test")
          .tag(OperationTimeout::class.java, operation)
          .build()
      val transport =
        assertThrows(AccessCallCaptured::class.java) {
          runBlocking { CloudflareAccessClient.send(request, 0, timeoutMs = callMs) }
        }.client
      assertEquals(readMs, transport.readTimeoutMillis)
      assertEquals(callMs.toInt(), transport.callTimeoutMillis)
    }

    try {
      checkCall(null, 15_000, 15_000)
      checkCall(OperationTimeout.AccessTransferPoll, 60_000, 60_000)
      assertTrue(OperationTimeoutSettings.save("""{"httpRead":5000}"""))
      checkCall(OperationTimeout.AccessTransferPoll, 60_000, 5_000)
      assertTrue(OperationTimeoutSettings.save("""{"httpRead":90000}"""))
      checkCall(null, 750, 90_000)
      assertTrue(OperationTimeoutSettings.save("{}"))
      checkCall(OperationTimeout.AccessTransferPoll, 450, 450)
    } finally {
      OperationTimeoutSettings.save("{}")
    }
  }
}

class AccessCallCaptured(
  val client: OkHttpClient,
) : RuntimeException()

@Implements(OkHttpClient::class, isInAndroidSdk = false)
class AccessCallShadow {
  @RealObject private lateinit var client: OkHttpClient

  @Implementation
  @Suppress("UNUSED_PARAMETER")
  fun newCall(request: Request): Call = throw AccessCallCaptured(client)
}
