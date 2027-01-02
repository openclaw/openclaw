package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.GatewayDevicePairingAction
import ai.openclaw.app.GatewayDevicePairingCapabilities
import ai.openclaw.app.GatewayDevicePairingMutation
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.GatewayPairedDeviceSummary
import ai.openclaw.app.GatewayPendingDeviceSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.os.Looper
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DevicePairingConfirmationIdentityTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun pairedDevicesShowWhetherTheyStillHoldAWorkingToken() {
    val devices =
      listOf(
        pairedDevice("paired", "Paired only"),
        pairedDevice("active", "Active tokens").copy(tokenCount = 3, activeTokenCount = 2),
        pairedDevice("revoked", "Revoked tokens").copy(tokenCount = 2, activeTokenCount = 0),
      )
    withScreen(GatewayNodesDevicesSummary(emptyList(), emptyList(), devices)) {
      composeRule.onNodeWithText("Paired only").assertTextEquals("Paired only", "Operator", "Paired")
      composeRule.onNodeWithText("Active tokens").assertTextEquals("Active tokens", "Operator", "Active")
      composeRule.onNodeWithText("Revoked tokens").assertTextEquals("Revoked tokens", "Operator", "Needs token")
    }
  }

  @Test
  fun removalNamesTheSelectedDeviceAndCancelKeepsIt() {
    val named = pairedDevice("device-alpha", "Office computer")
    val unnamed = pairedDevice("device-beta", null)
    withScreen(GatewayNodesDevicesSummary(emptyList(), emptyList(), listOf(named, unnamed))) {
      composeRule.onNodeWithText("Office computer").performScrollTo().performClick()
      composeRule.onNodeWithText("Remove Office computer?").assertIsDisplayed()
      composeRule.onNodeWithText("Office computer will lose access to", substring = true).assertIsDisplayed()
      composeRule.onNodeWithText("Device ID", substring = true).assertDoesNotExist()
      composeRule.onNodeWithText("Cancel").performClick()

      composeRule.onNodeWithText("device-beta").performScrollTo().performClick()
      composeRule.onNodeWithText("Remove device-beta?").assertIsDisplayed()
      composeRule.onNodeWithText("Device ID: device-beta").assertIsDisplayed()
      composeRule.onNodeWithText("Cancel").performClick()
      composeRule.onNodeWithText("Office computer").assertIsDisplayed()
    }
  }

  @Test
  fun reviewShowsIdentityAndEveryScopeAndNeverReportsAWithdrawnRequestAsDecided() {
    val scopes = listOf("operator." + "x".repeat(180), "operator.admin")
    val pending =
      GatewayPendingDeviceSummary(
        requestId = "request-alpha",
        deviceId = "device-pending",
        displayName = "Pocket phone",
        remoteIp = "192.0.2.10",
        roles = listOf("operator"),
        scopes = scopes,
        requestedAtMs = null,
        repair = false,
      )
    withScreen(GatewayNodesDevicesSummary(emptyList(), listOf(pending), emptyList())) { summary ->
      composeRule.onNodeWithText("Pocket phone").performScrollTo().performClick()
      composeRule.onNodeWithText("device-pending").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText("192.0.2.10").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText(scopes.joinToString(", ")).performScrollTo().assertIsDisplayed()

      composeRule.onNodeWithText("Reject").performClick()
      composeRule.onNodeWithText("Reject Pocket phone?").assertIsDisplayed()
      composeRule.onNodeWithText("Cancel").performClick()
      composeRule.onNodeWithText("Verify identity").assertExists()

      composeRule.onNodeWithText("Approve").performClick()
      val runtime = requireNotNull((RuntimeEnvironment.getApplication() as NodeApp).peekRuntime())
      val confirmed = ReflectionHelpers.getField<MutableStateFlow<GatewayDevicePairingMutation?>>(runtime, "_confirmedDevicePairing")
      composeRule.runOnIdle {
        confirmed.value = GatewayDevicePairingMutation(GatewayDevicePairingAction.Approve, "another-request")
        summary.value = GatewayNodesDevicesSummary(emptyList(), emptyList(), emptyList())
      }
      composeRule.onNodeWithText("No pairing request").assertIsDisplayed()
      composeRule.onNodeWithText("Pairing approved").assertDoesNotExist()
      composeRule.runOnIdle { confirmed.value = GatewayDevicePairingMutation(GatewayDevicePairingAction.Reject, pending.requestId) }
      composeRule.onNodeWithText("Pairing approved").assertDoesNotExist()
    }
  }

  private fun pairedDevice(
    id: String,
    name: String?,
  ): GatewayPairedDeviceSummary =
    GatewayPairedDeviceSummary(
      deviceId = id,
      displayName = name,
      remoteIp = null,
      roles = listOf("operator"),
      scopes = listOf("operator.read"),
      tokenCount = 0,
      activeTokenCount = 0,
    )

  private fun withScreen(
    summary: GatewayNodesDevicesSummary,
    assertions: (MutableStateFlow<GatewayNodesDevicesSummary>) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val storage = app.getSharedPreferences("pairing-identity-" + UUID.randomUUID(), Context.MODE_PRIVATE)
    val prefs = SecurePrefs(app, storage)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    NativeStringResources.install(app)
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      val summaryState =
        ReflectionHelpers.getField<MutableStateFlow<GatewayNodesDevicesSummary>>(runtime, "_nodesDevicesSummary")
      val capabilitiesState =
        ReflectionHelpers.getField<MutableStateFlow<GatewayDevicePairingCapabilities>>(
          runtime,
          "_devicePairingCapabilities",
        )
      AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("pairing", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { NodesDevicesSettingsScreen(model, {}) }
        }
      }
      shadowOf(Looper.getMainLooper()).idle()
      composeRule.waitForIdle()
      composeRule.runOnIdle {
        summaryState.value = summary
        capabilitiesState.value =
          GatewayDevicePairingCapabilities(canList = true, canApprove = true, canReject = true, canRemove = true)
      }
      shadowOf(Looper.getMainLooper()).idle()
      composeRule.waitForIdle()
      assertions(summaryState)
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      composeRule.waitForIdle()
      models.clear()
      try {
        closeNodeRuntimeTestFixture(runtime)
      } finally {
        bindNodeRuntimeTestFixture(app, previousRuntime)
        NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
      }
    }
  }
}
