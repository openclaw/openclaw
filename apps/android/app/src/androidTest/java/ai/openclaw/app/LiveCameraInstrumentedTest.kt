package ai.openclaw.app

import ai.openclaw.releasevalidation.ReleaseValidationUi
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Condition
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.URI

@LargeTest
@RunWith(AndroidJUnit4::class)
class LiveCameraInstrumentedTest {
  @Test
  fun isolatedGatewayCameraCall() {
    assumeTrue("Live provider proof requires an explicit host-enabled run", InstrumentationRegistry.getArguments().getString("liveCameraProof") == "true")
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    check(Build.HARDWARE in setOf("ranchu", "goldfish")) { "Live camera proof requires an emulator" }
    val expectedGateway = URI(checkNotNull(InstrumentationRegistry.getArguments().getString("liveCameraExpectedGateway")))
    check(expectedGateway.scheme == "wss" && expectedGateway.host == "10.0.2.2" && expectedGateway.port > 0 && expectedGateway.userInfo == null && expectedGateway.path.isNullOrEmpty()) { "Use the isolated host Gateway on the emulator loopback route" }
    val expectedCallKey = checkNotNull(InstrumentationRegistry.getArguments().getString("liveCameraExpectedCallKey"))
    val context = instrumentation.targetContext
    val app = context.applicationContext as NodeApp
    val ui = ReleaseValidationUi(instrumentation)
    val output = File(checkNotNull(context.getExternalFilesDir(null)), "live-camera-proof").apply { mkdirs() }
    var stage = "qualification"
    var qualified = false

    fun qualify() {
      val runtime = checkNotNull(app.peekRuntime()) { "Manually pair the emulator before running live proof" }
      val target = runtime.chat.selectedTalkTarget()
      val endpoint =
        checkNotNull(
          app.prefs.gatewayRegistry.entries.value
            .singleOrNull { it.stableId == target.gatewayId },
        ) { "Manually pair the emulator before live proof" }
      check(runtime.gatewayConnectionDisplay.value.isConnected && app.prefs.gatewayRegistry.activeStableId.value == target.gatewayId && endpoint.host == expectedGateway.host && endpoint.port == expectedGateway.port && endpoint.tls && endpoint.contextPath.isEmpty()) { "The selected Gateway is not the expected isolated test Gateway" }
      check(target.callKey == expectedCallKey) { "Select the expected test conversation before running live proof" }
    }

    fun capture(name: String) {
      qualify()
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
      assertTrue(
        "Manually pair the emulator before live proof",
        ui.device.wait(
          Condition<UiDevice, Boolean> {
            app
              .peekRuntime()
              ?.gatewayConnectionDisplay
              ?.value
              ?.isConnected == true
          },
          30_000,
        ),
      )
      qualify()
      if (!ui.device.hasObject(By.desc("Start voice conversation"))) clickText(ui, "Chat")
      ui.requireObject(By.desc("Start voice conversation"), "Open the prequalified test conversation")
      qualify()
      qualified = true
      stage = "open-call"
      assertTrue("Camera action must stay inside the call", !ui.device.hasObject(By.desc("Start live camera")))
      capture("android-talk-idle-chat")
      ui.requireObject(By.desc("Start voice conversation"), "Talk action is unavailable").click()
      allowPermission(ui.device)
      ui.requireObject(By.text("Connected · Camera off"), "Live camera did not connect with accepted video", 60_000)
      ui.requireObject(By.text("Voice call"), "Talk did not open a voice call")
      capture("android-talk-call-camera-off")
      stage = "share-camera"
      shareCamera(ui)
      allowPermission(ui.device)
      ui.requireObject(By.text("Sharing front camera"), "Live camera capture did not start", 30_000)
      observeMedia("sharing")
      ui.requireObject(By.text("Video call"), "Sharing did not update the call state")
      capture("android-talk-call-shared")
      stage = "switch-camera"
      clickControl(ui, "Use rear camera")
      ui.requireObject(By.desc("Use front camera").enabled(true), "Camera switch did not settle", 30_000)
      ui.requireObject(By.text("Sharing rear camera"), "Switching camera interrupted sharing")
      observeMedia("switched")
      capture("android-camera-switched")
      stage = "stop-camera"
      clickControl(ui, "Stop sharing camera")
      ui.requireObject(By.text("Connected · Camera off"), "Stopping camera did not preserve the voice call")
      observeMedia("stopped")
      capture("android-camera-stopped-voice-connected")
      stage = "resume-camera"
      shareCamera(ui)
      ui.requireObject(By.text("Sharing rear camera"), "Camera sharing did not resume in the same call")
      observeMedia("resumed")
      capture("android-camera-resumed")
      clickControl(ui, "Stop sharing camera")
      ui.requireObject(By.text("Connected · Camera off"), "Voice did not survive resumed camera sharing")
      stage = "end-call"
      clickControl(ui, "End conversation")
      assertTrue("Live camera dialog did not close", ui.device.wait(Until.gone(By.desc("End conversation")), 15_000))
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
      if (qualified && runCatching { qualify() }.isSuccess) capture("android-camera-blocked")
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

  private fun clickControl(
    ui: ReleaseValidationUi,
    label: String,
  ) {
    ui.requireObject(By.desc(label).enabled(true), "Live camera control was not available").click()
  }

  private fun shareCamera(ui: ReleaseValidationUi) {
    clickControl(ui, "Share camera")
    ui.requireObject(By.text("Share your camera?"), "Sharing did not ask first")
    clickText(ui, "Share camera")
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
}
