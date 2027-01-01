package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.filter
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onChildren
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowNotificationManager
import java.util.UUID
import android.text.format.DateFormat as AndroidDateFormat
import androidx.compose.material3.R as Material3R

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationSettingsScreenTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val viewModels = ViewModelStore()
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var activity: Activity
  private var originalRuntime: NodeRuntime? = null

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    originalRuntime = app.peekRuntime()
    clearPlainPreferences()
    prefs =
      SecurePrefs(
        app,
        app.getSharedPreferences("notification-settings-${UUID.randomUUID()}", Context.MODE_PRIVATE),
      )
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    setApplicationRuntime(runtime)
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    setListenerAccess(granted = false)
  }

  @After
  fun tearDown() {
    try {
      viewModels.clear()
    } finally {
      try {
        if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
      } finally {
        try {
          setApplicationRuntime(originalRuntime)
        } finally {
          clearPlainPreferences()
        }
      }
    }
  }

  @Test
  fun enablingWithoutListenerAccessKeepsForwardingDisabledAndOpensSystemAccess() {
    showNotificationSettings()

    clickForwarding()

    assertListenerSetupRequired()
  }

  @Test
  fun listenerAccessIsRequestedBeforeNotificationPostingPermission() {
    shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
    showNotificationSettings()

    clickForwarding()

    assertListenerSetupRequired()
  }

  @Test
  @Config(sdk = [31])
  fun olderAndroidAlsoRequiresListenerAccessBeforeEnablingForwarding() {
    showNotificationSettings()

    clickForwarding()

    assertListenerSetupRequired()
  }

  @Test
  fun listenerRevokedAfterScreenMountCannotEnableForwarding() {
    setListenerAccess(granted = true)
    showNotificationSettings()
    setListenerAccess(granted = false)

    clickForwarding()

    assertListenerSetupRequired()
  }

  @Test
  fun grantedListenerAccessAllowsForwardingWithoutOpeningSystemAccess() {
    setListenerAccess(granted = true)
    showNotificationSettings()

    clickForwarding()

    assertTrue(prefs.notificationForwardingEnabled.value)
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  @Test
  fun disablingForwardingDoesNotRequireListenerAccess() {
    prefs.setNotificationForwardingEnabled(true)
    showNotificationSettings()

    clickForwarding()

    assertFalse(prefs.notificationForwardingEnabled.value)
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  @Test
  fun selectedAppExposesOneNamedSwitchAndUpdatesThePackageFilter() {
    val packageName = "com.example.alerts"
    shadowOf(app.packageManager).installPackage(
      PackageInfo().apply {
        this.packageName = packageName
        applicationInfo =
          ApplicationInfo().apply {
            this.packageName = packageName
            nonLocalizedLabel = "Example Alerts"
          }
      },
    )
    prefs.setNotificationForwardingPackages(listOf(packageName))
    showNotificationSettings()

    composeRule.onNodeWithText("Open App Picker").performScrollTo().performClick()
    val appRow = composeRule.onNodeWithText(packageName)
    appRow
      .performScrollTo()
      .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
      .assertTextEquals("Example Alerts", packageName)
      .assertIsOn()
    appRow.onChildren().filter(hasClickAction()).assertCountEquals(0)
    appRow.performClick()

    composeRule.runOnIdle { assertFalse(packageName in prefs.notificationForwardingPackages.value) }
  }

  @Test
  fun alertDestinationCanBeChosenAndClearedForTheActiveGateway() {
    val gateway = GatewayEndpoint.manual("alerts.example", 18789)
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = gateway.stableId, kind = GatewayRegistryEntryKind.MANUAL, name = gateway.name, host = gateway.host, port = gateway.port),
    )
    prefs.gatewayRegistry.setActive(gateway.stableId)
    showNotificationSettings()

    composeRule.onNodeWithText("Choose Thread").performScrollTo().performClick()
    composeRule.onNodeWithText("Android QA").performClick()
    composeRule.runOnIdle { assertEquals("discord:android", prefs.getNotificationForwardingPolicy(app.packageName).sessionKey) }

    composeRule.onNodeWithText("Use Main Thread").performScrollTo().performClick()
    composeRule.runOnIdle { assertNull(prefs.getNotificationForwardingPolicy(app.packageName).sessionKey) }
  }

  @Test
  fun quietHoursTimeRowsAppearOnlyWhileEnabled() {
    showNotificationSettings()
    composeRule.onAllNodesWithText("Start Time").assertCountEquals(0)
    composeRule.onAllNodesWithText("End Time").assertCountEquals(0)

    composeRule.onNodeWithText("Quiet Hours").performScrollTo().performClick()
    composeRule.waitForIdle()

    assertTrue(prefs.notificationForwardingQuietHoursEnabled.value)
    composeRule.onNodeWithText("Start Time").performScrollTo().assertExists()
    composeRule.onNodeWithText("End Time").performScrollTo().assertExists()
    composeRule.onNodeWithText("22:00").assertExists()
    composeRule.onNodeWithText("07:00").assertExists()
  }

  @Test
  fun quietHoursPickerSavesStartTimeAndKeepsQuietHoursEnabled() {
    prefs.setNotificationForwardingQuietHours(enabled = true, start = "22:00", end = "07:00")
    showNotificationSettings()

    composeRule.onNodeWithText("Start Time").performScrollTo().performClick()
    composeRule.waitForIdle()
    composeRule
      .onNodeWithContentDescription(app.getString(Material3R.string.m3c_time_picker_toggle_touch))
      .performClick()
    composeRule.waitForIdle()
    val use24Hour = AndroidDateFormat.is24HourFormat(app)
    composeRule
      .onNodeWithContentDescription(app.getString(Material3R.string.m3c_time_picker_hour_text_field))
      .performTextReplacement(if (use24Hour) "23" else "11")
    composeRule.waitForIdle()
    if (use24Hour) {
      composeRule
        .onNodeWithContentDescription(app.getString(Material3R.string.m3c_time_picker_minute_selection))
        .performClick()
      composeRule.waitForIdle()
    }
    composeRule
      .onNodeWithContentDescription(app.getString(Material3R.string.m3c_time_picker_minute_text_field))
      .performTextReplacement("30")
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Save").performClick()
    composeRule.waitForIdle()

    composeRule.runOnIdle {
      assertTrue(prefs.notificationForwardingQuietHoursEnabled.value)
      assertEquals("23:30", prefs.notificationForwardingQuietStart.value)
      assertEquals("07:00", prefs.notificationForwardingQuietEnd.value)
    }
  }

  @Test
  fun cancelingQuietHoursPickerKeepsStoredTimes() {
    prefs.setNotificationForwardingQuietHours(enabled = true, start = "22:00", end = "07:00")
    showNotificationSettings()

    composeRule.onNodeWithText("Start Time").performScrollTo().performClick()
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Cancel").performClick()
    composeRule.waitForIdle()

    composeRule.onNodeWithText("Save").assertDoesNotExist()
    composeRule.runOnIdle {
      assertEquals("22:00", prefs.notificationForwardingQuietStart.value)
      assertEquals("07:00", prefs.notificationForwardingQuietEnd.value)
    }
  }

  @Test
  fun unnamedAlertDestinationsAreToldApartByKey() {
    val gateway = GatewayEndpoint.manual("alerts.example", 18789)
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = gateway.stableId, kind = GatewayRegistryEntryKind.MANUAL, name = gateway.name, host = gateway.host, port = gateway.port),
    )
    prefs.gatewayRegistry.setActive(gateway.stableId)
    showNotificationSettings()
    composeRule.waitForIdle()
    val first = "agent:main:subagent:0f69d5ae-43ea-4a1b-9c2d-1b2c3d4e5f60"
    val second = "agent:main:subagent:7a1c9e02-58bd-4f3a-8e11-6d5c4b3a2910"
    val channel = "discord:channel:unnamed"
    composeRule.runOnIdle {
      publishSessions(listOf("agent:main:main", first, second, channel).map { ChatSessionEntry(key = it, updatedAtMs = null) })
    }

    composeRule.onNodeWithText("Choose Thread").performScrollTo().performClick()
    composeRule.onAllNodesWithText("Main thread").assertCountEquals(2)
    composeRule.onNodeWithText("Subagent · 0F69D5AE").assertExists()
    composeRule.onNodeWithText(channel).assertExists()
    composeRule.onNodeWithText("Subagent · 7A1C9E02").performClick()
    composeRule.runOnIdle { assertEquals(second, prefs.getNotificationForwardingPolicy(app.packageName).sessionKey) }
    composeRule.onNodeWithText("Subagent · 7A1C9E02").assertExists()
  }

  private fun publishSessions(sessions: List<ChatSessionEntry>) {
    ChatController::class.java
      .getDeclaredMethod("publishSessions", List::class.java, Boolean::class.javaPrimitiveType)
      .apply { isAccessible = true }
      .invoke(runtime.chat, sessions, true)
  }

  private fun showNotificationSettings() {
    val viewModel = MainViewModel(app, prefs, SavedStateHandle()).also { viewModels.put("notifications", it) }
    composeRule.setContent {
      activity = requireNotNull(LocalActivity.current)
      ClawDesignTheme {
        SettingsDetailScreen(
          viewModel = viewModel,
          route = SettingsRoute.Notifications,
          onBack = {},
        )
      }
    }
  }

  private fun clickForwarding() {
    composeRule.onNodeWithText("Forward Notifications").performClick()
    composeRule.waitForIdle()
  }

  private fun assertListenerSetupRequired() {
    assertFalse(prefs.notificationForwardingEnabled.value)
    composeRule.onNodeWithText("Forward Notifications").assertIsOff()
    assertEquals(
      Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS,
      shadowOf(activity).nextStartedActivity?.action,
    )
  }

  private fun setListenerAccess(granted: Boolean) {
    val manager = app.getSystemService(NotificationManager::class.java)
    Shadow.extract<ShadowNotificationManager>(manager).setNotificationListenerAccessGranted(
      ComponentName(app, DeviceNotificationListenerService::class.java),
      granted,
    )
  }

  private fun setApplicationRuntime(value: NodeRuntime?) {
    NodeApp::class.java
      .getDeclaredField("runtimeInstance")
      .apply { isAccessible = true }
      .set(app, value)
  }

  private fun clearPlainPreferences() {
    app
      .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
  }
}
