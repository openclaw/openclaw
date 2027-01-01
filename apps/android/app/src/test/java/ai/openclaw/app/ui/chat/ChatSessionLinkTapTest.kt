package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayWireRequest
import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatSessionLink
import ai.openclaw.app.chat.parseChatSessionLink
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Looper
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CompletableJob
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

private const val SOURCE_CHAT = "agent:main:source"
private const val TARGET_CHAT = "agent:main:dashboard:launch-plan"
private const val MISSING_CHAT = "agent:main:dashboard:missing"
private const val FAILING_CHAT = "agent:main:dashboard:failing"
private const val SLOW_CHAT = "agent:main:dashboard:slow"
private const val SHORT_CHAT = "agent:main:launch-12345678-90ab-cdef-1234-567890abcdef"
private const val RESEARCH_MAIN_CHAT = "agent:research:desk"
private const val PUBLIC_ORIGIN = "https://public.example"
private const val BASE_PATH = "/ui"
private const val TARGET_MESSAGE = "Launch plan checklist is ready."
private const val LINK_READY_TIMEOUT_MS = 15_000L

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
class ChatSessionLinkTapTest {
  private val composeRule = createComposeRule()

  @get:Rule
  val fixtureRules: RuleChain =
    RuleChain
      .outerRule(
        object : ExternalResource() {
          override fun after() = tearDown()
        },
      ).around(composeRule)

  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private lateinit var activity: Activity
  private lateinit var gateway: SessionLinkGateway
  private val models = ViewModelStore()
  private val chatLifecycleOwner =
    object : LifecycleOwner {
      override val lifecycle = LifecycleRegistry(this)
    }
  private var chatVisible by mutableStateOf(true)
  private lateinit var screenJobs: Job
  private val linkJobs = mutableSetOf<Job>()
  private var previousRuntime: NodeRuntime? = null
  private var restoreAnimatorScale: (() -> Unit)? = null

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    previousRuntime = app.peekRuntime()
    val resolver = app.contentResolver
    val originalScale = Settings.Global.getString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    restoreAnimatorScale = { Settings.Global.putString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale) }
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun startConnectedChat(
    config: JsonObject? = JsonObject(emptyMap()),
    mainKey: String = "main",
    progressTarget: String? = null,
    sourceMarkdown: (String) -> String = { defaultSourceMarkdown(it) },
  ) {
    gateway = SessionLinkGateway(config = config, mainKey = mainKey, progressTarget = progressTarget, sourceMarkdown = sourceMarkdown)
    val prefs = SecurePrefs(app, app.getSharedPreferences("session-link-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setManualTls(false)
    prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-session-link-proof")
    runtime = NodeRuntime(app, prefs)
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("chat", model)
    model.setForeground(true)
    composeRule.runOnUiThread { chatLifecycleOwner.lifecycle.currentState = Lifecycle.State.RESUMED }
    composeRule.setContent {
      activity = requireNotNull(LocalActivity.current)
      screenJobs = requireNotNull(rememberCoroutineScope().coroutineContext.job.parent)
      CompositionLocalProvider(LocalLifecycleOwner provides chatLifecycleOwner) {
        ClawDesignTheme {
          Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas)) {
            if (chatVisible) ChatScreen(model, false, true, {}, {}, {}, {}, offlineNotice = ChatOfflineNoticeKind.None)
          }
        }
      }
    }
    composeRule.runOnIdle { model.connect(gateway.endpoint) }
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      runtime.gatewayConnectionDisplay.value.isConnected &&
        (config == null || model.gatewaySourcePreviewConfig.value != null)
    }
    composeRule.runOnIdle { model.switchChatSession(SOURCE_CHAT, ownerAgentId = "main") }
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == SOURCE_CHAT &&
        !model.chatHistoryLoading.value &&
        model.chatMessages.value
          .lastOrNull()
          ?.entryId == "source-answer" &&
        model.chatHealthOk.value
    }
    composeRule.waitForIdle()
  }

  @Test
  fun sessionLinkDoesNotOpenBrowser() {
    startConnectedChat()
    tapLink("its thread")

    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == TARGET_CHAT && !model.chatHistoryLoading.value
    }
    assertNull(shadowOf(activity).nextStartedActivity)
    val described = gateway.describeRequestsFor(TARGET_CHAT)
    assertEquals(1, described.size)
    assertEquals("main", described.single()["agentId"]?.jsonPrimitive?.content)
    composeRule.onNodeWithText(TARGET_MESSAGE, useUnmergedTree = true).assertIsDisplayed()
  }

  @Test
  fun progressCardLinkSwitchesInApp() {
    startConnectedChat(progressTarget = "/chat/main/~key/dashboard/launch-plan")
    composeRule.onNodeWithContentDescription("Expand progress card", useUnmergedTree = true).performClick()
    tapLink("tracked thread")

    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      shadowOf(activity).peekNextStartedActivity() != null || model.chatSessionKey.value == TARGET_CHAT
    }
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(TARGET_CHAT, model.chatSessionKey.value)
  }

  @Test
  fun linksTheAppCannotShowOpenBrowserWithoutLookup() {
    val links =
      listOf(
        "the guide" to "https://example.com/guide",
        "other gateway" to "https://other.example/chat/main/~key/dashboard/launch-plan",
        "catalog thread" to "/chat/main?catalog=codex&host=local&thread=abc",
        "drafted reply" to "/chat/main/~key/dashboard/launch-plan?draft=Send%20it",
        "wide dashboard" to "/chat/main/~key/dashboard/launch-plan?dashboard=expanded",
        "older dashboard" to "/chat?session=agent%3Amain%3Adashboard%3Alaunch-plan&face=dashboard",
        "exact message" to "/chat/main/~key/dashboard/launch-plan?message=m1&transcript=t1",
      )
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, links) }

    for ((label, target) in links) {
      tapLink(label)
      assertBrowserOpened(linkUrl(gateway.baseUrl, target))
    }
    assertTrue(gateway.linkDescribeRequests().isEmpty())
    assertTrue(gateway.resolveRequests.isEmpty())
    assertEquals(SOURCE_CHAT, model.chatSessionKey.value)
  }

  @Test
  fun unavailableSessionLinksOpenBrowserAndKeepCurrentChat() {
    val links =
      listOf(
        "gone thread" to "/chat/main/~key/dashboard/missing",
        "ambiguous thread" to "/chat/main/dup-deadbeef",
        "hyphen thread" to "/chat/main/-launch-12345678",
        "failed lookup" to "/chat/main/~key/dashboard/failing",
      )
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, links) }

    for ((label, target) in links) {
      tapLink(label)
      composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
        shadowOf(Looper.getMainLooper()).idle()
        shadowOf(activity).peekNextStartedActivity() != null
      }
      assertBrowserOpened(linkUrl(gateway.baseUrl, target))
      assertEquals(SOURCE_CHAT, model.chatSessionKey.value)
    }
    assertEquals(listOf("dup", "-launch"), gateway.resolveRequests.map { it["slugHint"]?.jsonPrimitive?.content })
    assertEquals(1, gateway.describeRequestsFor(MISSING_CHAT).size)
    assertEquals(1, gateway.describeRequestsFor(FAILING_CHAT).size)
    assertTrue("sessions.create" !in gateway.methods)
  }

  @Test
  fun droppedConnectionDuringLookupOpensBrowser() {
    val target = "/chat/main/~key/dashboard/slow"
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, listOf("slow thread" to target)) }

    tapSlowLink(lookup = 1)
    gateway.dropSlowLookups()
    awaitLinkJobs()

    assertBrowserOpened(linkUrl(gateway.baseUrl, target))
    assertEquals(SOURCE_CHAT, model.chatSessionKey.value)
  }

  @Test
  fun otherChatDeletedDuringLookupStillSwitchesInApp() {
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, listOf("slow thread" to "/chat/main/~key/dashboard/slow")) }

    tapSlowLink(lookup = 1)
    gateway.announceDeletedChat()
    finishSlowLookups("""{"key":"$SLOW_CHAT","agentId":"main"}""")

    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(SLOW_CHAT, model.chatSessionKey.value)
  }

  @Test
  fun linksWithoutBrowserShowSystemMessage() {
    val links = listOf("the guide" to "https://example.com/guide", "gone thread" to "/chat/main/~key/dashboard/missing")
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, links) }
    val chooser = ComponentName("android", "SystemChooser")
    shadowOf(app.packageManager).apply {
      addActivityIfNotPresent(chooser)
      addIntentFilterForActivity(chooser, IntentFilter(Intent.ACTION_CHOOSER).apply { addCategory(Intent.CATEGORY_DEFAULT) })
    }
    shadowOf(app).checkActivities(true)

    for ((label, target) in links) {
      tapLink(label)
      composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
        shadowOf(Looper.getMainLooper()).idle()
        shadowOf(activity).peekNextStartedActivity() != null
      }
      val shown = shadowOf(activity).nextStartedActivity
      assertEquals(Intent.ACTION_CHOOSER, shown.action)
      assertEquals(linkUrl(gateway.baseUrl, target), shown.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)?.dataString)
      assertNull(shadowOf(activity).nextStartedActivity)
    }
  }

  @Test
  fun repeatedTapDuringLookupOpensBrowserOnce() {
    val target = "/chat/main/~key/dashboard/slow"
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, listOf("slow thread" to target)) }

    tapSlowLink(lookup = 1)
    tapSlowLink(lookup = 2)
    finishSlowLookups()

    assertBrowserOpened(linkUrl(gateway.baseUrl, target))
  }

  @Test
  fun lookupFinishedAfterLeavingChatDoesNotOpenBrowser() {
    startConnectedChat { baseUrl -> linkMarkdown(baseUrl, listOf("slow thread" to "/chat/main/~key/dashboard/slow")) }

    tapSlowLink(lookup = 1)
    composeRule.runOnIdle { model.switchChatSession(TARGET_CHAT, ownerAgentId = "main") }
    finishSlowLookups()
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(TARGET_CHAT, model.chatSessionKey.value)

    composeRule.runOnIdle { model.switchChatSession(SOURCE_CHAT, ownerAgentId = "main") }
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == SOURCE_CHAT && !model.chatHistoryLoading.value
    }
    composeRule.waitForIdle()
    tapSlowLink(lookup = 2)
    composeRule.runOnIdle { chatLifecycleOwner.lifecycle.currentState = Lifecycle.State.CREATED }
    composeRule.runOnIdle { chatLifecycleOwner.lifecycle.currentState = Lifecycle.State.RESUMED }
    finishSlowLookups()
    assertNull(shadowOf(activity).nextStartedActivity)

    tapSlowLink(lookup = 3)
    composeRule.runOnIdle { model.startNewChat() }
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      "sessions.create" in gateway.methods
    }
    finishSlowLookups()
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(SOURCE_CHAT, model.chatSessionKey.value)

    tapSlowLink(lookup = 4)
    composeRule.runOnIdle { chatVisible = false }
    composeRule.waitForIdle()
    finishSlowLookups()
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  @Test
  fun publicOriginBasePathShortIdSwitchesInApp() {
    val config =
      buildJsonObject {
        put(
          "gateway",
          buildJsonObject {
            put("publicOrigin", JsonPrimitive(PUBLIC_ORIGIN))
            put("controlUi", buildJsonObject { put("basePath", JsonPrimitive(BASE_PATH)) })
          },
        )
      }
    startConnectedChat(config = config) {
      "Open [launch short]($PUBLIC_ORIGIN$BASE_PATH/chat/main/launch-12345678)."
    }

    tapLink("launch short")

    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == SHORT_CHAT && !model.chatHistoryLoading.value
    }
    assertNull(shadowOf(activity).nextStartedActivity)
    val resolve = gateway.resolveRequests.single()
    assertEquals("12345678", resolve["shortId"]?.jsonPrimitive?.content)
    assertEquals("launch", resolve["slugHint"]?.jsonPrimitive?.content)
    assertEquals("main", resolve["agentId"]?.jsonPrimitive?.content)
    assertEquals(1, gateway.describeRequestsFor(SHORT_CHAT).size)
  }

  @Test
  fun configGetForbiddenFallsBackToControlPage() {
    startConnectedChat(config = null)
    tapLink("its thread")

    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == TARGET_CHAT && !model.chatHistoryLoading.value
    }
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(1, gateway.describeRequestsFor(TARGET_CHAT).size)
  }

  @Test
  fun mainSessionLinkSwitchesUsingRoutingMainKey() {
    startConnectedChat(mainKey = "desk") { baseUrl ->
      "Open [research desk]($baseUrl/chat/research)."
    }

    tapLink("research desk")

    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == RESEARCH_MAIN_CHAT && !model.chatHistoryLoading.value
    }
    assertNull(shadowOf(activity).nextStartedActivity)
    val described = gateway.describeRequestsFor(RESEARCH_MAIN_CHAT).single()
    assertEquals("research", described["agentId"]?.jsonPrimitive?.content)
  }

  @Test
  fun parseChatSessionLinkCoversGrammarAndBoundaries() {
    val gatewayUrl = "https://gateway.example:8448"
    val publicOrigin = "https://public.example"
    val basePath = "/ui"

    fun parse(
      raw: String,
      mainKey: String = "main",
    ) = parseChatSessionLink(raw, gatewayUrl, basePath, publicOrigin, mainKey)

    assertEquals(
      ChatSessionLink("research", ChatSessionLink.Reference.Key("agent:research:desk")),
      parse("$gatewayUrl/ui/chat/research/", mainKey = "desk"),
    )
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Key("agent:main:cron:.:..:~dot")),
      parse("$gatewayUrl/ui/chat/main/~key/cron/~dot/~dotdot/~~dot"),
    )
    assertEquals(
      ChatSessionLink("research", ChatSessionLink.Reference.Key("agent:research:dashboard:first pass")),
      parse("$publicOrigin/ui/chat/research/~key/dashboard/first%20pass"),
    )
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Slug("agent:main:a+b", "a+b")),
      parse("$gatewayUrl/ui/chat/main/a+b"),
    )
    assertEquals(
      ChatSessionLink("research", ChatSessionLink.Reference.Key("agent:research:planning")),
      parse("$gatewayUrl/ui/chat?session=agent%3Aresearch%3Aplanning"),
    )
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Short("agent:main:launch-12345678", "12345678", "launch")),
      parse("$gatewayUrl/ui/chat/main/launch-12345678"),
    )
    for ((slug, reference) in listOf(
      "-launch-12345678" to ChatSessionLink.Reference.Short("agent:main:-launch-12345678", "12345678", "-launch"),
      "--launch--12345678" to ChatSessionLink.Reference.Short("agent:main:--launch--12345678", "12345678", "--launch"),
      "--12345678" to ChatSessionLink.Reference.Short("agent:main:--12345678", "12345678", null),
      "Launch-ABCDEF12" to ChatSessionLink.Reference.Short("agent:main:Launch-ABCDEF12", "abcdef12", "Launch"),
      "%C3%A9t%C3%A9-12345678" to ChatSessionLink.Reference.Short("agent:main:\u00e9t\u00e9-12345678", "12345678", "\u00e9t\u00e9"),
      "launch%0Aplan-12345678" to ChatSessionLink.Reference.Slug("agent:main:launch\nplan-12345678", "launch\nplan-12345678"),
      "launch-1234567" to ChatSessionLink.Reference.Slug("agent:main:launch-1234567", "launch-1234567"),
    )) {
      assertEquals(slug, ChatSessionLink("main", reference), parse("$gatewayUrl/ui/chat/MAIN/$slug/"))
    }
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Key("agent:main:dashboard:launch-plan")),
      parse("$gatewayUrl/ui/chat/main/~key/dashboard/launch-plan?"),
    )
    assertEquals(
      ChatSessionLink(
        "main",
        ChatSessionLink.Reference.Short("agent:main:12345678-90ab-cdef-1234-567890abcdef", "567890abcdef", "12345678-90ab-cdef-1234"),
      ),
      parse("$gatewayUrl/ui/chat/main/12345678-90ab-cdef-1234-567890abcdef"),
    )
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Key("agent:main:release-deadbeef")),
      parse("$gatewayUrl/ui/chat/main/~key/release-deadbeef"),
    )
    for (reserved in listOf("main", "global", "boot", "sessions", "desk")) {
      assertEquals(
        reserved,
        ChatSessionLink("main", ChatSessionLink.Reference.Key("agent:main:$reserved")),
        parse("$gatewayUrl/ui/chat/main/$reserved", mainKey = "desk"),
      )
    }
    assertEquals(
      ChatSessionLink("main", ChatSessionLink.Reference.Slug("agent:main:release-${"a".repeat(33)}", "release-${"a".repeat(33)}")),
      parse("$gatewayUrl/ui/chat/main/release-${"a".repeat(33)}"),
    )
    for (outside in listOf(
      "https://other.example/ui/chat/research",
      "https://gateway.example/ui/chat/research",
      "http://public.example/ui/chat/research",
      "https://user:pass@public.example/ui/chat/research",
      "$gatewayUrl/chat/research",
      "$gatewayUrl/ui/dashboard/research/planning",
      "$gatewayUrl/ui/chat/research?catalog=",
      "$gatewayUrl/ui/chat/research?catalog=codex&host=local&thread=1",
      "$gatewayUrl/ui/chat/research/~key/planning?draft=Send%20it",
      "$gatewayUrl/ui/chat/research/~key/planning?dashboard=expanded",
      "$gatewayUrl/ui/chat/research/~key/planning?session=agent%3Aresearch%3Aplanning",
      "$gatewayUrl/ui/chat/research/~key/planning?addedLater=1",
      "$gatewayUrl/ui/chat/research/~key/planning#token=sample",
      "$gatewayUrl/ui/chat?session=agent%3Aresearch%3Aplanning&face=dashboard",
      "$gatewayUrl/ui/chat?session=agent%3Aresearch%3Aplanning&catalog=codex",
      "$gatewayUrl/ui/chat?session=agent%3Aresearch%3Aplanning&%73ession=agent%3Aresearch%3Areview",
      "$gatewayUrl/ui/chat/research/~key",
      "$gatewayUrl/ui/chat//review",
      "$gatewayUrl/ui/chat/research/%ZZ",
      "$gatewayUrl/ui/chat/research/launch%FF-12345678",
      "$gatewayUrl/ui/chat/research/planning//",
      "$gatewayUrl/ui/chat/-research/planning",
      "$gatewayUrl/ui/chat/research%20team/planning",
      "$gatewayUrl/ui/chat/des%E2%84%AA/planning",
      "$gatewayUrl/ui/chat/${"a".repeat(65)}/planning",
      "$gatewayUrl/ui/chat?session=agent%3A-research%3Aplanning",
      "$gatewayUrl/ui/chat",
      "$gatewayUrl/ui/automations?job=review",
    )) {
      assertNull(outside, parse(outside))
    }
  }

  private fun defaultSourceMarkdown(baseUrl: String): String = "Reply in [its thread]($baseUrl/chat/main/~key/dashboard/launch-plan)."

  private fun linkMarkdown(
    baseUrl: String,
    links: List<Pair<String, String>>,
  ): String = links.joinToString("\n") { (label, target) -> "- [$label](${linkUrl(baseUrl, target)})" }

  private fun linkUrl(
    baseUrl: String,
    target: String,
  ): String = if (target.startsWith("/")) "$baseUrl$target" else target

  private fun assertBrowserOpened(url: String) {
    val launched = shadowOf(activity).nextStartedActivity
    assertNotNull(url, launched)
    assertEquals(Intent.ACTION_VIEW, launched.action)
    assertEquals(url, launched.dataString)
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  private fun tapSlowLink(lookup: Int) {
    val earlierJobs = screenJobs.descendants().toSet()
    tapLink("slow thread")
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      gateway.describeRequestsFor(SLOW_CHAT).size == lookup
    }
    linkJobs += screenJobs.descendants().single { it !is CompletableJob && it !in earlierJobs && it.children.any() }
  }

  private fun Job.descendants(): Sequence<Job> = children.flatMap { sequenceOf(it) + it.descendants() }

  private fun finishSlowLookups(session: String = "null") {
    gateway.finishSlowLookups(session)
    awaitLinkJobs()
  }

  private fun awaitLinkJobs() {
    composeRule.waitUntil(LINK_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      linkJobs.all(Job::isCompleted)
    }
    linkJobs.clear()
    composeRule.waitForIdle()
  }

  private fun tapLink(label: String) {
    val node = composeRule.onNodeWithText(label, substring = true, useUnmergedTree = true).assertIsDisplayed()
    val layouts = mutableListOf<TextLayoutResult>()
    node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> action(layouts) }
    val layout = layouts.single()
    val text = layout.layoutInput.text.text
    val start = text.indexOf(label)
    assertTrue("Missing link label $label in $text", start >= 0)
    val box = layout.getBoundingBox(start)
    node.performTouchInput { click(box.center) }
    composeRule.waitForIdle()
  }

  private fun tearDown() {
    try {
      models.clear()
    } finally {
      try {
        if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
      } finally {
        try {
          if (::app.isInitialized) bindNodeRuntimeTestFixture(app, previousRuntime)
        } finally {
          try {
            if (::gateway.isInitialized) gateway.close()
          } finally {
            restoreAnimatorScale?.invoke()
          }
        }
      }
    }
  }
}

private class SessionLinkGateway(
  private val config: JsonObject?,
  private val mainKey: String,
  private val progressTarget: String?,
  private val sourceMarkdown: (String) -> String,
) : AutoCloseable {
  val describeRequests = CopyOnWriteArrayList<JsonObject>()
  val resolveRequests = CopyOnWriteArrayList<JsonObject>()
  val methods = CopyOnWriteArrayList<String>()
  private val slowRequests = CopyOnWriteArrayList<GatewayWireRequest>()
  private val server = GatewayWireTestServer(prepareResponse = ::response)
  val endpoint get() = server.endpoint
  val baseUrl get() = "http://127.0.0.1:${endpoint.port}"

  fun describeRequestsFor(key: String): List<JsonObject> = describeRequests.filter { it["key"]?.jsonPrimitive?.content == key }

  fun linkDescribeRequests(): List<JsonObject> =
    describeRequests.filter {
      it["key"]?.jsonPrimitive?.content in setOf(TARGET_CHAT, "agent:main:main")
    }

  fun announceDeletedChat() {
    val payload = """{"sessionKey":"agent:main:dashboard:retired","agentId":"main","reason":"delete"}"""
    assertTrue(slowRequests.single().socket.send("""{"type":"event","event":"sessions.changed","payload":$payload}"""))
  }

  fun finishSlowLookups(session: String) {
    slowRequests.forEach { assertTrue(it.reply("""{"session":$session}""")) }
    slowRequests.clear()
  }

  fun dropSlowLookups() {
    slowRequests.forEach { it.socket.close(1012, "Gateway restart") }
    slowRequests.clear()
  }

  private fun response(request: GatewayWireRequest): suspend () -> Unit {
    val method = request.method
    val params = request.params
    methods += method

    fun respond(payload: JsonElement?) {
      if (payload != null) {
        request.reply(payload.toString())
      } else {
        request.reject(ErrorShape("UNAVAILABLE", "Unsupported method $method"))
      }
    }
    if (method == "sessions.create") return {}
    if (method == "config.get" && config == null) {
      request.reject(ErrorShape("FORBIDDEN", "Config unavailable"))
      return {}
    }
    respond(
      when (method) {
        "connect" -> {
          val role = params.getValue("role").jsonPrimitive.content
          Json.parseToJsonElement(
            """{"type":"hello-ok","protocol":3,"server":{"host":"session-link-proof","version":"proof"},"features":{"methods":["agents.list","chat.history","chat.metadata","config.get","models.list","progressCard.get","health","sessions.describe","sessions.list","sessions.resolve"],"events":[],"capabilities":["session-scoped-model-catalog"]},"auth":{"role":"$role","scopes":${if (role == "operator") "[\"operator.read\",\"operator.write\"]" else "[]"}},"snapshot":{"sessionDefaults":{"mainSessionKey":"agent:main:$mainKey","mainKey":"$mainKey"}}}""",
          )
        }

        "config.get" -> {
          buildJsonObject { put("config", checkNotNull(config)) }
        }

        "agents.list" -> {
          Json.parseToJsonElement("""{"defaultId":"main","mainKey":"$mainKey","agents":[{"id":"main"},{"id":"research"}]}""")
        }

        "sessions.describe" -> {
          describeRequests += params
          val key = params["key"]?.jsonPrimitive?.content
          if (key == SLOW_CHAT) {
            slowRequests += request
            return {}
          }
          if (key == FAILING_CHAT) {
            request.reject(ErrorShape("UNAVAILABLE", "Lookup failed"))
            return {}
          }
          val session =
            when (key) {
              TARGET_CHAT -> {
                buildJsonObject {
                  put("key", JsonPrimitive(TARGET_CHAT))
                  put("agentId", JsonPrimitive("main"))
                  put("displayName", JsonPrimitive("Launch plan"))
                }
              }

              SHORT_CHAT -> {
                buildJsonObject {
                  put("key", JsonPrimitive(SHORT_CHAT))
                  put("agentId", JsonPrimitive("main"))
                }
              }

              RESEARCH_MAIN_CHAT -> {
                buildJsonObject {
                  put("key", JsonPrimitive(RESEARCH_MAIN_CHAT))
                  put("agentId", JsonPrimitive("research"))
                }
              }

              else -> {
                JsonNull
              }
            }
          buildJsonObject { put("session", session) }
        }

        "sessions.resolve" -> {
          resolveRequests += params
          when (params["shortId"]?.jsonPrimitive?.content) {
            "12345678" -> {
              if (params["slugHint"]?.jsonPrimitive?.content == "launch") {
                buildJsonObject {
                  put("ok", JsonPrimitive(true))
                  put("key", JsonPrimitive(SHORT_CHAT))
                  put("agentId", JsonPrimitive("main"))
                }
              } else {
                ambiguousReply(SHORT_CHAT, "agent:main:review-12345678-90ab-cdef-1234-567890abcdee")
              }
            }

            "deadbeef" -> {
              ambiguousReply("agent:main:dup-1", "agent:main:dup-2")
            }

            else -> {
              buildJsonObject { put("ok", JsonPrimitive(false)) }
            }
          }
        }

        "chat.history" -> {
          val key = params["sessionKey"]?.jsonPrimitive?.content
          val messages =
            if (key == TARGET_CHAT) {
              JsonArray(
                listOf(
                  buildJsonObject {
                    put("role", JsonPrimitive("assistant"))
                    put("content", JsonPrimitive(TARGET_MESSAGE))
                    put("__openclaw", buildJsonObject { put("id", JsonPrimitive("target-answer")) })
                  },
                ),
              )
            } else {
              JsonArray(
                listOf(
                  buildJsonObject {
                    put("role", JsonPrimitive("assistant"))
                    put("content", JsonPrimitive(sourceMarkdown(baseUrl)))
                    put("__openclaw", buildJsonObject { put("id", JsonPrimitive("source-answer")) })
                  },
                ),
              )
            }
          buildJsonObject {
            put("sessionId", JsonPrimitive("session-link-$key"))
            put("messages", messages)
          }
        }

        "progressCard.get" -> {
          val key = params["sessionKey"]?.jsonPrimitive?.content
          val card =
            progressTarget?.takeIf { key == SOURCE_CHAT }?.let { target ->
              buildJsonObject {
                put("sessionKey", JsonPrimitive(SOURCE_CHAT))
                put("revision", JsonPrimitive(1))
                put("updatedAt", JsonPrimitive(1L))
                put("markdown", JsonPrimitive("See the [tracked thread]($baseUrl$target)."))
              }
            }
          buildJsonObject { put("card", card ?: JsonNull) }
        }

        "chat.metadata" -> {
          Json.parseToJsonElement("""{"commands":[]}""")
        }

        "models.list" -> {
          Json.parseToJsonElement("""{"models":[]}""")
        }

        "sessions.list" -> {
          Json.parseToJsonElement("""{"sessions":[]}""")
        }

        "health", "sessions.subscribe", "sessions.messages.subscribe" -> {
          JsonObject(emptyMap())
        }

        else -> {
          null
        }
      },
    )
    return {}
  }

  private fun ambiguousReply(vararg keys: String): JsonObject =
    buildJsonObject {
      put("ok", JsonPrimitive(false))
      put(
        "candidates",
        JsonArray(
          keys.map { key ->
            buildJsonObject {
              put("key", JsonPrimitive(key))
              put("agentId", JsonPrimitive("main"))
            }
          },
        ),
      )
    }

  override fun close() = runBlocking { server.close() }
}
