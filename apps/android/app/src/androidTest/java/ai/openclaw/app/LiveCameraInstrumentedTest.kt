package ai.openclaw.app

import ai.openclaw.app.ui.decodeGatewaySetupCode
import ai.openclaw.releasevalidation.ReleaseValidationUi
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Condition
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.json.JSONObject
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@LargeTest
@RunWith(AndroidJUnit4::class)
class LiveCameraInstrumentedTest {
  @Test
  fun isolatedGatewayCameraCall() {
    assumeTrue("Live provider proof requires an explicit host-enabled run", InstrumentationRegistry.getArguments().getString("liveCameraProof") == "true")
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val ui = ReleaseValidationUi(instrumentation)
    val output = File(checkNotNull(context.getExternalFilesDir(null)), "live-camera-proof").apply { mkdirs() }
    var stage = "onboarding"

    fun capture(name: String) {
      ui.device.waitForIdle(2_000)
      assertTrue("Could not capture live camera UI", ui.device.takeScreenshot(File(output, "$name.png")))
    }

    fun observeMedia(name: String) {
      if (InstrumentationRegistry.getArguments().getString("liveCameraStatsHost") != "true") return
      val acknowledgment = File(output, "continue-$name")
      check(!acknowledgment.exists() || acknowledgment.delete()) { "Could not reset media observation" }
      File(output, "stage").writeText(name)
      assertTrue(
        "Host did not finish actual media observation",
        ui.device.wait(Condition<UiDevice, Boolean> { acknowledgment.isFile }, 60_000),
      )
    }
    try {
      ui.launch(MainActivity::class.java.name)
      if (!ui.device.hasObject(By.desc("Start live camera"))) onboard(ui)
      stage = "open-call"
      capture("android-chat-before-camera")
      ui.requireObject(By.desc("Start live camera"), "Live camera action is unavailable").click()
      allowPermission(ui.device)
      ui.requireObject(By.text("Connected · Camera off"), "Live camera did not connect with accepted video", 60_000)
      capture("android-camera-connected-off")
      stage = "share-camera"
      clickControl(ui, "Share camera")
      allowPermission(ui.device)
      ui.requireObject(By.text("Sharing camera · GPT-Live-1.2"), "Live camera capture did not start", 30_000)
      observeMedia("sharing")
      capture("android-camera-sharing")
      stage = "switch-camera"
      clickControl(ui, "Switch camera")
      ui.requireObject(By.desc("Switch camera").enabled(true), "Camera switch did not settle", 30_000)
      ui.requireObject(By.text("Sharing camera · GPT-Live-1.2"), "Switching camera interrupted sharing")
      observeMedia("switched")
      capture("android-camera-switched")
      stage = "stop-camera"
      clickControl(ui, "Stop sharing")
      ui.requireObject(By.text("Connected · Camera off"), "Stopping camera did not preserve the voice call")
      observeMedia("stopped")
      capture("android-camera-stopped-voice-connected")
      stage = "resume-camera"
      clickControl(ui, "Share camera")
      ui.requireObject(By.text("Sharing camera · GPT-Live-1.2"), "Camera sharing did not resume in the same conversation")
      observeMedia("resumed")
      capture("android-camera-resumed")
      clickControl(ui, "Stop sharing")
      ui.requireObject(By.text("Connected · Camera off"), "Voice did not survive resumed camera sharing")
      stage = "end-call"
      clickControl(ui, "End conversation")
      assertTrue("Live camera dialog did not close", ui.device.wait(Until.gone(By.text("Live camera")), 15_000))
      capture("android-chat-after-camera")
      File(output, "result.json").writeText(
        JSONObject()
          .put("status", "passed")
          .put("physicalDevice", false)
          .put("provider", "openai")
          .put("model", "gpt-live-1.2")
          .toString(),
      )
    } catch (failure: Throwable) {
      capture("android-camera-blocked")
      File(output, "result.json").writeText(
        JSONObject()
          .put("status", "blocked")
          .put("stage", stage)
          .put("physicalDevice", false)
          .toString(),
      )
      throw failure
    }
  }

  private fun onboard(ui: ReleaseValidationUi) {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    repeat(12) {
      val action =
        ui.device.wait(
          Condition<UiDevice, String?> { device ->
            when {
              device.hasObject(By.desc("Start live camera")) -> "done"
              device.hasObject(By.text("Overview")) && canClick(device, "Chat") -> "Chat"
              canClick(device, "Use setup code") -> "Use setup code"
              device.hasObject(By.text("Connect to this Gateway?")) -> "Connect"
              device.hasObject(By.text("Trust").enabled(true)) -> "Trust"
              device.hasObject(By.text("Approve access and continue").enabled(true)) -> "Approve access and continue"
              canClick(device, "Enter setup code") -> "Enter setup code"
              canClick(device, "Scan QR or setup code") -> "Scan QR or setup code"
              device.hasObject(By.text("Continue").enabled(true)) -> "Continue"
              else -> null
            }
          },
          30_000,
        )
      checkNotNull(action) { "Gateway onboarding did not expose its next native action" }
      if (action == "done") return
      if (action == "Use setup code") {
        val code = File(context.filesDir, "live-camera-setup-code").readText().trim()
        assertNotNull("Host must provide a valid private setup code", decodeGatewaySetupCode(code))
        ui.requireObject(By.clazz("android.widget.EditText"), "Setup code field is unavailable").text = code
        clickText(ui, action)
        val accepted =
          ui.device.wait(
            Condition<UiDevice, Boolean?> { device ->
              when {
                device.hasObject(By.text("Connect to this Gateway?")) -> true
                device.hasObject(By.text("Setup code was not accepted")) -> false
                else -> null
              }
            },
            15_000,
          )
        assertTrue("Native setup code entry was rejected before connection review", accepted == true)
      } else {
        clickText(ui, action)
      }
    }
    error("Gateway onboarding exceeded its expected native steps")
  }

  private fun clickControl(
    ui: ReleaseValidationUi,
    label: String,
  ) {
    ui.requireObject(By.desc(label).enabled(true), "Live camera control was not available").click()
  }

  private fun allowPermission(device: UiDevice) {
    val permission = By.res("com.android.permissioncontroller", "permission_allow_foreground_only_button")
    device.wait(Until.findObject(permission), 5_000)?.click()
  }

  private fun clickText(
    ui: ReleaseValidationUi,
    text: String,
  ) {
    ui.requireObject(By.text(text), "Native action was not available").click()
  }

  private fun canClick(
    device: UiDevice,
    text: String,
  ): Boolean =
    device.findObjects(By.text(text)).any { item ->
      generateSequence(item.accessibilityNodeInfo) { it.parent }
        .take(8)
        .any { it.isEnabled && it.isVisibleToUser && it.isClickable }
    }
}
