package ai.openclaw.app.ui

import ai.openclaw.app.GatewayControlPage
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

class DashboardDownloadTest {
  @Test
  fun detachedBlobDownloadOpensSaveDialogEvenWhenUrlIsRevokedImmediately() {
    val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    val html =
      """
      <meta name="viewport" content="width=device-width">
      <button style="margin: 100px 30px; padding: 12px" onclick="downloadFile()">Download</button>
      <script>
        function downloadFile() {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob(['report']));
          link.download = 'Report.pdf';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 0);
        }
      </script>
      """.trimIndent()
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody(html))
      server.enqueue(MockResponse().setResponseCode(204))
      server.start(InetAddress.getByName("127.0.0.1"), 0)
      val page = GatewayControlPage("http://127.0.0.1:${server.port}/control", null)
      ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
        scenario.onActivity { activity ->
          activity.setContent { ControlUiWebView(page, "${page.baseUrl}/dashboard/main") }
        }
        checkNotNull(device.wait(Until.findObject(By.text("Download")), 10000)).click()
        assertTrue("No save dialog for the blob", device.wait(Until.hasObject(By.text("Report.pdf")), 5000))
        device.pressBack()
      }
    }
  }
}
