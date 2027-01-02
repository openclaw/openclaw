package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayWireTestServer
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.ui.chat.chatReadableTextChunks
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.Settings
import android.util.Base64
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import org.robolectric.shadows.ShadowContentResolver
import org.robolectric.util.ReflectionHelpers
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

private const val FILE_NAME = "notes.txt"
private const val FIRST_BODY = "First workspace export.\n"
private const val SECOND_BODY = "Second workspace export.\n"
private const val SHARE_FAILURE = "Couldn’t share file"
private const val READY_TIMEOUT_MS = 10_000L

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-420dpi")
class WorkspaceFilesShareLayoutTest {
  private val composeRule = createComposeRule()

  // Dispose the real screen before joining runtime/socket cleanup, including after the expected red.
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
  private lateinit var gateway: WorkspaceFilesGateway
  private lateinit var blockedCache: File
  private lateinit var exportRoot: File
  private val models = ViewModelStore()
  private val shareAction = hasClickAction() and (hasContentDescription("Share file") or hasText("Share file") or hasText("Share original"))
  private var previousRuntime: NodeRuntime? = null
  private var originalExportChildren = emptySet<File>()
  private var exportRootExisted = false
  private var exportSnapshotReady = false

  @Volatile private var blockCache = false
  private var failLaunch = false

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    previousRuntime = app.peekRuntime()
    blockedCache = File.createTempFile("workspace-share-obstruction-", ".tmp", app.cacheDir)
    exportRoot = File(app.cacheDir, "workspace-files")
    check(!exportRoot.exists() || exportRoot.isDirectory)
    exportRootExisted = exportRoot.exists()
    originalExportChildren = exportRoot.listFiles().orEmpty().toSet()
    exportSnapshotReady = true
    // Load the manifest provider, not a registered byte-stream substitute.
    assertTrue(ShadowContentResolver.getProvider(Uri.parse("content://${app.packageName}.fileprovider")) is FileProvider)
    gateway = WorkspaceFilesGateway()
    val prefs = SecurePrefs(app, app.getSharedPreferences("workspace-share-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setManualTls(false)
    prefs.saveGatewayCredentials(gateway.endpoint.stableId, token = "synthetic-workspace-share-proof")
    runtime = NodeRuntime(app, prefs)
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("workspace", model)
    model.setForeground(true)
    composeRule.setContent {
      activity = requireNotNull(LocalActivity.current)
      val context =
        remember(activity) {
          object : ContextWrapper(activity) {
            // Only the selected action's local storage is faulted; fetch/runtime use the normal app.
            override fun getCacheDir(): File = if (blockCache) blockedCache else super.getCacheDir()

            override fun startActivity(intent: Intent) {
              if (failLaunch) throw ActivityNotFoundException("Synthetic chooser failure")
              super.startActivity(intent)
            }
          }
        }
      CompositionLocalProvider(LocalContext provides context) {
        ClawDesignTheme {
          Box(Modifier.size(360.dp, 800.dp).clipToBounds()) {
            WorkspaceFilesScreen(viewModel = model, onBack = {}, onConnectionSettings = {})
          }
        }
      }
    }
    composeRule.runOnIdle { model.connect(gateway.endpoint) }
    openPreview(FIRST_BODY)
    assertNull(shadowOf(activity).nextStartedActivity)
  }

  @Test
  fun unloadedPreviewRecoversWhenTheSameGatewayReconnects() {
    val sessionKey = model.mainSessionKey.value
    val defaultAgentId = model.gatewayDefaultAgentId.value
    leavePreview()
    awaitFileRow()
    gateway.rejectFileGets.set(true)
    composeRule.onNode(hasText(FILE_NAME) and hasClickAction()).performClick()
    composeRule.waitUntil(READY_TIMEOUT_MS) {
      composeRule.onAllNodesWithText("Can’t preview this file").fetchSemanticsNodes().isNotEmpty()
    }
    setGatewayConnected(false)
    composeRule.waitUntil(READY_TIMEOUT_MS) { !model.isConnected.value }
    composeRule.onNodeWithText("Reconnect").assertIsDisplayed()
    composeRule.onNode(shareAction).assertDoesNotExist()
    val requestsBeforeReconnect = gateway.fileRequests.get()

    setGatewayConnected(true)
    composeRule.waitUntil(READY_TIMEOUT_MS) { model.isConnected.value }
    // No navigation or owner-key change may manufacture a fresh preview composition.
    assertEquals(sessionKey, model.mainSessionKey.value)
    assertEquals(defaultAgentId, model.gatewayDefaultAgentId.value)
    composeRule.waitUntil(READY_TIMEOUT_MS) {
      composeRule.onAllNodesWithText(FIRST_BODY.trimEnd()).fetchSemanticsNodes().isNotEmpty()
    }
    composeRule.onNodeWithText(FIRST_BODY.trimEnd()).assertIsDisplayed()
    composeRule.onNodeWithText("Reconnect").assertDoesNotExist()
    composeRule.onNode(shareAction).assertIsEnabled()
    assertEquals(requestsBeforeReconnect + 1, gateway.fileRequests.get())
  }

  @Test
  fun loadedPreviewStaysReadableAcrossSameGatewayReconnect() {
    val requestsBeforeDisconnect = gateway.fileRequests.get()
    setGatewayConnected(false)
    composeRule.waitUntil(READY_TIMEOUT_MS) { !model.isConnected.value }
    composeRule.onNodeWithText(FIRST_BODY.trimEnd()).assertIsDisplayed()
    composeRule.onNode(shareAction).assertIsEnabled()
    // A reconnect is a retry for missing content, not an unsolicited replacement of a read file.
    gateway.body = SECOND_BODY

    setGatewayConnected(true)
    composeRule.waitUntil(READY_TIMEOUT_MS) { model.isConnected.value }
    composeRule.waitForIdle()

    composeRule.onNodeWithText(FIRST_BODY.trimEnd()).assertIsDisplayed()
    composeRule.onNodeWithText(SECOND_BODY.trimEnd()).assertDoesNotExist()
    composeRule.onNode(shareAction).assertIsEnabled()
    assertEquals(requestsBeforeDisconnect, gateway.fileRequests.get())
    composeRule.onNodeWithContentDescription("Copy code").performClick()
    val copied = app.getSystemService(ClipboardManager::class.java).primaryClip
    assertEquals(FIRST_BODY, copied?.getItemAt(0)?.text)
  }

  private fun setGatewayConnected(connected: Boolean) {
    gateway.rejectFileGets.set(!connected)
    composeRule.runOnIdle {
      val display = ReflectionHelpers.getField<MutableStateFlow<GatewayConnectionDisplay>>(runtime, "_gatewayConnectionDisplay")
      display.value = display.value.copy(isConnected = connected)
    }
  }

  @Test
  fun failedShareKeepsTheFileOpenAndRetriesWithoutDownloadingAgain() {
    assertTrue(blockedCache.isFile)
    val requests = gateway.fileRequests.get()
    blockCache = true

    share()

    awaitShareFailure()
    assertTrue(blockedCache.isFile)
    assertNull(shadowOf(activity).nextStartedActivity)
    composeRule.onNodeWithText(FIRST_BODY.trimEnd()).assertIsDisplayed()

    blockCache = false
    gateway.body = SECOND_BODY
    val retried = shareUri(action = hasText("Try again"))
    assertArrayEquals(FIRST_BODY.toByteArray(), readExport(retried))
    assertEquals(requests, gateway.fileRequests.get())
    composeRule.onNodeWithText(SHARE_FAILURE).assertDoesNotExist()
    leavePreview()
    awaitFileRow()
  }

  @Test
  fun aLaterSameNameExportDoesNotReplaceBytesBehindTheFirstUri() {
    val first = shareUri()
    assertArrayEquals(FIRST_BODY.toByteArray(), readExport(first))

    leavePreview()
    gateway.body = SECOND_BODY
    openPreview(SECOND_BODY)
    val second = shareUri()

    assertArrayEquals(SECOND_BODY.toByteArray(), readExport(second))
    assertArrayEquals(FIRST_BODY.toByteArray(), readExport(first))
  }

  @Test
  fun chooserFailureRemovesOnlyItsUnpublishedAttempt() {
    val first = shareUri()
    val published = exportRoot.listFiles().orEmpty().toSet()
    failLaunch = true

    share()

    awaitShareFailure()
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(published, exportRoot.listFiles().orEmpty().toSet())
    assertArrayEquals(FIRST_BODY.toByteArray(), readExport(first))
    composeRule.onNodeWithText(FIRST_BODY.trimEnd()).assertIsDisplayed()
  }

  @Test
  fun sharesExactImageBytesAndReportsInvalidBase64WithoutLeavingAnAttempt() {
    val bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    val bytes =
      ByteArrayOutputStream().use { output ->
        assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
        output.toByteArray()
      }
    bitmap.recycle()
    gateway.name = "pixel.png"
    gateway.mimeType = "image/png"
    gateway.encoding = "base64"
    gateway.body = Base64.encodeToString(bytes, Base64.NO_WRAP)
    leavePreview()
    composeRule.onNodeWithContentDescription("Refresh folder").performClick()
    openPreview()
    val first = shareUri("image/png")
    assertArrayEquals(bytes, readExport(first))
    val published = exportRoot.listFiles().orEmpty().toSet()

    leavePreview()
    gateway.body = "A"
    openPreview()
    composeRule.waitUntil(READY_TIMEOUT_MS) { composeRule.onAllNodesWithText("Can’t display this image").fetchSemanticsNodes().isNotEmpty() }
    share()

    awaitShareFailure()
    assertNull(shadowOf(activity).nextStartedActivity)
    assertEquals(published, exportRoot.listFiles().orEmpty().toSet())
    assertArrayEquals(bytes, readExport(first))
  }

  @Test
  fun chunksReadableTextPreservingBlankLinesAndLongSingleLines() {
    assertEquals(emptyList<String>(), chatReadableTextChunks(""))
    val multiLine = "\n" + (1..95).joinToString("\n") { if (it == 41) "" else "line-$it" }
    val lineChunks = chatReadableTextChunks(multiLine)
    assertTrue(lineChunks.size >= 3)
    assertEquals(multiLine, lineChunks.joinToString("\n"))

    val longSingleLine = "x".repeat(9_000)
    val longChunks = chatReadableTextChunks(longSingleLine)
    assertTrue(longChunks.size >= 3)
    assertTrue(longChunks.all { it.length <= 4_096 })
    assertEquals(longSingleLine, longChunks.joinToString(""))
  }

  // Text opens in a sheet over the folder, images on a page of their own.
  private fun leavePreview() {
    val sheet = composeRule.onAllNodes(hasContentDescription("Close")).fetchSemanticsNodes().isNotEmpty()
    composeRule.onNodeWithContentDescription(if (sheet) "Close" else "Back").performClick()
    composeRule.waitForIdle()
  }

  private fun openPreview(body: String? = null) {
    awaitFileRow()
    composeRule.onNode(hasText(gateway.name) and hasClickAction()).performClick()
    composeRule.waitUntil(READY_TIMEOUT_MS) {
      composeRule.onAllNodes(shareAction).fetchSemanticsNodes().isNotEmpty()
    }
    if (body != null) composeRule.onNodeWithText(body.trimEnd()).assertIsDisplayed()
    composeRule.onNode(shareAction).assertIsDisplayed().assertIsEnabled()
  }

  private fun awaitFileRow() {
    composeRule.waitUntil(READY_TIMEOUT_MS) {
      composeRule.onAllNodes(hasText(gateway.name) and hasClickAction()).fetchSemanticsNodes().isNotEmpty()
    }
  }

  private fun share(action: SemanticsMatcher = shareAction) {
    composeRule
      .onNode(action)
      .assertIsDisplayed()
      .assertIsEnabled()
      .performClick()
  }

  private fun awaitShareFailure() {
    composeRule.waitUntil(READY_TIMEOUT_MS) { composeRule.onAllNodesWithText(SHARE_FAILURE).fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNodeWithText(SHARE_FAILURE).assertIsDisplayed()
  }

  private fun shareUri(
    mimeType: String = "text/plain",
    action: SemanticsMatcher = shareAction,
  ): Uri {
    share(action)
    var chooser: Intent? = null
    composeRule.waitUntil(READY_TIMEOUT_MS) {
      chooser = shadowOf(activity).nextStartedActivity
      chooser != null
    }
    val selected = requireNotNull(chooser)
    assertEquals(Intent.ACTION_CHOOSER, selected.action)
    val send = requireNotNull(selected.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java))
    assertEquals(Intent.ACTION_SEND, send.action)
    assertEquals(mimeType, send.type)
    assertTrue(send.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
    return requireNotNull(send.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)).also {
      assertEquals("content", it.scheme)
    }
  }

  private fun readExport(uri: Uri): ByteArray = requireNotNull(app.contentResolver.openInputStream(uri)).use { it.readBytes() }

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
            if (::blockedCache.isInitialized) assertTrue(blockedCache.delete())
            if (exportSnapshotReady) {
              exportRoot.listFiles().orEmpty().filterNot(originalExportChildren::contains).forEach {
                assertTrue(it.deleteRecursively())
              }
              if (!exportRootExisted && exportRoot.exists()) assertTrue(exportRoot.delete())
            }
          }
        }
      }
    }
  }
}

private class WorkspaceFilesGateway : AutoCloseable {
  private val json = Json { ignoreUnknownKeys = true }

  @Volatile var body = FIRST_BODY

  @Volatile var name = FILE_NAME

  @Volatile var mimeType = "text/plain"

  @Volatile var encoding = "utf8"
  val fileRequests = AtomicInteger()
  val rejectFileGets = AtomicBoolean(false)
  private val server =
    GatewayWireTestServer { request ->
      val method = request.method
      val params = request.params
      val content = body
      val payload: JsonElement? =
        when (method) {
          "connect" -> {
            val role = params.getValue("role").jsonPrimitive.content
            json.parseToJsonElement(
              """{"type":"hello-ok","protocol":3,"server":{"host":"workspace-share-proof","version":"proof"},"features":{"methods":["agents.list","agents.workspace.list","agents.workspace.get","chat.history","chat.metadata","health","sessions.list"],"events":[]},"auth":{"role":"$role","scopes":${if (role == "operator") "[\"operator.read\",\"operator.write\"]" else "[]"}},"snapshot":{"sessionDefaults":{"mainSessionKey":"agent:main:main"}}}""",
            )
          }

          "agents.list" -> {
            json.parseToJsonElement("""{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}""")
          }

          "agents.workspace.list" -> {
            if (params["agentId"]?.jsonPrimitive?.content == "main" &&
              params["path"]
                ?.jsonPrimitive
                ?.content
                .orEmpty()
                .isEmpty()
            ) {
              json.parseToJsonElement("""{"agentId":"main","workspace":"/synthetic-workspace","path":"","parentPath":null,"entries":[{"path":"$name","name":"$name","kind":"file","size":${content.toByteArray().size},"updatedAtMs":1}],"totalEntries":1,"offset":0}""")
            } else {
              null
            }
          }

          "agents.workspace.get" -> {
            fileRequests.incrementAndGet()
            if (!rejectFileGets.get() && params["agentId"]?.jsonPrimitive?.content == "main" && params["path"]?.jsonPrimitive?.content == name) {
              buildJsonObject {
                put("agentId", JsonPrimitive("main"))
                put("workspace", JsonPrimitive("/synthetic-workspace"))
                put(
                  "file",
                  buildJsonObject {
                    put("path", JsonPrimitive(name))
                    put("name", JsonPrimitive(name))
                    put("size", JsonPrimitive(content.toByteArray().size))
                    put("updatedAtMs", JsonPrimitive(1))
                    put("mimeType", JsonPrimitive(mimeType))
                    put("encoding", JsonPrimitive(encoding))
                    put("content", JsonPrimitive(content))
                  },
                )
              }
            } else {
              null
            }
          }

          "chat.history" -> {
            json.parseToJsonElement("""{"sessionId":"workspace-share-chat","messages":[]}""")
          }

          "chat.metadata" -> {
            json.parseToJsonElement("""{"commands":[],"models":[]}""")
          }

          "sessions.list" -> {
            json.parseToJsonElement("""{"sessions":[]}""")
          }

          "health", "sessions.subscribe", "sessions.messages.subscribe" -> {
            JsonObject(emptyMap())
          }

          else -> {
            null
          }
        }
      suspend {
        if (payload != null) {
          request.reply(payload.toString())
        } else {
          request.reject(ErrorShape("INVALID_REQUEST", "Workspace share fixture does not implement this request: $method"))
        }
      }
    }
  val endpoint get() = server.endpoint

  override fun close() = runBlocking { server.close() }
}
