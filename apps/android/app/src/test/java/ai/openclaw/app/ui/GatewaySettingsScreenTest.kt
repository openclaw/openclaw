package ai.openclaw.app.ui

import ai.openclaw.app.ChatShareDraft
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.BrowserProfileAccess
import ai.openclaw.app.gateway.BrowserSessionLifecycleTest
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.ReverseProxyBrowserSessions
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.gatewayRegistryEntry
import ai.openclaw.app.ui.chat.PendingAttachment
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeout
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Base64
import java.util.UUID

/** Exercises the actual Settings route, including the retained credential-replacement action. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class GatewaySettingsScreenTest {
  private val composeRule = createComposeRule()
  private val models = ViewModelStore()
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private var previousRuntime: NodeRuntime? = null

  // Compose consumers must be disposed before joining runtime cleanup.
  @get:Rule
  val fixtureRules: RuleChain =
    RuleChain
      .outerRule(
        object : ExternalResource() {
          override fun after() {
            try {
              models.clear()
            } finally {
              try {
                if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
              } finally {
                if (::app.isInitialized) bindNodeRuntimeTestFixture(app, previousRuntime)
              }
            }
          }
        },
      ).around(composeRule)

  @Test
  fun forgottenBrowserAccountIsNotOfferedWhenTheAddressIsAddedAgain() {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, tlsEnabled = true, contextPath = "/team")
    val target = "https://gateway.example.test/team".toHttpUrl()
    val entry = GatewayRegistryEntry(endpoint.stableId, GatewayRegistryEntryKind.MANUAL, "Team Gateway", endpoint.host, endpoint.port, true, contextPath = endpoint.contextPath)
    try {
      composeRule.runOnIdle {
        ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
        val original =
          prefs.gatewayRegistry.entries.value
            .single()
        prefs.gatewayRegistry.remove(original.stableId)
        prefs.gatewayRegistry.upsert(entry)
        val login = owner.begin(target)
        login.cookies.setCookie(target.toString(), "session=synthetic")
        val grant = checkNotNull(owner.authorization(endpoint))
        runBlocking {
          grant.authorizeUpgrade(Request.Builder().url(target).build())
          assertTrue(grant.admitGatewayRole("operator") { true })
        }
        owner.cancel(login)
      }
      composeRule.onNodeWithText("Sign out of saved browser session").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText("Forget").performScrollTo().performClick()
      composeRule.onNode(hasText("Forget") and hasAnyAncestor(isDialog())).performClick()
      drainWithMainLooper { withTimeout(10_000) { prefs.gatewayRegistry.entries.first { it.isEmpty() } } }
      composeRule.onNodeWithText("No paired gateways.").performScrollTo().assertIsDisplayed()
      composeRule.runOnIdle { prefs.gatewayRegistry.upsert(entry) }
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().assertIsDisplayed()
      capture("readded-browser-gateway")
      composeRule.onNodeWithText("Proxy authentication: None").assertIsDisplayed()
      composeRule.onNodeWithText("Sign out of saved browser session").assertDoesNotExist()
      assertFalse(owner.hasSession(target))
    } finally {
      composeRule.runOnIdle {
        owner.signOut(target)
        ReflectionHelpers.setField(owner, "profiles", platform)
      }
    }
  }

  @Test
  fun savedBrowserSignoutIsReachableAfterAutomaticReturnAndRetiresOnlyThatGateway() {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    val target = "https://127.0.0.1:18789/".toHttpUrl()
    val other = "https://other.example.test/".toHttpUrl()
    try {
      composeRule.runOnIdle {
        ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
        val entry =
          prefs.gatewayRegistry.entries.value
            .single()
        prefs.gatewayRegistry.upsert(entry.copy(tls = true))
        runBlocking {
          for (url in listOf(target, other)) {
            val attempt = owner.begin(url)
            attempt.cookies.setCookie(url.toString(), "session=synthetic")
            val grant = checkNotNull(owner.authorization(GatewayEndpoint.manual(url.host, url.port, tlsEnabled = true)))
            grant.authorizeUpgrade(Request.Builder().url(url).build())
            assertTrue(grant.admitGatewayRole("operator") { true })
            owner.cancel(attempt)
          }
        }
      }
      val entries = prefs.gatewayRegistry.entries.value
      val currentOwner = ChatComposerOwner(entries.single().stableId, "main", "main")
      val otherOwner = ChatComposerOwner(GatewayEndpoint.manual(other.host, other.port, true).stableId, "main", "main")
      composeRule.runOnIdle {
        model.chatComposerState.textDrafts[currentOwner] = "Unsent in the previous account"
        model.chatComposerState.textDrafts[otherOwner] = "Unrelated"
        model.chatComposerState.addAttachments(currentOwner, listOf(PendingAttachment("a", "a.txt", "text/plain", "YQ==")))
        assertTrue(app.chatShareDraftQueue.enqueue(ChatShareDraft(104L, "shared", emptyList(), 0), currentOwner))
      }
      val otherProfile = app.prefs.loadBrowserSessionProfiles()[other.browserSessionOrigin()]
      composeRule.onNodeWithText("Sign in with browser").performScrollTo()
      capture("saved-browser-signout")
      composeRule.onNodeWithText("Proxy authentication: Browser sign-in").assertIsDisplayed()
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().performClick()
      composeRule.onNodeWithText("Replace browser sign-in?").assertIsDisplayed()
      composeRule.onNodeWithText("unsent drafts", substring = true).assertIsDisplayed()
      capture("replace-browser-login", dialog = true)
      composeRule.onNodeWithText("Cancel").performClick()
      assertTrue(owner.hasSession(target))
      assertEquals("Unsent in the previous account", model.chatComposerState.textDrafts[currentOwner])
      composeRule.onNodeWithText("Sign out of saved browser session").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText("Sign out of saved browser session").performClick()
      composeRule.onNodeWithText("Sign out of browser session?").assertIsDisplayed()
      composeRule.onNodeWithText("unsent drafts", substring = true).assertIsDisplayed()
      capture("confirm-browser-signout", dialog = true)
      composeRule.onNodeWithText("Cancel").performClick()
      assertTrue(owner.hasSession(target))
      assertEquals("Unsent in the previous account", model.chatComposerState.textDrafts[currentOwner])
      composeRule.onNodeWithText("Sign out of saved browser session").performClick()
      val cleanup = ReflectionHelpers.getField<Mutex>(model, "shareLaunchMutex")
      val grant = checkNotNull(owner.authorization(GatewayEndpoint.manual(target.host, target.port, true)))
      val request = Request.Builder().url(target).build()
      grant.requireCurrent(request)
      assertTrue(cleanup.tryLock())
      try {
        composeRule.onNodeWithText("Sign out").performClick()
        drainWithMainLooper {
          withTimeout(5_000) {
            while (runCatching { grant.requireCurrent(request) }.isSuccess) delay(10)
          }
        }
        assertEquals("", app.prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
      } finally {
        cleanup.unlock()
      }
      drainWithMainLooper {
        withTimeout(10_000) {
          while (owner.hasSession(target) || app.prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()] != "" || app.chatShareDraftQueue.ownerOf(104L) != null) delay(10)
        }
      }
      composeRule.waitUntil { composeRule.onAllNodesWithText("Sign out of saved browser session").fetchSemanticsNodes().isEmpty() }
      assertFalse(owner.hasSession(target))
      assertTrue(owner.hasSession(other))
      assertEquals(otherProfile, app.prefs.loadBrowserSessionProfiles()[other.browserSessionOrigin()])
      assertEquals(entries, prefs.gatewayRegistry.entries.value)
      assertEquals("", model.chatComposerState.textDrafts[currentOwner])
      assertNull(model.chatComposerState.attachments.value[currentOwner])
      assertNull(app.chatShareDraftQueue.ownerOf(104L))
      assertEquals("Unrelated", model.chatComposerState.textDrafts[otherOwner])
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText("Proxy authentication: Browser sign-in (signed out)").assertIsDisplayed()
      capture("signed-out-browser")
      composeRule.onNodeWithText("Sign in with browser").performClick()
      composeRule.onNodeWithText("Use browser sign-in?").assertIsDisplayed()
      capture("confirm-browser-enrollment", dialog = true)
      composeRule.onNodeWithText("Cancel").performClick()
      assertFalse(owner.hasSession(target))
    } finally {
      composeRule.runOnIdle {
        owner.signOut(target)
        owner.signOut(other)
        ReflectionHelpers.setField(owner, "profiles", platform)
      }
    }
  }

  @Test
  fun restartFinishesInterruptedSignOutWithoutClearingAnotherGateway() {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    val profiles = BrowserSessionLifecycleTest.Profiles()
    val target = "https://gateway.example.test/".toHttpUrl()
    val endpoint = GatewayEndpoint.manual(target.host, target.port, true)
    val other = GatewayEndpoint.manual("other.example.test", 443, true)
    val tokens = DeviceAuthStore(prefs)
    try {
      composeRule.runOnIdle {
        ReflectionHelpers.setField(owner, "profiles", profiles)
        for (saved in listOf(endpoint, other)) {
          prefs.gatewayRegistry.upsert(gatewayRegistryEntry(saved, null))
          assertTrue(tokens.saveToken(saved.stableId, "device", "operator", "synthetic"))
        }
        val login = owner.begin(target)
        login.cookies.setCookie(target.toString(), "session=synthetic")
        val grant = checkNotNull(owner.authorization(endpoint))
        runBlocking {
          grant.authorizeUpgrade(Request.Builder().url(target).build())
          assertTrue(grant.admitGatewayRole("operator") { true })
        }
        owner.cancel(login)
      }
      drainWithMainLooper {
        val databases = ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases")
        databases.gatewayCacheDatabase().close()
        assertTrue(runCatching { model.signOutBrowserSession(target) }.isFailure)
      }
      assertFalse(owner.hasSession(target))
      assertEquals("synthetic", tokens.loadToken(endpoint.stableId, "device", "operator"))
      composeRule.onNodeWithText("Proxy authentication: Browser sign-in (signed out)").performScrollTo()
      capture("interrupted-browser-cleanup")
      val reopened = ReverseProxyBrowserSessions(prefs, profiles)
      assertFalse(reopened.hasSession(target))
      val restored = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = reopened)
      try {
        drainWithMainLooper {
          withTimeout(5_000) {
            while (tokens.loadToken(endpoint.stableId, "device", "operator") != null || prefs.hasPendingBrowserSignOut(target.browserSessionOrigin())) delay(10)
          }
        }
        assertNull(tokens.loadToken(endpoint.stableId, "device", "operator"))
        assertEquals("synthetic", tokens.loadToken(other.stableId, "device", "operator"))
        assertFalse(reopened.hasSession(target))
      } finally {
        closeNodeRuntimeTestFixture(restored)
      }
    } finally {
      composeRule.runOnIdle { ReflectionHelpers.setField(owner, "profiles", platform) }
    }
  }

  @Test
  fun gatewayMetricUsesLocalOverrideAndRestoresConnectedServerName() {
    showGateway(connected = true)
    capture("default-gateway-metric")
    composeRule.onNodeWithText("OpenClaw Gateway").assertIsDisplayed()
    composeRule.runOnIdle {
      assertTrue(prefs.gatewayRegistry.rename("manual|127.0.0.1|18789", "My gateway"))
    }
    composeRule.onAllNodesWithText("My gateway").assertCountEquals(2)
    composeRule.onNodeWithText("OpenClaw Gateway").assertDoesNotExist()
    composeRule.runOnIdle {
      assertTrue(prefs.gatewayRegistry.rename("manual|127.0.0.1|18789", ""))
    }
    composeRule.onNodeWithText("OpenClaw Gateway").assertIsDisplayed()
  }

  @Test
  fun savedGatewaySwitchesExposeTheirOwnNamesAndFollowRenames() {
    showGateway(connected = true)
    val otherId = "manual|127.0.0.2|18789"
    composeRule.runOnIdle {
      prefs.gatewayRegistry.upsert(
        GatewayRegistryEntry(
          stableId = otherId,
          kind = GatewayRegistryEntryKind.MANUAL,
          name = "Other QA Gateway",
          host = "127.0.0.2",
          port = 18789,
          tls = false,
        ),
      )
    }
    val switchRole = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)
    composeRule
      .onNode(switchRole and hasContentDescription("Local QA Gateway"))
      .performScrollTo()
      .assertIsOn()
      .assertIsNotEnabled()
    composeRule
      .onNode(switchRole and hasContentDescription("Other QA Gateway"))
      .performScrollTo()
      .assertIsOff()
      .assertIsEnabled()
    // The row selects the foreground gateway; the trailing switch is a separate action.
    composeRule
      .onNode(hasText("Other QA Gateway") and hasClickAction())
      .assertExists()

    composeRule.runOnIdle { assertTrue(prefs.gatewayRegistry.rename(otherId, "Renamed QA Gateway")) }
    composeRule
      .onNode(switchRole and hasContentDescription("Other QA Gateway"))
      .assertDoesNotExist()
    composeRule
      .onNode(switchRole and hasContentDescription("Renamed QA Gateway"))
      .performScrollTo()
      .assertIsOff()
      .assertIsEnabled()
  }

  @Test
  fun unchangedRenameSaveStillFollowsAutomaticNameUpdates() {
    showGateway()
    val original =
      prefs.gatewayRegistry.entries.value
        .single()
    composeRule.onNodeWithText("Rename").performScrollTo().performClick()
    capture("unchanged-rename-dialog", dialog = true)
    composeRule.onNodeWithText("Save").performClick()
    composeRule.waitUntil { composeRule.onAllNodesWithText("Rename gateway").fetchSemanticsNodes().isEmpty() }
    composeRule.runOnIdle {
      prefs.gatewayRegistry.upsert(original.copy(name = "Updated discovery name"))
    }
    capture("automatic-name-refresh")
    composeRule.onNodeWithText("Updated discovery name").assertIsDisplayed()
    composeRule.runOnIdle {
      assertNull(
        prefs.gatewayRegistry.entries.value
          .single()
          .localName,
      )
    }
  }

  @Test
  fun connectionActionsAndSavedGatewaysPrecedeCollapsedTechnicalDetails() {
    showGateway()
    capture("connection-actions")
    composeRule.onNodeWithText("Reconnect").assertIsDisplayed()
    composeRule.onNodeWithText("Disconnect").assertIsDisplayed()
    val actions = composeRule.onNodeWithText("Reconnect").getUnclippedBoundsInRoot()
    val saved = composeRule.onNodeWithText("Local QA Gateway").getUnclippedBoundsInRoot()
    assertTrue("Connection actions precede saved gateways", actions.bottom <= saved.top)
    composeRule.onNodeWithText("Instance ID").assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Host").assertDoesNotExist()
    composeRule.onNode(hasSetTextAction() and hasText("Setup code")).assertDoesNotExist()

    val entries = prefs.gatewayRegistry.entries.value
    composeRule.onNodeWithText("Add Gateway").performScrollTo().performClick()
    composeRule.runOnIdle {
      assertNotNull(model.gatewayAdditionRequest.value)
      assertEquals(entries, prefs.gatewayRegistry.entries.value)
      model.dismissGatewayAddition(requireNotNull(model.gatewayAdditionRequest.value))
    }
    composeRule.onNodeWithText("Diagnostics").performScrollTo().performClick()
    composeRule.onNodeWithText("Instance ID").performScrollTo().assertIsDisplayed()
    composeRule.onNodeWithText("Diagnose").performScrollTo().assertIsDisplayed()
  }

  @Test
  fun invalidSetupCodeShowsErrorBesideItsActionWithoutChangingSavedSettings() {
    showGateway()
    openManualSettings()
    val entries = prefs.gatewayRegistry.entries.value
    val code = composeRule.onNode(hasSetTextAction() and hasText("Setup code"))
    code.performScrollTo().performTextReplacement("not a setup code")
    val connect = composeRule.onNodeWithText("Connect").performScrollTo().performClick()
    val message = "Enter a valid setup code or gateway address."
    val error = composeRule.onNodeWithText(message)
    connect.performScrollTo()
    capture("invalid-setup-code")
    error.assertIsDisplayed()
    code.assertIsDisplayed()
    composeRule.onAllNodesWithText(message).assertCountEquals(1)
    assertTrue("Setup validation belongs above its Connect action", error.getUnclippedBoundsInRoot().bottom <= connect.getUnclippedBoundsInRoot().top)
    composeRule.runOnIdle {
      assertEquals(entries, prefs.gatewayRegistry.entries.value)
      assertEquals("127.0.0.1", prefs.manualHost.value)
      assertEquals(18789, prefs.manualPort.value)
    }
    code.performTextReplacement("correcting the code")
    error.assertDoesNotExist()
  }

  @Test fun changingToHttpRetiresThePreviousBrowserAccount() = switchBrowserGatewayToHttp(GatewayProxyAuthAction.Keep)

  @Test fun choosingNoneWhenChangingToHttpRetiresThePreviousBrowserAccount() = switchBrowserGatewayToHttp(GatewayProxyAuthAction.Remove)

  private fun switchBrowserGatewayToHttp(action: GatewayProxyAuthAction) {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
      val endpoint = GatewayEndpoint.manual("127.0.0.1", server.localPort, true, "/team")
      val target = gatewayProxyDestination(endpoint).toHttpUrl()
      val draft = ChatComposerOwner(endpoint.stableId, "main", "main")
      try {
        composeRule.runOnIdle {
          ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
          prefs.gatewayRegistry.upsert(GatewayRegistryEntry(endpoint.stableId, GatewayRegistryEntryKind.MANUAL, "Saved", endpoint.host, endpoint.port, true, contextPath = endpoint.contextPath))
          val login = owner.begin(target, endpoint)
          login.cookies.setCookie(target.toString(), "session=synthetic")
          val grant = checkNotNull(owner.authorization(endpoint))
          runBlocking {
            grant.authorizeUpgrade(Request.Builder().url(target).build())
            assertTrue(grant.admitGatewayRole("operator") { true })
          }
          owner.cancel(login)
          model.chatComposerState.textDrafts[draft] = "Browser account"
          val config = GatewayConnectConfig(endpoint.host, endpoint.port, false, "", "", "", endpoint.contextPath)
          model.saveGatewayConfigAndConnect(GatewayConnectPlan(config, GatewaySavedAuthAction.REPLACE_ENDPOINT, action))
        }
        drainWithMainLooper {
          withTimeout(10_000) { prefs.gatewayRegistry.entries.first { entries -> entries.any { it.stableId == endpoint.stableId && !it.tls } } }
        }
        assertEquals("", model.chatComposerState.textDrafts[draft])
        assertFalse(owner.hasSession(target))
      } finally {
        runtime.disconnect()
        composeRule.runOnIdle {
          owner.signOut(target)
          ReflectionHelpers.setField(owner, "profiles", platform)
        }
      }
    }
  }

  @Test
  fun cancelledBrowserReplacementStillRetiresOldDraftsOnDirectLogin() {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, true, "/team")
    val target = "https://gateway.example.test/team".toHttpUrl()
    val draft = ChatComposerOwner(endpoint.stableId, "main", "main")
    try {
      composeRule.runOnIdle {
        ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
        prefs.gatewayRegistry.upsert(GatewayRegistryEntry(endpoint.stableId, GatewayRegistryEntryKind.MANUAL, "Team", endpoint.host, endpoint.port, true, contextPath = endpoint.contextPath))
        val login = owner.begin(target, endpoint)
        login.cookies.setCookie(target.toString(), "session=synthetic")
        val grant = checkNotNull(owner.authorization(endpoint))
        runBlocking {
          grant.authorizeUpgrade(Request.Builder().url(target).build())
          assertTrue(grant.admitGatewayRole("operator") { true })
        }
        owner.cancel(login)
        model.chatComposerState.textDrafts[draft] = "Previous account"
        owner.cancel(owner.begin(target, endpoint))
      }
      assertFalse(owner.hasSession(target))
      drainWithMainLooper { assertEquals(GatewayProxySaveResult.SAVED, model.saveGatewayProxyCredentials(endpoint, null)) }
      assertEquals("", model.chatComposerState.textDrafts[draft])
    } finally {
      composeRule.runOnIdle {
        owner.signOut(target)
        ReflectionHelpers.setField(owner, "profiles", platform)
      }
    }
  }

  @Test
  fun leavingBrowserAuthenticationClearsOnlyTheChangedMountBeforeReconnect() {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    val first = GatewayEndpoint.manual("gateway.example.test", 443, true, "/one")
    val second = GatewayEndpoint.manual(first.host, first.port, true, "/two")
    val target = "https://gateway.example.test/one".toHttpUrl()
    val a = ChatComposerOwner(first.stableId, "main", "main")
    val b = ChatComposerOwner(second.stableId, "main", "main")
    try {
      ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
      for (item in listOf(first, second)) {
        prefs.gatewayRegistry.upsert(GatewayRegistryEntry(item.stableId, GatewayRegistryEntryKind.MANUAL, "Shared", item.host, item.port, true, contextPath = item.contextPath))
      }
      val login = owner.begin(target, first)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(first))
      runBlocking {
        grant.authorizeUpgrade(Request.Builder().url(target).build())
        assertTrue(grant.admitGatewayRole("operator") { true })
      }
      owner.cancel(login)
      model.chatComposerState.textDrafts[a] = "First account"
      model.chatComposerState.textDrafts[b] = "Second account"
      drainWithMainLooper { assertEquals(GatewayProxySaveResult.SAVED, model.saveGatewayProxyCredentials(first, null)) }
      assertEquals("", model.chatComposerState.textDrafts[a])
      assertEquals("Second account", model.chatComposerState.textDrafts[b])
      assertTrue(owner.hasSession(target))
      drainWithMainLooper { assertEquals(GatewayProxySaveResult.SAVED, model.saveGatewayProxyCredentials(second, GatewayProxyCredentials("synthetic", "synthetic"))) }
      assertEquals("", model.chatComposerState.textDrafts[b])
      assertFalse(owner.hasSession(target))
      assertTrue(prefs.hasGatewayProxyCredentials(second.stableId))
    } finally {
      owner.signOut(target)
      ReflectionHelpers.setField(owner, "profiles", platform)
    }
  }

  @Test
  fun manualEditorPreservesTheActiveGatewayMountWhenTwoPathsShareOneServer() {
    showGateway()
    val mounted = GatewayEndpoint.manual("gateway.example.test", 8443, true, "/team%20space")
    composeRule.runOnIdle {
      prefs.setManualHost(mounted.host)
      prefs.setManualPort(mounted.port)
      prefs.setManualTls(true)
      for (endpoint in listOf(GatewayEndpoint.manual(mounted.host, mounted.port, true, "/other"), mounted)) {
        prefs.gatewayRegistry.upsert(GatewayRegistryEntry(endpoint.stableId, GatewayRegistryEntryKind.MANUAL, endpoint.name, endpoint.host, endpoint.port, true, contextPath = endpoint.contextPath))
      }
      prefs.gatewayRegistry.setActive(mounted.stableId)
    }
    openManualSettings()
    composeRule.onNodeWithContentDescription("Gateway URL").performScrollTo()
    capture("mounted-manual-gateway")
    val expected = "https://gateway.example.test:8443/team%20space"
    composeRule.onNode(hasSetTextAction() and hasText(expected)).assertIsDisplayed()
    composeRule.onNodeWithText("Save & Connect").performScrollTo().performClick()
    composeRule.onNode(hasText(expected) and hasAnyAncestor(isDialog())).assertIsDisplayed()
    composeRule.onNodeWithText("Cancel").performClick()
    assertEquals(mounted.stableId, prefs.gatewayRegistry.activeStableId.value)
  }

  @Test
  fun populatedManualFieldsKeepLabelsAndSecretsStayMasked() {
    showGateway()
    openManualSettings()
    val fields =
      listOf(
        Triple("Gateway URL", "https://127.0.0.1:18789", "http://192.168.0.25:18790"),
        Triple("Token", "Token", "synthetic-token"),
        Triple("Bootstrap", "Bootstrap", "synthetic-bootstrap"),
        Triple("Password", "Password", "synthetic-password"),
      )
    for ((_, initial, value) in fields) {
      composeRule.onNode(hasSetTextAction() and hasText(initial)).performScrollTo().performTextReplacement(value)
    }
    composeRule.onNodeWithText("Save & Connect").performScrollTo()
    capture("populated-manual-fields")
    for ((label, _, _) in fields) {
      val field = composeRule.onNodeWithContentDescription(label)
      field.performScrollTo()
      composeRule.onNodeWithText(label, useUnmergedTree = true).assertIsDisplayed()
      field.assert(
        if (label == "Gateway URL") {
          SemanticsMatcher.keyNotDefined(SemanticsProperties.Password)
        } else {
          SemanticsMatcher.keyIsDefined(SemanticsProperties.Password)
        },
      )
    }
    composeRule.runOnIdle {
      assertEquals("Editing is not persistence", "127.0.0.1", prefs.manualHost.value)
      assertEquals(18789, prefs.manualPort.value)
    }
  }

  @Test
  fun setupReplacementStillRequiresConfirmationAndCancelPreservesSavedGateway() {
    showGateway()
    val entries = prefs.gatewayRegistry.entries.value
    val code =
      Base64.getUrlEncoder().withoutPadding().encodeToString(
        """{"url":"ws://127.0.0.1:18789","bootstrapToken":"synthetic-replacement"}""".toByteArray(),
      )
    openManualSettings()
    composeRule.onNode(hasSetTextAction() and hasText("Setup code")).performScrollTo().performTextReplacement(code)
    composeRule.onNodeWithText("Connect").performScrollTo().performClick()
    composeRule.onNodeWithText("Replace gateway setup?").assertIsDisplayed()
    composeRule.onNodeWithText("Cancel").performClick()
    composeRule.onNodeWithText("Replace gateway setup?").assertDoesNotExist()
    composeRule.runOnIdle { assertEquals(entries, prefs.gatewayRegistry.entries.value) }
  }

  @Test
  fun technicalDisclosuresAnnounceExpansionRatherThanSelection() {
    showGateway()
    for (label in listOf("Discovered", "Diagnostics", "Manual Gateway")) {
      val disclosure = composeRule.onNode(hasText(label) and hasClickAction())
      disclosure.performScrollTo()
      disclosure.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Collapsed"))
      disclosure.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
      disclosure.performClick()
      disclosure.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Expanded"))
      disclosure.performScrollTo().performClick()
      disclosure.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Collapsed"))
    }
  }

  @Test
  fun httpsUrlEditorDoesNotRequireASeparatePort() {
    showGateway()
    composeRule.runOnIdle {
      prefs.setManualHost("gateway.example.test")
      prefs.setManualPort(443)
      prefs.setManualTls(true)
    }
    openManualSettings()
    composeRule.onNodeWithContentDescription("Gateway URL").performScrollTo()
    capture("phone-url")
    composeRule.onNodeWithContentDescription("Gateway URL").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Port").assertDoesNotExist()
    composeRule.onNode(hasSetTextAction() and hasText("https://gateway.example.test")).assertIsDisplayed()
  }

  private fun openManualSettings() {
    // Baseline already renders the form; the candidate discloses the same replacement action.
    if (composeRule.onAllNodes(hasSetTextAction() and hasText("Setup code")).fetchSemanticsNodes().isEmpty()) {
      composeRule.onNodeWithText("Manual Gateway").performScrollTo().performClick()
    }
  }

  private fun capture(
    name: String,
    dialog: Boolean = false,
  ) {
    val directory = File("build/outputs/gateway-settings-proof", UUID.randomUUID().toString())
    check(directory.mkdirs())
    val image = (if (dialog) composeRule.onNode(isDialog()) else composeRule.onRoot()).captureToImage().asAndroidBitmap()
    assertTrue("Capture must include the full nonzero screen", image.width >= 360 && image.height >= 700)
    if (name == "phone-url") {
      System.getenv("OPENCLAW_PHONE_UX_PROOF_DIR")?.let { root ->
        val phase = System.getenv("OPENCLAW_PHONE_UX_PROOF_PHASE") ?: "after"
        File(root, "gateway-$phase-portrait.png").apply { parentFile?.mkdirs() }.outputStream().use {
          check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
      }
    }
    val file = File(directory, "$name.png")
    file.outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    println("Gateway settings proof: " + file.absolutePath)
  }

  private fun showGateway(connected: Boolean = false) {
    app = RuntimeEnvironment.getApplication() as NodeApp
    previousRuntime = app.peekRuntime()
    prefs = SecurePrefs(app, app.getSharedPreferences("gateway-settings-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setManualHost("127.0.0.1")
    prefs.setManualPort(18789)
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = "manual|127.0.0.1|18789",
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Local QA Gateway",
        host = "127.0.0.1",
        port = 18789,
        tls = false,
      ),
    )
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = app.browserSessions)
    if (connected) {
      prefs.gatewayRegistry.setActive("manual|127.0.0.1|18789")
    } else {
      runtime.disconnect()
    }
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle()).also { models.put("gateway", it) }
    composeRule.setContent { ClawDesignTheme { SettingsDetailScreen(model, SettingsRoute.Gateway, onBack = {}) } }
  }
}
