package ai.openclaw.app.ui

import ai.openclaw.app.MainActivity
import ai.openclaw.app.ProviderAuthController
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.activity.compose.setContent
import androidx.lifecycle.lifecycleScope
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL

@RunWith(AndroidJUnit4::class)
class ProviderSignInBrowserTest {
  @Test
  fun browserBackAndDeniedConsentKeepTheSignInStepUsable() {
    val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
    val base = "http://127.0.0.1:$port"
    val page = "$base/sign-in?redirect_uri=$base/oauth2callback&state=current"
    val step = """{"id":"paste","type":"text","executor":"client","message":"Paste the address","externalUrl":"$page"}"""
    val denial = "Sign-in was not allowed. Go back to the sign-in page and allow access."
    val lease =
      GatewaySession.RequestLease("fixture", requestImpl = { method, _, _, enqueue ->
        enqueue {}
        when (method) {
          "models.authStatus" -> """{"providers":[],"providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"google/google-ai-ultra","label":"Browser sign-in"}]}]}"""
          "models.authLogin" -> """{"done":false,"status":"running","step":$step}"""
          "wizard.next" -> """{"done":false,"status":"running","step":$step,"error":"$denial"}"""
          "wizard.cancel" -> """{"done":true,"status":"cancelled"}"""
          else -> error("Unexpected sign-in request: $method")
        }
      })

    fun response(path: String = "/favicon.ico"): Int {
      val connection = URL("$base$path").openConnection() as HttpURLConnection
      return try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 3000
        connection.readTimeout = 3000
        connection.responseCode
      } finally {
        connection.disconnect()
      }
    }
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      scenario.onActivity { activity ->
        val controller = ProviderAuthController(activity.lifecycleScope, lease, "fixture", Json) {}
        activity.setContent { ClawDesignTheme { ProviderSignInDialog(controller) {} } }
      }
      checkNotNull(device.wait(Until.findObject(By.text("Browser sign-in")), 5000)).click()
      val open = By.text("Open sign-in page")
      val button = checkNotNull(device.wait(Until.findObject(open), 5000))
      val fallback = checkNotNull(device.findObject(By.text("If sign-in doesn’t finish, paste the address from your browser.")))
      assertTrue(button.visibleBounds.centerY() < fallback.visibleBounds.centerY())
      button.click()
      assertTrue(device.wait(Until.gone(open), 5000))
      assertEquals(404, response())
      device.pressBack()
      assertTrue(device.wait(Until.hasObject(open), 5000))
      assertNotNull(device.findObject(By.clazz("android.widget.EditText")))
      assertThrows(ConnectException::class.java) { response() }

      checkNotNull(device.findObject(open)).click()
      assertTrue(device.wait(Until.gone(open), 5000))
      assertTrue(response("/oauth2callback?error=access_denied&state=current") in setOf(200, 302))
      device.pressBack()
      assertTrue(device.wait(Until.hasObject(By.text(denial)), 5000))
      assertNotNull(device.findObject(open))
    }
  }
}
