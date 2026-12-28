package ai.openclaw.app

import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.ui.chat.ChatScrollFollowTarget
import ai.openclaw.app.ui.chat.PreviousChatReader
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Looper
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowApplication
import org.robolectric.shadows.ShadowContentResolver
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MainActivityLifecycleTest {
  @Test
  fun pendingIntentRouterUsesLatestIntentBeforeActivation() {
    val router = MainActivityPendingIntentRouter()
    val initial = Intent("initial")
    val replacement = Intent("replacement")
    val routed = mutableListOf<Intent>()

    router.setInitialIntent(initial)
    router.onNewIntent(replacement, routed::add)

    assertTrue(router.activate(routed::add))
    assertEquals(listOf(replacement), routed)
    assertFalse(router.activate(routed::add))
    assertEquals(listOf(replacement), routed)
  }

  @Test
  fun pendingIntentRouterRoutesImmediatelyAfterActivation() {
    val router = MainActivityPendingIntentRouter()
    val routed = mutableListOf<Intent>()
    val next = Intent("next")

    assertTrue(router.activate(routed::add))
    router.onNewIntent(next, routed::add)
    router.setInitialIntent(Intent("ignored"))

    assertEquals(listOf(next), routed)
  }

  @Test
  fun pendingIntentRouterQueuesRapidColdStartShares() {
    val router = MainActivityPendingIntentRouter()
    val first = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "first")
    val second = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "second")
    val routed = mutableListOf<Intent>()

    router.setInitialIntent(first)
    assertTrue(router.onNewIntent(second, routed::add))

    assertTrue(router.activate(routed::add))
    assertEquals(listOf(first, second), routed)
  }

  @Test
  fun pendingIntentRouterDiscardsOnlyRecreatedInitialIntent() {
    val router = MainActivityPendingIntentRouter()
    val routed = mutableListOf<Intent>()

    router.setInitialIntent(Intent("recreated"))
    router.discardInitialIntent()

    assertTrue(router.activate(routed::add))
    assertTrue(routed.isEmpty())
  }

  @Test
  fun pendingIntentRouterKeepsNewIntentAcrossRecreationGate() {
    val router = MainActivityPendingIntentRouter()
    val routed = mutableListOf<Intent>()
    val replacement = Intent("replacement")

    router.setInitialIntent(Intent("recreated"))
    router.onNewIntent(replacement, routed::add)
    router.discardInitialIntent()

    assertTrue(router.activate(routed::add))
    assertEquals(listOf(replacement), routed)
  }

  @Test
  fun pendingIntentRouterRetainsShareOverflowUntilViewModelActivation() {
    val router = MainActivityPendingIntentRouter()
    val routed = mutableListOf<Intent>()
    repeat(MAX_PENDING_CHAT_SHARES) { index ->
      val share = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "share-$index")
      if (index == 0) {
        router.setInitialIntent(share)
      } else {
        assertTrue(router.onNewIntent(share, routed::add))
      }
    }

    assertFalse(
      router.onNewIntent(
        Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "overflow"),
        routed::add,
      ),
    )

    assertTrue(router.activate(routed::add))
    assertEquals(MAX_PENDING_CHAT_SHARES, routed.size)
    assertEquals(1, router.takeShareOverflowCount())
    assertEquals(0, router.takeShareOverflowCount())
  }

  @Test
  fun initialIntentGateDistinguishesRecreationFromProcessRestoration() {
    val retainedGate = MainActivityInitialIntentGate()

    assertTrue(retainedGate.claim())
    assertFalse(retainedGate.claim())
    assertTrue(MainActivityInitialIntentGate().claim())
  }

  @Test
  @Config(shadows = [StartupApplication::class])
  fun retainedLaunchStartsRuntimeOffMainBeforeRoutingSharedText() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val startup = Shadow.extract<StartupApplication>(app)
    val gateway = "retained-gateway"
    val session = "agent:scout:reading"
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.DISCOVERED, "Reading"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.setOnboardingCompleted(true)
    val model = MainViewModel(app, app.prefs, SavedStateHandle())
    val models = ViewModelStore().apply { put("reader", model) }
    var firstReader: Pair<String, String?>? = null
    try {
      model.viewModelScope.launch {
        model.restoreChatSession(gateway, session, "scout")
        firstReader = model.chatSessionKey.value to model.chatSessionOwnerAgentId.value
        model.handleShareLaunchIntent(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Reading note"))
      }
      assertTrue(waitUntil { app.chatShareDraftQueue.size() == 1 })
      assertNotSame(Looper.getMainLooper().thread, checkNotNull(startup.firstRuntimeThread))
      assertEquals(session to "scout", firstReader)
      val draft =
        app.chatShareDraftQueue.queued.value
          .single()
      assertEquals("Reading note", draft.text)
      val owner = checkNotNull(app.chatShareDraftQueue.ownerOf(draft.id))
      assertEquals(gateway, owner.gatewayStableId)
      assertEquals(session, owner.sessionKey)
      assertEquals("scout", owner.agentId)
    } finally {
      models.clear()
      app.chatShareDraftQueue.clear()
      app.peekRuntime()?.let(::closeNodeRuntimeTestFixture)
      bindNodeRuntimeTestFixture(app, null)
    }
  }

  @Test
  @Config(shadows = [StartupApplication::class])
  fun previousReaderSurvivesAProvisionalMainButNotAnotherSelection() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val gateway = "retained-gateway"
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.DISCOVERED, "Reading"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.setOnboardingCompleted(true)
    val runtime = app.ensureRuntime()
    val session = runtime.mainSessionKey.value
    val owner = ChatComposerOwner(gateway, "main", session)
    val saved = previousReader("$gateway|main|$session")
    val model = MainViewModel(app, app.prefs, SavedStateHandle())
    val models = ViewModelStore().apply { put("previous", model) }
    try {
      runtime.chat.onGatewayScopeChanging()
      assertEquals("main", runtime.chat.sessionKey.value)
      val restored = model.viewModelScope.launch { model.restorePreviousChatReader(saved) }
      assertTrue(waitUntil { restored.isCompleted })
      assertEquals(session, model.chatSessionKey.value)
      assertEquals(HomeDestination.Chat, model.requestedHomeDestination.value)
      assertNull(model.previousChatReaderFor(owner.copy(sessionKey = "main")))
      val reader = checkNotNull(model.previousChatReaderFor(owner))
      assertEquals("message:row-20", reader.state.readingItemKey)
      assertEquals(23, reader.state.readingOffset)
      model.clearRequestedHomeDestination()
      model.switchChatSession("agent:main:newer", "main")
      val repeated = model.viewModelScope.launch { model.restorePreviousChatReader(saved) }
      assertTrue(waitUntil { repeated.isCompleted })
      assertEquals("agent:main:newer", runtime.chat.sessionKey.value)
      assertNull(model.requestedHomeDestination.value)
      model.switchChatSession(session, "main")
      assertNull(model.previousChatReaderFor(owner))
    } finally {
      models.clear()
      closeNodeRuntimeTestFixture(runtime)
      bindNodeRuntimeTestFixture(app, null)
    }
  }

  @Test
  @Config(shadows = [StartupApplication::class])
  fun previousReaderUsesTheCachedConversationAndItsAgentInsteadOfMain() = checkPreviousConversation(cached = true)

  @Test
  @Config(shadows = [StartupApplication::class])
  fun previousReaderUsesTheVerifiedCurrentChatBeforeItsListIsCached() = checkPreviousConversation(cached = false)

  @Test
  @Config(shadows = [StartupApplication::class])
  fun previousReaderReopensTheCachedConversationAtLatestContent() = checkPreviousConversation(cached = true, following = true)

  private fun checkPreviousConversation(
    cached: Boolean,
    following: Boolean = false,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val gateway = "manual|harbor.example.test|443"
    val session = "agent:scout:dashboard:reef"
    val owner = ChatComposerOwner(gateway, "scout", session)
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.MANUAL, "Harbor"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.gatewayRegistry.setConnectionEnabled(gateway, false)
    app.prefs.setOnboardingCompleted(true)
    AndroidClientDatabases.inMemory(app).use { databases ->
      val cache = databases.transcriptCache()
      runBlocking {
        cache.saveLastDefaultAgentId(gateway, "main")
        cache.saveSessions(gateway, "main", listOf(ChatSessionEntry("agent:main:dashboard:reef", 100L)))
        if (cached) cache.saveSessions(gateway, "scout", listOf(ChatSessionEntry(session, 50L)))
      }
      val runtime = NodeRuntime(app, app.prefs, cache)
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, app.prefs, SavedStateHandle())
      val models = ViewModelStore().apply { put("cached", model) }
      try {
        if (!cached) {
          model.setForeground(true)
          assertTrue(waitUntil { model.runtimeInitialized.value })
          runtime.chat.switchSession(session, "scout", rememberSelection = false)
          assertTrue(waitUntil { model.captureChatShareOwner() == owner })
          assertTrue(runBlocking { cache.loadSessionOwners(gateway).none { it.key == session } })
        }
        val saved = savedReader("$gateway|scout|$session", following)
        val restored = model.viewModelScope.launch { if (saved != null) model.restorePreviousChatReader(saved) }
        assertTrue(waitUntil { restored.isCompleted })
        assertEquals(session, model.chatSessionKey.value)
        assertEquals("scout", model.chatSessionOwnerAgentId.value)
        assertEquals(HomeDestination.Chat, model.requestedHomeDestination.value)
        val reader = checkNotNull(model.previousChatReaderFor(owner)).state
        if (following) {
          assertEquals(ChatScrollFollowTarget.LatestContent, reader.followTarget)
          assertNull(reader.readingItemKey)
        } else {
          assertEquals(23, reader.readingOffset)
        }
      } finally {
        models.clear()
        closeNodeRuntimeTestFixture(runtime)
        bindNodeRuntimeTestFixture(app, null)
      }
    }
  }

  @Test
  @Config(shadows = [StartupApplication::class])
  fun notificationTakesPriorityBeforeLegacyReaderActivation() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val gateway = "retained-gateway"
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.DISCOVERED, "Harbor"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.setOnboardingCompleted(true)
    val runtime = app.ensureRuntime()
    val session = runtime.mainSessionKey.value
    val model = MainViewModel(app, app.prefs, SavedStateHandle())
    val models = ViewModelStore().apply { put("notification", model) }
    try {
      val router = MainActivityPendingIntentRouter()
      val store = ConversationNotificationLaunchStore()
      val target = ConversationNotificationTarget(gateway, "scout", "agent:scout:dashboard:harbor", "arrival")
      router.setInitialIntent(Intent(Intent.ACTION_MAIN))
      assertFalse(router.hasExplicitDestination(store))
      router.onNewIntent(conversationNotificationMainIntent(app, store.put(target))) { error("not active") }
      assertFalse(router.hasExplicitDestination(ConversationNotificationLaunchStore()))
      assertTrue(router.hasExplicitDestination(store))
      val saved = previousReader("$gateway|main|$session")
      val attempt = model.viewModelScope.launch { model.restorePreviousChatReader(saved) { router.hasExplicitDestination(store) } }
      assertTrue(waitUntil { attempt.isCompleted })
      assertNull(model.requestedHomeDestination.value)
      assertNull(model.previousChatReaderFor(ChatComposerOwner(gateway, "main", session)))
      val routed = mutableListOf<ConversationNotificationTarget?>()
      assertTrue(router.activate { routed.add(parseConversationNotificationLaunchIntent(it, store::take)) })
      assertEquals(listOf(target), routed)
      assertFalse(router.hasExplicitDestination(store))
    } finally {
      models.clear()
      closeNodeRuntimeTestFixture(runtime)
      bindNodeRuntimeTestFixture(app, null)
    }
  }

  @Test
  @Config(shadows = [StartupApplication::class])
  fun consumedNotificationDoesNotSuppressLegacyReaderRestoration() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val gateway = "retained-gateway"
    app.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.DISCOVERED, "Harbor"))
    app.prefs.gatewayRegistry.setActive(gateway)
    app.prefs.setOnboardingCompleted(true)
    val runtime = app.ensureRuntime()
    val session = runtime.mainSessionKey.value
    val model = MainViewModel(app, app.prefs, SavedStateHandle())
    val models = ViewModelStore().apply { put("recreated", model) }
    try {
      val store = app.conversationNotificationLaunchStore
      val target = ConversationNotificationTarget(gateway, "main", session, "arrival")
      val launch = conversationNotificationMainIntent(app, store.put(target))
      assertEquals(target, parseConversationNotificationLaunchIntent(launch, store::take))
      val router = MainActivityPendingIntentRouter()
      router.setInitialIntent(launch)
      val saved = previousReader("$gateway|main|$session")
      val restored = model.viewModelScope.launch { model.restorePreviousChatReader(saved) { router.hasExplicitDestination(store) } }
      assertTrue(waitUntil { restored.isCompleted })
      assertEquals(HomeDestination.Chat, model.requestedHomeDestination.value)
      val reader = checkNotNull(model.previousChatReaderFor(ChatComposerOwner(gateway, "main", session)))
      assertEquals("message:row-20", reader.state.readingItemKey)
      assertEquals(23, reader.state.readingOffset)
      assertTrue(router.activate { assertNull(parseConversationNotificationLaunchIntent(it, store::take)) })
    } finally {
      models.clear()
      closeNodeRuntimeTestFixture(runtime)
      bindNodeRuntimeTestFixture(app, null)
    }
  }

  private fun previousReader(owner: String): PreviousChatReader = checkNotNull(savedReader(owner, following = false))

  private fun savedReader(
    owner: String,
    following: Boolean,
  ): PreviousChatReader? {
    val previous =
      if (following) {
        listOf(true, owner, true, "LatestContent", false, false, "", false, "", false, "", "", 0)
      } else {
        listOf(true, owner, true, "", true, false, "", false, "", false, "", "message:row-20", 23)
      }
    val values =
      mapOf(
        "navigation" to listOf(listOf("Chat", "Home", "", "false", "main")),
        "reader" to listOf(mutableStateOf(previous)),
      )
    return PreviousChatReader.read(SaveableStateRegistry(values) { true })
  }

  @Implements(NodeApp::class, isInAndroidSdk = false)
  class StartupApplication : ShadowApplication() {
    @RealObject private lateinit var app: NodeApp

    @Volatile var firstRuntimeThread: Thread? = null
    private val testPrefs by lazy { SecurePrefs(app, app.getSharedPreferences("retained-launch", Context.MODE_PRIVATE)) }

    @Implementation
    protected fun getPrefs(): SecurePrefs = testPrefs

    @Implementation
    protected fun ensureRuntime(): NodeRuntime {
      if (firstRuntimeThread == null) firstRuntimeThread = Thread.currentThread()
      return Shadow.directlyOn<NodeRuntime, NodeApp>(app, NodeApp::class.java, "ensureRuntime")
    }
  }

  @Test
  fun blockedShareMimeResolutionSurvivesActivityRecreation() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    app.chatShareDraftQueue.clear()
    val resolverEntered = CountDownLatch(1)
    val releaseResolver = CountDownLatch(1)
    ShadowContentResolver.registerProviderInternal(
      "blocked-share",
      BlockingMimeProvider(resolverEntered, releaseResolver),
    )
    val sharedUri = Uri.parse("content://blocked-share/document")
    val shareIntent =
      Intent(Intent.ACTION_SEND)
        .setType("*/*")
        .putExtra(Intent.EXTRA_STREAM, sharedUri)
    val controller =
      Robolectric
        .buildActivity(MainActivity::class.java)
        .create()
        .start()
        .resume()
    val activity = controller.get()
    val prefs =
      SecurePrefs(
        app,
        securePrefsOverride =
          app.getSharedPreferences(
            "share-recreation-test-${UUID.randomUUID()}",
            Context.MODE_PRIVATE,
          ),
      )
    val viewModel = MainViewModel(app, prefs, SavedStateHandle())
    val expectedOwner = viewModel.captureChatShareOwner()
    assertTrue(viewModel.claimInitialIntentRouting())
    val handleLaunchIntent =
      MainActivity::class.java
        .getDeclaredMethod("handleLaunchIntent", MainViewModel::class.java, Intent::class.java)
        .apply { isAccessible = true }

    handleLaunchIntent.invoke(activity, viewModel, shareIntent)
    assertTrue(resolverEntered.await(5, TimeUnit.SECONDS))

    controller.pause().stop().destroy()
    assertFalse(viewModel.claimInitialIntentRouting())
    releaseResolver.countDown()

    assertTrue(waitUntil { app.chatShareDraftQueue.size() == 1 })
    val draft =
      app.chatShareDraftQueue.queued.value
        .single()
    assertEquals(listOf(sharedUri), draft.attachments.map(SharedAttachment::uri))
    assertEquals(expectedOwner, app.chatShareDraftQueue.ownerOf(draft.id))
  }

  @Test
  fun runtimeStaysForegroundAcrossConfigurationRecreation() {
    assertFalse(shouldNotifyRuntimeBackgrounded(isChangingConfigurations = true))
    assertTrue(shouldNotifyRuntimeBackgrounded(isChangingConfigurations = false))
  }

  @Test
  fun topResumedPermissionHostRefreshesAuthorityAfterActivation() {
    val events = mutableListOf<String>()

    updateTopResumedPermissionHost(
      isTopResumedActivity = true,
      activate = { events += "activate" },
      deactivate = { events += "deactivate" },
      refreshPermissionSurface = { events += "refresh" },
    )
    updateTopResumedPermissionHost(
      isTopResumedActivity = false,
      activate = { events += "activate" },
      deactivate = { events += "deactivate" },
      refreshPermissionSurface = { events += "refresh" },
    )

    assertEquals(listOf("activate", "refresh", "deactivate"), events)
  }

  @Test
  fun runtimeUiStarterWaitsForReadinessAndStartsOnce() {
    val starter = MainActivityRuntimeUiStarter()
    var attachCount = 0
    var serviceCount = 0

    starter.onRuntimeInitialized(
      ready = false,
      startRuntimeUi = true,
      attachRuntimeUi = { attachCount += 1 },
      startNodeService = { serviceCount += 1 },
    )
    starter.onRuntimeInitialized(
      ready = true,
      startRuntimeUi = true,
      attachRuntimeUi = { attachCount += 1 },
      startNodeService = { serviceCount += 1 },
    )
    starter.onRuntimeInitialized(
      ready = true,
      startRuntimeUi = true,
      attachRuntimeUi = { attachCount += 1 },
      startNodeService = { serviceCount += 1 },
    )

    assertEquals(1, attachCount)
    assertEquals(1, serviceCount)
  }

  @Test
  fun runtimeUiStarterCompletesWithoutSideEffectsForScreenshotFixture() {
    val starter = MainActivityRuntimeUiStarter()
    var attachCount = 0
    var serviceCount = 0

    starter.onRuntimeInitialized(
      ready = true,
      startRuntimeUi = false,
      attachRuntimeUi = { attachCount += 1 },
      startNodeService = { serviceCount += 1 },
    )
    starter.onRuntimeInitialized(
      ready = true,
      startRuntimeUi = true,
      attachRuntimeUi = { attachCount += 1 },
      startNodeService = { serviceCount += 1 },
    )

    assertEquals(0, attachCount)
    assertEquals(0, serviceCount)
  }

  @Test
  fun recreatedRuntimeUiStarterCannotRestartSuppressedServiceUntilExplicitResume() {
    val app = RuntimeEnvironment.getApplication()
    val appShadow = shadowOf(app)
    NodeForegroundService.resume(app, startNow = false)

    try {
      NodeForegroundService.stop(app)
      assertEquals(NodeForegroundService::class.java.name, appShadow.nextStoppedService.component?.className)

      repeat(2) {
        MainActivityRuntimeUiStarter().onRuntimeInitialized(
          ready = true,
          startRuntimeUi = true,
          attachRuntimeUi = {},
          startNodeService = { NodeForegroundService.start(app) },
        )
      }

      assertNull(appShadow.nextStartedService)

      NodeForegroundService.resume(app, startNow = true)
      assertEquals("ai.openclaw.app.action.RESUME", appShadow.nextStartedService.action)
    } finally {
      NodeForegroundService.resume(app, startNow = false)
    }
  }

  private fun waitUntil(
    timeoutMillis: Long = 2_000,
    predicate: () -> Boolean,
  ): Boolean {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
    while (System.nanoTime() < deadline) {
      shadowOf(Looper.getMainLooper()).idle()
      if (predicate()) return true
      Thread.sleep(10)
    }
    shadowOf(Looper.getMainLooper()).idle()
    return predicate()
  }

  private class BlockingMimeProvider(
    private val entered: CountDownLatch,
    private val release: CountDownLatch,
  ) : ContentProvider() {
    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String {
      entered.countDown()
      check(release.await(5, TimeUnit.SECONDS))
      return "application/pdf"
    }

    override fun query(
      uri: Uri,
      projection: Array<out String>?,
      selection: String?,
      selectionArgs: Array<out String>?,
      sortOrder: String?,
    ): Cursor? = null

    override fun insert(
      uri: Uri,
      values: ContentValues?,
    ): Uri? = null

    override fun delete(
      uri: Uri,
      selection: String?,
      selectionArgs: Array<out String>?,
    ): Int = 0

    override fun update(
      uri: Uri,
      values: ContentValues?,
      selection: String?,
      selectionArgs: Array<out String>?,
    ): Int = 0
  }
}
