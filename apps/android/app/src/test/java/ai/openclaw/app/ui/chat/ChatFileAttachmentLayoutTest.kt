package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayWireRequest
import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.OutgoingAttachment
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ProviderInfo
import android.graphics.Bitmap
import android.net.Uri
import android.os.Looper
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performTouchInput
import androidx.core.content.FileProvider
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.WebSocket
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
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
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private const val FILE_CHAT = "agent:main:file-proof"
private const val PDF_NAME = "release-report.pdf"
private const val CSV_NAME = "release-metrics.csv"
private const val SENT_NAME = "my-plan.csv"
private const val SENT_COPY_NAME = "my-plan-final.csv"
private const val RECORDING_NAME = "interview.m4a"
private const val FILE_READY_TIMEOUT_MS = 15_000L
private const val DOWNLOAD_FAILURE = "Download failed. Check your connection and try again."
private const val VIEWER_FAILURE = "No app can open this file. Use Share to send it to another app."
private const val CLIP_NAME = "release-clip.mp4"
private const val FILE_UNAVAILABLE = "File unavailable. Ask for it to be sent again."
private const val SENT_HISTORY_MESSAGE =
  """,{"role":"user","content":"Here is my plan.","idempotencyKey":"sent-file:user","__openclaw":{"id":"sent-file","media":[
    {"url":"media://inbound/my-plan.csv","kind":"document","contentType":"text/csv","fileName":"$SENT_NAME"},
    {"url":"media://inbound/interview.m4a","kind":"document","mimeType":"audio/mp4","fileName":"$RECORDING_NAME"}
  ]}}"""
private val SENT_BYTES = "day,stop\nmonday,harbour\n".toByteArray()
private val RECORDING_BYTES = "synthetic recording".toByteArray()
private val CSV_BYTES = "check,status\nbuild,passed\ntests,passed\n".toByteArray()
private val CLIP_BYTES = ByteArray(4096) { (it % 241).toByte() }

/** Real ChatScreen actions and runtime/RPC parsing; Android launches are observed, not simulated UI. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatFileAttachmentLayoutTest {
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
  private lateinit var gateway: FileAttachmentGateway
  private val models = ViewModelStore()
  private var previousRuntime: NodeRuntime? = null
  private var restoreAnimatorScale: (() -> Unit)? = null
  private var exportRoot: File? = null
  private var originalExports = emptySet<File>()
  private var exportRootExisted = false
  private var missingViewer = false
  private lateinit var downloads: FakeDownloadsProvider

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    previousRuntime = app.peekRuntime()
    val resolver = app.contentResolver
    val originalScale = Settings.Global.getString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    restoreAnimatorScale = { Settings.Global.putString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale) }
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    exportRoot =
      File(app.cacheDir, "chat-files").also {
        exportRootExisted = it.exists()
        originalExports = it.listFiles().orEmpty().toSet()
      }
    assertTrue(ShadowContentResolver.getProvider(Uri.parse("content://${app.packageName}.fileprovider")) is FileProvider)
    downloads = FakeDownloadsProvider(File(app.cacheDir, "fake-downloads").also { it.mkdirs() })
    downloads.attachInfo(app, ProviderInfo().apply { authority = "media" })
    ShadowContentResolver.registerProviderInternal("media", downloads)
    gateway = FileAttachmentGateway()
    val prefs = SecurePrefs(app, app.getSharedPreferences("file-proof-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setManualTls(false)
    prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-file-proof")
    runtime = NodeRuntime(app, prefs)
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("chat", model)
    model.setForeground(true)
    composeRule.setContent {
      activity = requireNotNull(LocalActivity.current)
      val context =
        remember(activity) {
          object : ContextWrapper(activity) {
            override fun startActivity(intent: Intent) {
              if (missingViewer && intent.action == Intent.ACTION_VIEW) {
                throw ActivityNotFoundException("Synthetic missing document viewer")
              }
              super.startActivity(intent)
            }
          }
        }
      CompositionLocalProvider(LocalContext provides context) {
        ClawDesignTheme {
          Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).testTag("file-proof-chat")) {
            ChatScreen(model, false, true, {}, {}, {}, {}, offlineNotice = ChatOfflineNoticeKind.None)
          }
        }
      }
    }
    composeRule.runOnIdle { model.connect(gateway.endpoint) }
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { runtime.gatewayConnectionDisplay.value.isConnected }
    composeRule.runOnIdle { model.switchChatSession(FILE_CHAT, ownerAgentId = "main") }
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatSessionKey.value == FILE_CHAT && !model.chatHistoryLoading.value &&
        model.chatMessages.value
          .lastOrNull()
          ?.entryId == "file-answer" && model.chatHealthOk.value
    }
    composeRule.onNodeWithText(PDF_NAME, useUnmergedTree = true).assertIsDisplayed()
    composeRule.onNodeWithText(CSV_NAME, useUnmergedTree = true).assertIsDisplayed()
    assertEquals("Rendering history must not download its files", emptyList<String>(), gateway.fileDownloadIds())
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  @Test
  fun textIsReadInTheChatAndEveryFileOpensOrSharesItsExactBytes() {
    capture("ready")
    composeRule.onNodeWithText(CSV_NAME, useUnmergedTree = true).performClick()
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { composeRule.onAllNodesWithText("build,passed", substring = true).fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNodeWithContentDescription("Share $CSV_NAME").performClick()
    val sharedCsv = shareIntent(awaitLaunch())
    checkExport(sharedCsv, stream(sharedCsv), "text/csv", CSV_BYTES)
    assertEquals("Sharing a file that was read does not download it again", listOf("metrics"), gateway.fileDownloadIds())
    composeRule.onNodeWithContentDescription("Close").performClick()

    composeRule.onNodeWithText(PDF_NAME, useUnmergedTree = true).performClick()
    composeRule.onNodeWithText("Open").performClick()
    val opened = awaitLaunch()
    assertEquals(Intent.ACTION_VIEW, opened.action)
    checkExport(opened, checkNotNull(opened.data), "application/pdf", gateway.pdfBytes)
    missingViewer = true
    composeRule.onNodeWithText("Open").performClick()
    // The card behind the sheet says so too.
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { composeRule.onAllNodesWithText(VIEWER_FAILURE).fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNodeWithContentDescription("Share $PDF_NAME").assertIsDisplayed()
  }

  @Test
  fun aFileNamedInTheTextIsReadInTheChat() {
    composeRule.onNodeWithText("The PDF summarizes", substring = true).performFirstLinkClick()
    awaitText("Doors open at noon.")
    capture("linked-file")
    composeRule.onNodeWithContentDescription("Close").performClick()
    assertEquals("A linked file is not an attachment", emptyList<String>(), gateway.fileDownloadIds())
  }

  @Test
  fun aFileIsSavedToDownloadsAfterCancelAndRetry() {
    fun save() {
      composeRule.onNodeWithContentDescription("Download $PDF_NAME").performClick()
      composeRule.onNodeWithText("Downloads").assertIsDisplayed()
      composeRule.onNodeWithText("Save").performClick()
    }
    gateway.holdNext.set(true)
    save()
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { gateway.hasHeldDownload() }
    awaitText("Saving…")
    capture("saving")
    composeRule.onNodeWithText("Cancel").performClick()
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { composeRule.onAllNodesWithText("Saving…").fetchSemanticsNodes().isEmpty() }
    gateway.releaseDownload()
    assertTrue(downloads.items.isEmpty())

    gateway.failNext.set(true)
    save()
    awaitText(DOWNLOAD_FAILURE)
    capture("download-error")
    composeRule.onNodeWithText("Retry").performClick()
    awaitText("Saved to Downloads")
    capture("saved")
    composeRule.onNodeWithContentDescription("$PDF_NAME in Downloads").assertIsDisplayed()
    val item = downloads.items.values.single()
    assertEquals(PDF_NAME, item.name)
    assertTrue(!item.pending)
    assertArrayEquals(gateway.pdfBytes, item.file.readBytes())
    composeRule.onNodeWithText("Open").performClick()
    assertEquals(Intent.ACTION_VIEW, awaitLaunch().action)
  }

  @Test
  fun holdingAVideoSavesOrSharesIt() {
    openVideoMessageMenu()
    capture("video-menu")
    composeRule.onNodeWithText("Save to device").performClick()
    awaitText("Saved to Downloads")
    val item = downloads.items.values.single()
    assertEquals("video/mp4", item.mimeType)
    assertArrayEquals(CLIP_BYTES, item.file.readBytes())

    openVideoMessageMenu()
    composeRule.onNodeWithText("Share").performClick()
    val shared = shareIntent(awaitLaunch())
    checkExport(shared, stream(shared), "video/mp4", CLIP_BYTES)
  }

  @Test
  fun retryingAFailedShareSendsEveryFileInOrder() {
    gateway.failNext.set(true)
    composeRule.onNodeWithText("The PDF summarizes", substring = true).performTouchInput { longClick(Offset(4f, 4f)) }
    composeRule.onNodeWithText("Share").performClick()
    awaitText(DOWNLOAD_FAILURE)
    assertNull(shadowOf(activity).nextStartedActivity)
    composeRule.onNodeWithText("Retry").performClick()
    val send = checkNotNull(awaitLaunch().getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java))
    assertEquals(Intent.ACTION_SEND_MULTIPLE, send.action)
    val streams = checkNotNull(send.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java))
    assertEquals(listOf(PDF_NAME, CSV_NAME), streams.map { it.lastPathSegment })
  }

  @Test
  fun sentDocumentStaysUsableBeforeAndAfterHistoryReplacesIt() {
    sendPlan()
    readAndShareSentPlan()
    assertTrue("The sender's own copy needs no download", gateway.inboundRequests.isEmpty())

    gateway.sentFileInHistory.set(true)
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      model.chatMessages.value.any { it.entryId == "sent-file" }
    }
    composeRule.waitForIdle()
    readAndShareSentPlan()

    composeRule.onNodeWithText(RECORDING_NAME, useUnmergedTree = true).performClick()
    composeRule.onNodeWithText("Open").performClick()
    val recording = awaitLaunch()
    checkExport(recording, checkNotNull(recording.data), "audio/mp4", RECORDING_BYTES)
    assertEquals(
      listOf("media://inbound/my-plan.csv", "media://inbound/interview.m4a"),
      gateway.inboundRequests.map { it.requestUrl?.queryParameter("source") },
    )
  }

  @Test
  fun sentDocumentIsReadAndSharedWithoutTheGateway() {
    sendPlan(SENT_NAME to SENT_BYTES, SENT_COPY_NAME to SENT_BYTES)
    gateway.dropConnection()
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      !model.chatHealthOk.value
    }
    composeRule.waitForIdle()
    readAndShareSentPlan()
    readAndShareSentPlan(SENT_COPY_NAME)

    assertEquals(listOf(SENT_NAME, SENT_COPY_NAME), shareSentMessage().map { it.lastPathSegment })

    composeRule.onNodeWithContentDescription("Download $SENT_COPY_NAME").performClick()
    composeRule.onNodeWithText("Save").performClick()
    awaitText("Saved to Downloads")
    val saved = downloads.items.values.single()
    assertEquals(SENT_COPY_NAME, saved.name)
    assertArrayEquals(SENT_BYTES, saved.file.readBytes())

    composeRule.onNodeWithContentDescription("Download $CSV_NAME").performClick()
    awaitText("Waiting for connection")
    composeRule.onNodeWithText("Save").assertDoesNotExist()
    assertTrue(gateway.inboundRequests.isEmpty() && gateway.fileDownloadIds().isEmpty())
  }

  @Test
  fun sentFilesWithTheSameNameHandOverTheirOwnBytes() {
    val files = listOf("item,count\n0vg9lh4,4\n", "item,count\n0vpllqg,4\n").map(String::toByteArray)
    sendPlan(SENT_NAME to files[0], SENT_NAME to files[1])
    files.forEachIndexed { index, bytes ->
      composeRule.onAllNodesWithText(SENT_NAME, useUnmergedTree = true)[index].performClick()
      composeRule.onNodeWithContentDescription("Share $SENT_NAME").performClick()
      val shared = shareIntent(awaitLaunch())
      checkExport(shared, stream(shared), "text/csv", bytes)
      composeRule.onNodeWithContentDescription("Close").performClick()
    }
    val streams = shareSentMessage()
    assertEquals(files.map(::String), streams.map { uri -> checkNotNull(app.contentResolver.openInputStream(uri)).use { String(it.readBytes()) } })
  }

  private fun shareSentMessage(): List<Uri> {
    composeRule.onNodeWithText("Here is my plan.").performTouchInput { longClick() }
    composeRule.onNodeWithText("Share").performClick()
    val send = checkNotNull(awaitLaunch().getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java))
    return checkNotNull(send.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java))
  }

  private fun sendPlan(vararg files: Pair<String, ByteArray> = arrayOf(SENT_NAME to SENT_BYTES)) {
    val sent =
      runBlocking {
        runtime.sendChatForOwnerAwaitAcceptance(
          owner = ChatComposerOwner(gateway.endpoint.stableId, "main", FILE_CHAT),
          message = "Here is my plan.",
          thinking = "off",
          attachments = files.map { (name, bytes) -> OutgoingAttachment("file", "text/csv", name, Base64.getEncoder().encodeToString(bytes)) },
          idempotencyKey = "sent-file",
        )
      }
    assertTrue(sent)
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      shadowOf(Looper.getMainLooper()).idle()
      composeRule.onAllNodesWithText(SENT_NAME, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    }
  }

  private fun readAndShareSentPlan(name: String = SENT_NAME) {
    composeRule.onNodeWithText(FILE_UNAVAILABLE, useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText(name, useUnmergedTree = true).performClick()
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) { composeRule.onAllNodesWithText("monday,harbour", substring = true).fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNodeWithContentDescription("Share $name").performClick()
    val shared = shareIntent(awaitLaunch())
    assertEquals(name, checkExport(shared, stream(shared), "text/csv", SENT_BYTES).lastPathSegment)
    composeRule.onNodeWithContentDescription("Close").performClick()
  }

  /** The video-only message is the topmost assistant bubble; long-press its padding, not the player. */
  private fun openVideoMessageMenu() {
    val bubbles = composeRule.onAllNodesWithContentDescription("OpenClaw")
    val topmost =
      bubbles
        .fetchSemanticsNodes()
        .withIndex()
        .minBy { it.value.boundsInRoot.top }
        .index
    bubbles[topmost].performTouchInput { longClick(Offset(4f, 2f)) }
  }

  private fun awaitText(text: String) {
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      composeRule
        .onAllNodes(
          androidx.compose.ui.test
            .hasText(text),
        ).fetchSemanticsNodes()
        .isNotEmpty()
    }
    composeRule.onNodeWithText(text).assertIsDisplayed()
  }

  private fun awaitLaunch(): Intent {
    var launched: Intent? = null
    composeRule.waitUntil(FILE_READY_TIMEOUT_MS) {
      launched = shadowOf(activity).nextStartedActivity
      launched != null
    }
    composeRule.waitForIdle()
    return checkNotNull(launched)
  }

  private fun shareIntent(chooser: Intent): Intent {
    assertEquals(Intent.ACTION_CHOOSER, chooser.action)
    return checkNotNull(chooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)).also {
      assertEquals(Intent.ACTION_SEND, it.action)
    }
  }

  private fun stream(intent: Intent): Uri = checkNotNull(intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java))

  private fun checkExport(
    intent: Intent,
    uri: Uri,
    mimeType: String,
    bytes: ByteArray,
  ): Uri {
    assertEquals(mimeType, intent.type)
    assertEquals("content", uri.scheme)
    assertEquals("${app.packageName}.fileprovider", uri.authority)
    assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
    assertEquals(uri, intent.clipData?.getItemAt(0)?.uri)
    assertArrayEquals(bytes, checkNotNull(app.contentResolver.openInputStream(uri)).use { it.readBytes() })
    return uri
  }

  private fun capture(name: String) {
    val directory = System.getenv("OPENCLAW_MEDIA_PROOF_DIR") ?: return
    val bitmap = composeRule.onNodeWithTag("file-proof-chat").captureToImage().asAndroidBitmap()
    assertEquals(360, bitmap.width)
    assertEquals(800, bitmap.height)
    val file = File(directory, "file-chat-$name.png")
    file.parentFile!!.mkdirs()
    file.outputStream().use { assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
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
            if (::app.isInitialized) File(app.cacheDir, "fake-downloads").deleteRecursively()
            exportRoot?.let { root ->
              root
                .listFiles()
                .orEmpty()
                .filterNot(originalExports::contains)
                .forEach { assertTrue(it.deleteRecursively()) }
              if (!exportRootExisted && root.exists()) assertTrue(root.delete())
            }
          }
        }
      }
    }
  }
}

private class FileAttachmentGateway : AutoCloseable {
  private val heldDownload = AtomicReference<(() -> Unit)?>(null)
  val holdNext = AtomicBoolean(false)
  val failNext = AtomicBoolean(false)
  val downloads = CopyOnWriteArrayList<JsonObject>()
  val pdfBytes = syntheticPdf()
  private val operatorSocket = AtomicReference<WebSocket?>(null)
  private val offline = AtomicBoolean(false)
  val sentFileInHistory = AtomicBoolean(false)
  val inboundRequests = CopyOnWriteArrayList<RecordedRequest>()
  private val server =
    GatewayWireTestServer(
      httpResponse = { request ->
        if (request.requestUrl?.encodedPath?.endsWith("/__openclaw__/assistant-media") == true) {
          inboundRequests += request
          val recording = request.requestUrl?.queryParameter("source")?.endsWith(".m4a") == true
          MockResponse()
            .setHeader("Content-Type", if (recording) "audio/mp4" else "text/csv")
            .setBody(Buffer().write(if (recording) RECORDING_BYTES else SENT_BYTES))
        } else {
          MockResponse().setResponseCode(404)
        }
      },
      prepareResponse = ::response,
    )
  val endpoint get() = server.endpoint

  fun dropConnection() {
    offline.set(true)
    check(checkNotNull(operatorSocket.get()).close(1001, "offline"))
  }

  fun hasHeldDownload(): Boolean = heldDownload.get() != null

  fun releaseDownload() = checkNotNull(heldDownload.getAndSet(null)).invoke()

  /** Leaves out the video, which draws its preview picture as soon as it appears. */
  fun fileDownloadIds(): List<String> = downloads.map { it.getValue("artifactId").jsonPrimitive.content }.filterNot { it == "clip" }

  private fun response(request: GatewayWireRequest): suspend () -> Unit {
    val method = request.method
    val params = request.params

    fun respond(payload: JsonElement?) {
      if (payload != null) {
        request.reply(payload.toString())
      } else {
        request.reject(ErrorShape("UNAVAILABLE", "Synthetic file download failure"))
      }
    }
    if (method == "artifacts.download") {
      downloads += params
      val artifact = params.getValue("artifactId").jsonPrimitive.content
      val reply = {
        if (failNext.getAndSet(false)) {
          respond(null)
        } else {
          val pdf = artifact == "report"
          val clip = artifact == "clip"
          respond(
            buildJsonObject {
              put(
                "artifact",
                buildJsonObject {
                  put("id", JsonPrimitive(artifact))
                  put("type", JsonPrimitive(if (clip) "video" else "file"))
                  put(
                    "mimeType",
                    JsonPrimitive(
                      if (pdf) {
                        "application/pdf"
                      } else if (clip) {
                        "video/mp4"
                      } else {
                        "text/csv"
                      },
                    ),
                  )
                },
              )
              put(
                "data",
                JsonPrimitive(
                  Base64.getEncoder().encodeToString(
                    if (pdf) {
                      pdfBytes
                    } else if (clip) {
                      CLIP_BYTES
                    } else {
                      CSV_BYTES
                    },
                  ),
                ),
              )
            },
          )
        }
      }
      if (holdNext.getAndSet(false)) {
        check(heldDownload.compareAndSet(null, reply))
      } else {
        reply()
      }
      return {}
    }
    if (method == "connect" && offline.get()) return {}
    respond(
      when (method) {
        "connect" -> {
          val role = params.getValue("role").jsonPrimitive.content
          if (role == "operator") operatorSocket.set(request.socket)
          Json.parseToJsonElement("""{"type":"hello-ok","protocol":3,"server":{"host":"file-proof","version":"proof"},"features":{"methods":["agents.list","artifacts.download","chat.history","chat.metadata","models.list","health","sessions.list"],"events":[],"capabilities":["session-scoped-model-catalog"]},"auth":{"role":"$role","scopes":${if (role == "operator") "[\"operator.read\",\"operator.write\"]" else "[]"}},"snapshot":{"sessionDefaults":{"mainSessionKey":"agent:main:main"}}}""")
        }

        "agents.list" -> {
          Json.parseToJsonElement("""{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}""")
        }

        "chat.history" -> {
          buildJsonObject {
            put("sessionId", JsonPrimitive("file-proof-transcript"))
            put(
              "messages",
              Json.parseToJsonElement(
                """[
        {"role":"user","content":"Please prepare the release report and metrics.","__openclaw":{"id":"file-question"}},
        {"role":"assistant","content":[
          {"type":"video","artifactId":"clip","fileName":"$CLIP_NAME","mimeType":"video/mp4"}
        ],"__openclaw":{"id":"clip-answer"}},
        {"role":"user","content":"Now the documents, please.","__openclaw":{"id":"documents-question"}},
        {"role":"assistant","content":[
          {"type":"text","text":"Here are the release files."},
          {"type":"file","artifactId":"report","fileName":"$PDF_NAME","mimeType":"application/pdf"},
          {"type":"file","artifactId":"metrics","fileName":"$CSV_NAME","mimeType":"text/csv"},
          {"type":"text","text":"The PDF summarizes the checks; the CSV contains the results. See [Launch notes.md](notes/launch.md)."}
        ],"__openclaw":{"id":"file-answer"}}${if (sentFileInHistory.get()) SENT_HISTORY_MESSAGE else ""}
      ]""",
              ) as JsonArray,
            )
          }
        }

        "sessions.files.get" -> {
          Json
            .parseToJsonElement("""{"sessionKey":"$FILE_CHAT","file":{"path":"notes/launch.md","name":"launch.md","kind":"read","missing":false,"content":"Doors open at noon.","contentEncoding":"utf8","mimeType":"text/markdown"}}""")
            .takeIf { params["sessionKey"]?.jsonPrimitive?.content == FILE_CHAT && params["path"]?.jsonPrimitive?.content == "notes/launch.md" }
        }

        "chat.send" -> {
          buildJsonObject {
            put("runId", params.getValue("idempotencyKey"))
            put("status", JsonPrimitive("started"))
          }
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

  override fun close() = runBlocking { server.close() }
}

internal fun syntheticPdf(): ByteArray {
  val text = "BT /F1 14 Tf 36 100 Td (Release checks passed.) Tj ET\n"
  val objects =
    listOf(
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      "<< /Length ${text.length} >>\nstream\n${text}endstream",
    )
  val pdf = StringBuilder("%PDF-1.4\n")
  val offsets =
    objects.mapIndexed { index, value ->
      pdf.length.also { pdf.append("${index + 1} 0 obj\n$value\nendobj\n") }
    }
  val xref = pdf.length
  pdf.append("xref\n0 6\n0000000000 65535 f \n")
  offsets.forEach { pdf.append(it.toString().padStart(10, '0')).append(" 00000 n \n") }
  pdf.append("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n$xref\n%%EOF\n")
  return pdf.toString().toByteArray(Charsets.US_ASCII)
}
