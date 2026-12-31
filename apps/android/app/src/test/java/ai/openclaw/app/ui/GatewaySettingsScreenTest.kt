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
import ai.openclaw.app.gateway.admitBrowserOperator
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.gateway.browserTestPrefs
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gateway.withBrowserRuntime
import ai.openclaw.app.gatewayRegistryEntry
import ai.openclaw.app.ui.chat.PendingAttachment
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.graphics.Bitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isEnabled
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
import okhttp3.HttpUrl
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

  private val profiles = BrowserSessionLifecycleTest.Profiles()

  private fun withBrowserGateway(
    vararg signOut: HttpUrl,
    test: (ReverseProxyBrowserSessions) -> Unit,
  ) {
    showGateway()
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")
    try {
      composeRule.runOnIdle { ReflectionHelpers.setField(owner, "profiles", profiles) }
      test(owner)
    } finally {
      composeRule.runOnIdle {
        try {
          signOut.forEach { owner.signOut(it) }
        } finally {
          ReflectionHelpers.setField(owner, "profiles", platform)
        }
      }
    }
  }

  private fun admitOperator(
    login: ReverseProxyBrowserSessions.Attempt,
    endpoint: GatewayEndpoint,
  ) {
    runBlocking { app.browserSessions.admitBrowserOperator(login, endpoint) }
    app.browserSessions.cancel(login)
  }

  @Test
  fun forgottenBrowserAccountIsNotOfferedWhenTheAddressIsAddedAgain() {
    val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, tlsEnabled = true, contextPath = "/team")
    val target = "https://gateway.example.test/team".toHttpUrl()
    val entry = gatewayRegistryEntry(endpoint, null).copy(name = "Team Gateway")
    withBrowserGateway(target) { owner ->
      composeRule.runOnIdle {
        val original = model.pairedGateways.value.single()
        prefs.gatewayRegistry.remove(original.stableId)
        prefs.gatewayRegistry.upsert(entry)
        admitOperator(owner.begin(target), endpoint)
      }
      openLogin("Team Gateway")
      composeRule.onNodeWithText("Sign out of saved browser session").performScrollTo().assertIsDisplayed()
      back()
      composeRule.onNodeWithText("Forget Gateway").performScrollTo().performClick()
      composeRule.onNodeWithText("Forget Team Gateway?").assertIsDisplayed()
      composeRule.onNodeWithText("Forget").performClick()
      drainWithMainLooper { withTimeout(10_000) { prefs.gatewayRegistry.entries.first { it.isEmpty() } } }
      composeRule.onNodeWithText("Saved Gateways").assertDoesNotExist()
      composeRule.runOnIdle { prefs.gatewayRegistry.upsert(entry) }
      openLogin("Team Gateway")
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().assertIsDisplayed()
      capture("readded-browser-gateway")
      composeRule.onNodeWithText("None").assertIsDisplayed()
      composeRule.onNodeWithText("Sign out of saved browser session").assertDoesNotExist()
      assertFalse(owner.hasSession(target))
    }
  }

  @Test
  fun savedBrowserSignoutIsReachableAfterAutomaticReturnAndRetiresOnlyThatGateway() {
    val target = "https://127.0.0.1:18789/".toHttpUrl()
    val other = "https://other.example.test/".toHttpUrl()
    withBrowserGateway(target, other) { owner ->
      composeRule.runOnIdle {
        val entry = model.pairedGateways.value.single()
        prefs.gatewayRegistry.upsert(entry.copy(tls = true))
        for (url in listOf(target, other)) {
          admitOperator(owner.begin(url), GatewayEndpoint.manual(url.host, url.port, true))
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
      openLogin()
      composeRule.onNodeWithText("Sign in with browser").performScrollTo()
      capture("saved-browser-signout")
      composeRule.onNodeWithText("Proxy authentication").performScrollTo().performClick()
      composeRule.onNodeWithText("Remove login").performScrollTo().performClick()
      composeRule.onNodeWithText("Change proxy login?").assertIsDisplayed()
      composeRule.onNode(hasText("Cancel") and hasAnyAncestor(hasAnyDescendant(hasText("Change proxy login?")))).performClick()
      composeRule.onNodeWithText("Cancel").performClick()
      assertTrue(owner.hasSession(target))
      assertEquals("Unsent in the previous account", model.chatComposerState.textDrafts[currentOwner])
      composeRule.onNodeWithText("Browser sign-in").assertIsDisplayed()
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().performClick()
      composeRule.onNodeWithText("Replace browser sign-in?").assertIsDisplayed()
      composeRule.onNodeWithText("unsent drafts", substring = true).assertIsDisplayed()
      capture("replace-browser-login", dialog = true)
      composeRule.onNodeWithText("Cancel").performClick()
      assertTrue(owner.hasSession(target))
      assertEquals("Unsent in the previous account", model.chatComposerState.textDrafts[currentOwner])
      composeRule
        .onNodeWithText("Sign out of saved browser session")
        .performScrollTo()
        .assertIsDisplayed()
        .performClick()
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
        composeRule.onNodeWithText("Sign in with browser").assertIsNotEnabled()
      } finally {
        cleanup.unlock()
      }
      drainWithMainLooper {
        withTimeout(10_000) {
          while (owner.hasSession(target) || app.prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()] != "" || app.chatShareDraftQueue.ownerOf(104L) != null) delay(10)
        }
      }
      // The session disappears before the sign-out task re-enables the button on Main.
      composeRule.waitUntil {
        composeRule.onAllNodes(hasText("Sign in with browser") and isEnabled()).fetchSemanticsNodes().size == 1 &&
          composeRule.onAllNodesWithText("Sign out of saved browser session").fetchSemanticsNodes().isEmpty()
      }
      assertFalse(owner.hasSession(target))
      assertTrue(owner.hasSession(other))
      assertEquals(otherProfile, app.prefs.loadBrowserSessionProfiles()[other.browserSessionOrigin()])
      assertEquals(entries, prefs.gatewayRegistry.entries.value)
      assertEquals("", model.chatComposerState.textDrafts[currentOwner])
      assertNull(model.chatComposerState.attachments.value[currentOwner])
      assertNull(app.chatShareDraftQueue.ownerOf(104L))
      assertEquals("Unrelated", model.chatComposerState.textDrafts[otherOwner])
      composeRule.onNodeWithText("Sign in with browser").performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithText("Signed out").assertIsDisplayed()
      capture("signed-out-browser")
      composeRule.onNodeWithText("Sign in with browser").performClick()
      composeRule.onNodeWithText("Use browser sign-in?").assertIsDisplayed()
      capture("confirm-browser-enrollment", dialog = true)
      composeRule.onNodeWithText("Cancel").performClick()
      assertFalse(owner.hasSession(target))
    }
  }

  @Test
  fun restartFinishesInterruptedSignOutWithoutClearingAnotherGateway() {
    val target = "https://gateway.example.test/".toHttpUrl()
    val endpoint = GatewayEndpoint.manual(target.host, target.port, true)
    val other = GatewayEndpoint.manual("other.example.test", 443, true)
    withBrowserGateway { owner ->
      val tokens = DeviceAuthStore(prefs)
      composeRule.runOnIdle {
        for (saved in listOf(endpoint, other)) {
          prefs.gatewayRegistry.upsert(gatewayRegistryEntry(saved, null))
          assertTrue(tokens.saveToken(saved.stableId, "device", "operator", "synthetic"))
        }
        admitOperator(owner.begin(target), endpoint)
      }
      drainWithMainLooper {
        val databases = ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases")
        databases.gatewayCacheDatabase().close()
        assertTrue(runCatching { model.signOutBrowserSession(target) }.isFailure)
      }
      assertFalse(owner.hasSession(target))
      assertEquals("synthetic", tokens.loadToken(endpoint.stableId, "device", "operator"))
      composeRule.onNodeWithText("Signed out").performScrollTo()
      capture("interrupted-browser-cleanup")
      val reopened = ReverseProxyBrowserSessions(prefs, profiles)
      assertFalse(reopened.hasSession(target))
      withBrowserRuntime(prefs, reopened) {
        drainWithMainLooper {
          withTimeout(5_000) {
            while (tokens.loadToken(endpoint.stableId, "device", "operator") != null || prefs.hasPendingBrowserSignOut(target.browserSessionOrigin())) delay(10)
          }
        }
        assertNull(tokens.loadToken(endpoint.stableId, "device", "operator"))
        assertEquals("synthetic", tokens.loadToken(other.stableId, "device", "operator"))
        assertFalse(reopened.hasSession(target))
      }
    }
  }

  @Test
  fun managingAnotherGatewayNeverTouchesTheCurrentOne() {
    showGateway(connected = true)
    val currentId = "manual|127.0.0.1|18789"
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
    val switch = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)
    composeRule.onNodeWithText("Local QA Gateway").performClick()
    composeRule.onNode(switch).assertDoesNotExist()
    back()

    composeRule.onNodeWithText("Other QA Gateway").performClick()
    capture("other-gateway")
    composeRule.onNodeWithText("Disabled").assertIsDisplayed()
    composeRule.onNode(switch).assertIsOff().performClick()
    composeRule.onNode(switch).assertIsOn()
    composeRule.runOnIdle { assertTrue(otherId in prefs.gatewayRegistry.connectedStableIds.value) }
    composeRule.onNodeWithText("Connection details").performClick()
    composeRule.onNodeWithText("ws://127.0.0.2:18789").assertIsDisplayed()
    composeRule.onNodeWithText("Default agent").assertDoesNotExist()
    back()

    composeRule.onNodeWithText("Rename").performClick()
    composeRule.onNode(hasSetTextAction()).performTextReplacement("Renamed QA Gateway")
    composeRule.onNodeWithText("Save").performClick()
    composeRule.waitUntil { composeRule.onAllNodesWithText("Renamed QA Gateway").fetchSemanticsNodes().isNotEmpty() }

    composeRule.onNodeWithText("Forget Gateway").performScrollTo().performClick()
    composeRule.onNodeWithText("Forget Renamed QA Gateway?").assertIsDisplayed()
    composeRule.onNodeWithText("Cancel").performClick()
    composeRule.onNodeWithText("Forget Gateway").performScrollTo().performClick()
    composeRule.onNodeWithText("Forget").performClick()
    drainWithMainLooper { withTimeout(10_000) { prefs.gatewayRegistry.entries.first { it.size == 1 } } }
    composeRule.runOnIdle {
      assertEquals(
        currentId,
        prefs.gatewayRegistry.entries.value
          .single()
          .stableId,
      )
      assertEquals(currentId, prefs.gatewayRegistry.activeStableId.value)
    }
  }

  @Test
  fun unchangedRenameSaveStillFollowsAutomaticNameUpdates() {
    showGateway()
    val original =
      prefs.gatewayRegistry.entries.value
        .single()
    composeRule.onNodeWithText("Local QA Gateway").performClick()
    composeRule.onNodeWithText("Rename").performScrollTo().performClick()
    capture("unchanged-rename")
    composeRule.onNodeWithText("Save").performClick()
    composeRule.waitUntil { composeRule.onAllNodesWithText("Rename Gateway").fetchSemanticsNodes().isEmpty() }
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
  fun savedGatewaysPrecedeWaysToAddOneAndDetailsStayBehindTheEntry() {
    showGateway()
    capture("gateway-list")
    composeRule.onNodeWithText("Connect").assertIsDisplayed()
    val saved = composeRule.onNodeWithText("Local QA Gateway").getUnclippedBoundsInRoot()
    val add = composeRule.onNodeWithText("Add Gateway").getUnclippedBoundsInRoot()
    assertTrue("Saved Gateways precede ways to add one", saved.bottom <= add.top)
    composeRule.onNodeWithText("Phone instance ID").assertDoesNotExist()

    val entries = prefs.gatewayRegistry.entries.value
    composeRule.onNodeWithText("Scan QR code").performScrollTo().performClick()
    composeRule.runOnIdle {
      assertNotNull(model.gatewayAdditionRequest.value)
      assertEquals(entries, prefs.gatewayRegistry.entries.value)
      model.dismissGatewayAddition(requireNotNull(model.gatewayAdditionRequest.value))
    }
    composeRule.onNodeWithText("Local QA Gateway").performScrollTo().performClick()
    composeRule.onNodeWithText("Connection details").performClick()
    capture("connection-details")
    composeRule.onNodeWithText("Phone instance ID").performScrollTo().assertIsDisplayed()
    composeRule.onNodeWithText("Diagnose").assertIsDisplayed()
  }

  @Test
  fun invalidSetupCodeShowsErrorBesideItsActionWithoutChangingSavedSettings() {
    showGateway()
    openPage("Enter setup code")
    val entries = prefs.gatewayRegistry.entries.value
    val code = composeRule.onNode(hasSetTextAction() and hasText("Setup code"))
    code.performScrollTo().performTextReplacement("not a setup code")
    val connect = composeRule.onNodeWithText("Connect").performClick()
    val message = "Enter a valid setup code or gateway address."
    val error = composeRule.onNodeWithText(message)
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
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
      val endpoint = GatewayEndpoint.manual("127.0.0.1", server.localPort, true, "/team")
      val target = gatewayProxyDestination(endpoint)
      val draft = ChatComposerOwner(endpoint.stableId, "main", "main")
      withBrowserGateway(target) { owner ->
        try {
          composeRule.runOnIdle {
            prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null).copy(name = "Saved"))
            admitOperator(owner.begin(target, endpoint), endpoint)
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
        }
      }
    }
  }

  @Test
  fun cancelledBrowserReplacementStillRetiresOldDraftsOnDirectLogin() {
    val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, true, "/team")
    val target = "https://gateway.example.test/team".toHttpUrl()
    val draft = ChatComposerOwner(endpoint.stableId, "main", "main")
    withBrowserGateway(target) { owner ->
      composeRule.runOnIdle {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null).copy(name = "Team"))
        admitOperator(owner.begin(target, endpoint), endpoint)
        model.chatComposerState.textDrafts[draft] = "Previous account"
        owner.cancel(owner.begin(target, endpoint))
      }
      assertFalse(owner.hasSession(target))
      drainWithMainLooper { assertEquals(GatewayProxySaveResult.SAVED, model.saveGatewayProxyCredentials(endpoint, null)) }
      assertEquals("", model.chatComposerState.textDrafts[draft])
    }
  }

  @Test
  fun leavingBrowserAuthenticationClearsOnlyTheChangedMountBeforeReconnect() {
    val first = GatewayEndpoint.manual("gateway.example.test", 443, true, "/one")
    val second = GatewayEndpoint.manual(first.host, first.port, true, "/two")
    val target = "https://gateway.example.test/one".toHttpUrl()
    val a = ChatComposerOwner(first.stableId, "main", "main")
    val b = ChatComposerOwner(second.stableId, "main", "main")
    withBrowserGateway(target) { owner ->
      for (item in listOf(first, second)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(item, null).copy(name = "Shared"))
      }
      admitOperator(owner.begin(target, first), first)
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
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      }
      prefs.gatewayRegistry.setActive(mounted.stableId)
    }
    openPage("Set up manually")
    composeRule.onNodeWithContentDescription("Gateway URL").performScrollTo()
    capture("mounted-manual-gateway")
    val expected = "https://gateway.example.test:8443/team%20space"
    composeRule.onNode(hasSetTextAction() and hasText(expected)).assertIsDisplayed()
    composeRule.onNodeWithText("Save & connect").performClick()
    composeRule.onNode(hasText(expected) and hasAnyAncestor(isDialog())).assertIsDisplayed()
    composeRule.onNodeWithText("Cancel").performClick()
    assertEquals(mounted.stableId, prefs.gatewayRegistry.activeStableId.value)
  }

  @Test
  fun populatedManualFieldsKeepLabelsAndSecretsStayMasked() {
    showGateway()
    openPage("Set up manually")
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
    composeRule.onNodeWithText("Save & connect").assertIsDisplayed()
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
    openPage("Enter setup code")
    composeRule.onNode(hasSetTextAction() and hasText("Setup code")).performScrollTo().performTextReplacement(code)
    composeRule.onNodeWithText("Connect").performClick()
    composeRule.onNodeWithText("Replace gateway setup?").assertIsDisplayed()
    composeRule.onNodeWithText("Cancel").performClick()
    composeRule.onNodeWithText("Replace gateway setup?").assertDoesNotExist()
    composeRule.runOnIdle { assertEquals(entries, prefs.gatewayRegistry.entries.value) }
  }

  @Test
  fun httpsUrlEditorDoesNotRequireASeparatePort() {
    showGateway()
    composeRule.runOnIdle {
      prefs.setManualHost("gateway.example.test")
      prefs.setManualPort(443)
      prefs.setManualTls(true)
    }
    openPage("Set up manually")
    composeRule.onNodeWithContentDescription("Gateway URL").performScrollTo()
    capture("phone-url")
    composeRule.onNodeWithContentDescription("Gateway URL").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Port").assertDoesNotExist()
    composeRule.onNode(hasSetTextAction() and hasText("https://gateway.example.test")).assertIsDisplayed()
  }

  private fun openPage(row: String) {
    composeRule.onNodeWithText(row).performScrollTo().performClick()
  }

  private fun openLogin(gateway: String = "Local QA Gateway") {
    openPage(gateway)
    openPage("Proxy login")
  }

  private fun back() {
    composeRule.onNodeWithContentDescription("Back").performClick()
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
    prefs = app.browserTestPrefs()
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
