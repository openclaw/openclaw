package ai.openclaw.wear

import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearRpcMethod
import android.app.Activity
import android.app.Instrumentation
import android.app.RemoteInput
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import androidx.lifecycle.ViewModelProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Real launcher, input-result callback, ViewModel and wire decoder; only Phone IO is controlled. */
@RunWith(AndroidJUnit4::class)
class WearChatFlowTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val device = UiDevice.getInstance(instrumentation)
  private val failures = mutableListOf<String>()
  private val output by lazy {
    File(instrumentation.targetContext.getExternalFilesDir(null), "chat-flow").apply { mkdirs() }
  }

  @Test
  fun completeReplyIsReachableThroughTheRealLauncherAndWireDecoder() {
    val full = "HEAD SENTINEL\n" + (1..85).joinToString("\n") { "Reply line $it is complete." } + "\nTRAILING SENTINEL"
    val phone = ControlledPhone(full)
    val app = instrumentation.targetContext.applicationContext as WearApplication
    val clientField = WearApplication::class.java.getDeclaredField("proxyClient\$delegate").apply { isAccessible = true }
    val repositoryField = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
    val previousClient = clientField.get(app)
    val previousRepository = repositoryField.get(app)
    clientField.set(app, lazyOf(phone.client))
    repositoryField.set(app, lazyOf(WearGatewayRepository(phone.client)))
    WearSettingsStore(app).writeThemeMode(WearThemeMode.Dark)
    WearSettingsStore(app).writeAutoSpeak(false)
    var activity: MainActivity? = null
    try {
      activity = instrumentation.startActivitySync(Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
      lateinit var vm: WearViewModel
      instrumentation.runOnMainSync { vm = ViewModelProvider(activity)[WearViewModel::class.java] }
      awaitState("history") {
        !vm.state.value.loading &&
          vm.state.value.messages
            .isNotEmpty()
      }
      assertTrue(
        vm.state.value.messages
          .single()
          .textTruncated == true,
      )
      assertTrue(
        !vm.state.value.messages
          .single()
          .text
          .contains("TRAILING SENTINEL"),
      )
      scrollToTop()
      capture("full-01-preview")

      fun reveal(text: String) {
        repeat(100) {
          val node = device.findObject(By.text(text))
          if (node != null && node.visibleBounds.centerY() in 70..300) return
          device.swipe(192, 290, 192, 100, 8)
          SystemClock.sleep(100)
        }
        assertTrue("Reachable $text", false)
      }
      reveal("Read full reply")
      device.findObject(By.text("Read full reply")).click()
      assertTrue(device.wait(Until.hasObject(By.text("HEAD SENTINEL")), 10_000))
      capture("full-02-open")
      reveal("TRAILING SENTINEL")
      capture("full-03-tail")
      assertTrue(device.hasObject(By.text("TRAILING SENTINEL")))
      device.pressBack()
      assertTrue(device.wait(Until.hasObject(By.text("Read full reply")), 5_000))
    } finally {
      activity?.let { current -> instrumentation.runOnMainSync { current.finish() } }
      instrumentation.waitForIdleSync()
      clientField.set(app, previousClient)
      repositoryField.set(app, previousRepository)
    }
  }

  @Test
  fun closingModelPickerKeepsTheNotificationCatalog() {
    for (searchBeforeClose in listOf(false, true)) {
      val phone = ControlledPhone(slowCatalog = true)
      val app = instrumentation.targetContext.applicationContext as WearApplication
      val clientField = WearApplication::class.java.getDeclaredField("proxyClient\$delegate").apply { isAccessible = true }
      val repositoryField = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
      val previousClient = clientField.get(app)
      val previousRepository = repositoryField.get(app)
      clientField.set(app, lazyOf(phone.client))
      repositoryField.set(app, lazyOf(WearGatewayRepository(phone.client)))
      WearSettingsStore(app).writeThemeMode(WearThemeMode.Dark)
      WearSettingsStore(app).writeAutoSpeak(false)
      var activity: MainActivity? = null
      try {
        activity =
          instrumentation.startActivitySync(
            Intent(app, MainActivity::class.java)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              .putExtra(EXTRA_SESSION_KEY, "agent:main:notification")
              .putExtra(EXTRA_PHONE_NODE_ID, "synthetic-phone")
              .putExtra(EXTRA_GATEWAY_ROUTE, "fixture"),
          ) as MainActivity
        lateinit var vm: WearViewModel
        instrumentation.runOnMainSync { vm = ViewModelProvider(activity)[WearViewModel::class.java] }
        awaitState("notification catalog started") { phone.catalogStarted.isCompleted && !vm.state.value.loading }
        assertEquals(
          "agent:main:notification",
          vm.state.value.selectedSession
            ?.key,
        )
        assertEquals("openai/gpt-4o", vm.state.value.selectedModelRef)
        assertTrue(
          "app is foreground after Wear OS startup",
          device.wait(Until.hasObject(By.pkg(app.packageName)), 120_000),
        )
        val chatVisible = device.wait(Until.hasObject(By.text("Ready")), 10_000)
        capture("catalog-initial-$searchBeforeClose")
        assertTrue("notification chat is visible", chatVisible)

        fun clickVisible(selector: BySelector) {
          repeat(10) {
            val control = device.findObject(selector)
            if (control != null && control.visibleBounds.height() > 12 && control.visibleCenter.y in 70..300) {
              control.click()
              return
            }
            device.swipe(190, 290, 190, 160, 12)
            SystemClock.sleep(200)
          }
          error("Picker control is not reachable: $selector")
        }
        clickVisible(By.textStartsWith("Session:"))
        clickVisible(By.text("MODEL"))
        assertTrue(device.wait(Until.hasObject(By.text("Search models")), 5_000))
        if (searchBeforeClose) {
          instrumentation.runOnMainSync { vm.searchModels("alternate") }
          awaitState("search started") { phone.searchStarted.isCompleted }
        }
        device.pressBack()
        assertTrue(device.wait(Until.hasObject(By.text("MODEL")), 5_000))
        if (searchBeforeClose) awaitState("search cancelled") { phone.searchFinished.isCompleted }
        checkUi("catalog remains pending after closing", !phone.catalogFinished.isCompleted)
        phone.catalogGate.complete(Unit)
        phone.searchGate.complete(Unit)
        awaitState("catalog settled") { phone.catalogFinished.isCompleted }
        clickVisible(By.text("MODEL"))
        assertTrue(device.wait(Until.hasObject(By.text("Search models")), 5_000))
        device.swipe(190, 290, 190, 150, 12)
        val modelVisible = device.wait(Until.hasObject(By.text("GPT-4o")), 5_000)
        capture(if (searchBeforeClose) "catalog-after-search" else "catalog-reopened")
        checkUi(
          "catalog survives close (search=$searchBeforeClose)",
          vm.state.value.models
            .any { it.ref == "openai/gpt-4o" },
        )
        checkUi(
          "closed search stays cleared",
          vm.state.value.modelSearchQuery == null &&
            vm.state.value.modelSearchResults
              .isEmpty(),
        )
        checkUi("reopened picker lists models", modelVisible)
        checkUi("closing picker keeps the original catalog request", phone.catalogRequests == 1)
        File(output, "catalog-requests-$searchBeforeClose.txt").writeText("catalogRequests=${phone.catalogRequests}\n")
      } finally {
        activity?.let { current -> instrumentation.runOnMainSync { current.finish() } }
        instrumentation.waitForIdleSync()
        clientField.set(app, previousClient)
        repositoryField.set(app, previousRepository)
      }
    }
    File(output, "catalog-assertions.txt").writeText(if (failures.isEmpty()) "PASS\n" else failures.joinToString("\n"))
    assertEquals("Model catalog remains available after closing the picker", emptyList<String>(), failures)
  }

  @Test
  fun remoteTerminalsAndCanonicalReplacements() {
    val initialConnection = CompletableDeferred<Unit>()
    val phone = ControlledPhone(initialConnection = initialConnection)
    val app = instrumentation.targetContext.applicationContext as WearApplication
    // Reuse the existing production transport seam, without a new runtime/fixture owner.
    val clientField = WearApplication::class.java.getDeclaredField("proxyClient\$delegate")
    clientField.isAccessible = true
    val previousClient = clientField.get(app)
    clientField.set(app, lazyOf(phone.client))
    val repositoryField = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate")
    repositoryField.isAccessible = true
    val previousRepository = repositoryField.get(app)
    repositoryField.set(app, lazyOf(WearGatewayRepository(phone.client)))
    WearSettingsStore(app).writeThemeMode(WearThemeMode.Dark)
    WearSettingsStore(app).writeAutoSpeak(false)
    val monitor =
      object : Instrumentation.ActivityMonitor() {
        override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
          val result = Intent()
          RemoteInput.addResultsToIntent(
            arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).setLabel("Message").build()),
            result,
            Bundle().apply { putCharSequence(REPLY_RESULT_KEY, "Hello") },
          )
          return Instrumentation.ActivityResult(Activity.RESULT_OK, result)
        }
      }
    var activity: MainActivity? = null
    try {
      activity =
        instrumentation.startActivitySync(
          Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        ) as MainActivity
      lateinit var vm: WearViewModel
      instrumentation.runOnMainSync { vm = ViewModelProvider(activity)[WearViewModel::class.java] }
      // Register input callbacks before the phone supplies a conversation.
      assertTrue(device.wait(Until.hasObject(By.text("Checking phone")), 10_000))
      initialConnection.complete(Unit)
      awaitState("initial history") { !vm.state.value.loading && vm.state.value.connected }
      instrumentation.addMonitor(monitor)
      capture("00-ready")
      for (terminal in listOf("aborted", "error")) {
        scrollToType()
        val priorSends = phone.sends
        device.findObject(By.text("Type")).click()
        awaitState("accepted send") { phone.sends == priorSends + 1 && !vm.state.value.sending && !vm.state.value.loading }
        assertTrue("real input callback sends Hello", phone.lastMessage == "Hello")
        scrollToTop()
        capture("$terminal-01-accepted")
        phone.emit("error", runId = "older-run")
        awaitState("foreign terminal refresh") { !vm.state.value.loading }
        capture("$terminal-02-foreign")
        // A stale foreign terminal must not settle the newly accepted reply.
        checkUi("$terminal foreign terminal preserves pending reply", device.hasObject(By.text("Sending")) || device.hasObject(By.text("Agent working")))
        phone.emit(terminal)
        awaitState("remote terminal refresh") { !vm.state.value.loading && vm.state.value.activeRunId == null }
        scrollToTop()
        capture("$terminal-03-terminal")
        checkUi("$terminal settles Sending with unchanged history", !device.hasObject(By.text("Sending")))
        checkUi("$terminal visible outcome", device.hasObject(By.text(if (terminal == "error") "Error" else "Ready")))
        assertTrue(
          "no assistant fabricated by terminal",
          vm.state.value.messages
            .isEmpty(),
        )
        instrumentation.runOnMainSync { vm.refresh() }
        awaitState("explicit refresh") { !vm.state.value.loading }
        scrollToTop()
        capture("$terminal-04-refreshed")
        checkUi("$terminal outcome survives refresh", device.hasObject(By.text(if (terminal == "error") "Error" else "Ready")))
      }
      phone.emit("delta", runId = "stream-run", text = "Hello world")
      awaitState("canonical stream") { vm.state.value.activeRunId == "stream-run" }
      capture("stream-01-world")
      phone.emit("delta", runId = "stream-run", text = "Hello")
      SystemClock.sleep(700)
      capture("stream-02-shrink")
      checkUi("ordered canonical replacement shrinks", vm.state.value.streamText == "Hello")
      phone.emit("delta", runId = "stream-run", text = "")
      SystemClock.sleep(700)
      capture("stream-03-clear")
      checkUi("ordered canonical replacement clears", vm.state.value.streamText == "")
      File(output, "assertions.txt").writeText(if (failures.isEmpty()) "PASS\n" else failures.joinToString("\n"))
      assertEquals("Regression invariants", emptyList<String>(), failures)
    } finally {
      instrumentation.removeMonitor(monitor)
      activity?.let { current -> instrumentation.runOnMainSync { current.finish() } }
      instrumentation.waitForIdleSync()
      clientField.set(app, previousClient)
      repositoryField.set(app, previousRepository)
    }
  }

  private fun checkUi(
    label: String,
    passed: Boolean,
  ) {
    if (!passed) failures += label
  }

  private fun scrollToType() {
    repeat(6) {
      val button = device.findObject(By.text("Type"))
      if (button != null && button.isEnabled && button.visibleBounds.height() > 12) return
      device.swipe(190, 290, 190, 130, 12)
      SystemClock.sleep(200)
    }
    assertTrue("Type action is reachable", device.wait(Until.hasObject(By.text("Type")), 3_000))
  }

  private fun scrollToTop() {
    repeat(5) { device.swipe(190, 135, 190, 300, 12) }
    SystemClock.sleep(500)
  }

  private fun capture(name: String) {
    SystemClock.sleep(900)
    assertTrue(device.takeScreenshot(File(output, "$name.png")))
    device.dumpWindowHierarchy(File(output, "$name.xml"))
  }

  private fun awaitState(
    label: String,
    predicate: () -> Boolean,
  ) {
    val deadline = SystemClock.elapsedRealtime() + 15_000
    while (!predicate() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
    assertTrue(label, predicate())
    instrumentation.waitForIdleSync()
    SystemClock.sleep(300)
  }

  private class ControlledPhone(
    private val fullReply: String? = null,
    private val initialConnection: CompletableDeferred<Unit>? = null,
    private val slowCatalog: Boolean = false,
  ) {
    var catalogRequests = 0
    val catalogGate = CompletableDeferred<Unit>()
    val catalogStarted = CompletableDeferred<Unit>()
    val catalogFinished = CompletableDeferred<Unit>()
    val searchGate = CompletableDeferred<Unit>()
    val searchStarted = CompletableDeferred<Unit>()
    val searchFinished = CompletableDeferred<Unit>()
    var sequence = 0L
    var sends = 0
    var runId = "not-sent"
    var lastMessage: String? = null
    val client: WearProxyClient =
      WearProxyClient(
        nodeResolver =
          WearNodeResolver {
            initialConnection?.await()
            WearPhoneChange("synthetic-phone")
          },
        transport = WearMessageTransport { _, path, bytes -> respond(path, bytes) },
      )

    private suspend fun respond(
      path: String,
      bytes: ByteArray,
    ) {
      assertEquals(WearProtocol.REQUEST_PATH, path)
      val request = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Request
      val result =
        when (request.method) {
          WearRpcMethod.ProxyStatus -> {
            val capabilities = if (slowCatalog) "model-controls,session-scoped-model-catalog,model-catalog-search,scoped-session-selection-lookup,notification-session-selection-lookup" else "reply-text"
            Json.parseToJsonElement("""{"connected":true,"gatewayRoute":"fixture","activeAgentId":"main","activeSessionKey":"agent:main:proof","selectedModelRef":"openai/gpt-4o","capabilities":[${capabilities.split(',').joinToString(",") { "\"$it\"" }}]}""")
          }

          WearRpcMethod.SessionsList -> {
            Json.parseToJsonElement("""{"gatewayRoute":"fixture","selectedSessionValid":true,"selectedSessionAgentId":"main","sessions":[{"key":"agent:main:proof","displayName":"Test chat","agentId":"main","modelRef":"openai/gpt-4o","hasActiveRun":false}]}""")
          }

          WearRpcMethod.ModelsList -> {
            val search = "query" in request.params
            if (search || ("selectedModelRef" in request.params && request.params["sessionKey"]?.jsonPrimitive?.content == "agent:main:notification")) {
              if (!search) catalogRequests += 1
              val started = if (search) searchStarted else catalogStarted
              val gate = if (search) searchGate else catalogGate
              val finished = if (search) searchFinished else catalogFinished
              started.complete(Unit)
              try {
                gate.await()
              } finally {
                finished.complete(Unit)
              }
            }
            Json.parseToJsonElement(if (search) """{"models":[{"id":"gpt-4o-mini","provider":"openai","name":"GPT-4o mini","ref":"openai/gpt-4o-mini"}]}""" else """{"models":[{"id":"gpt-4o","provider":"openai","name":"GPT-4o","ref":"openai/gpt-4o"}]}""")
          }

          WearRpcMethod.ReplyText -> {
            WearReplyText.encode(
              WearReplyText.page(
                checkNotNull(fullReply),
                "native-proof",
                request.params
                  .getValue("offset")
                  .jsonPrimitive.content
                  .toInt(),
                request.params["revision"]?.jsonPrimitive?.content,
              ),
            )
          }

          WearRpcMethod.ChatHistory -> {
            if (fullReply != null) {
              buildJsonObject {
                put("sessionKey", "agent:main:proof")
                put(
                  "messages",
                  kotlinx.serialization.json.buildJsonArray {
                    add(
                      buildJsonObject {
                        put("id", "row")
                        put("entryId", "canonical")
                        put("role", "assistant")
                        put("content", fullReply.take(250))
                        put("textTruncated", true)
                      },
                    )
                  },
                )
              }
            } else {
              Json.parseToJsonElement("""{"sessionKey":${request.params.getValue("sessionKey")},"messages":[],"selectedModelRef":"openai/gpt-4o"}""")
            }
          }

          WearRpcMethod.ChatSend -> {
            runId =
              request.params
                .getValue("idempotencyKey")
                .jsonPrimitive.content
            lastMessage =
              request.params
                .getValue("message")
                .jsonPrimitive.content
            sends += 1
            buildJsonObject {
              put("runId", runId)
              put("status", "started")
            }
          }

          else -> {
            error("Unexpected controlled IO: " + request.method)
          }
        }
      client.handleMessage(
        "synthetic-phone",
        WearProtocol.RESPONSE_PATH,
        WearProtocolCodec.encode(WearMessage.Response(requestId = request.requestId, ok = true, result = result, eventStreamId = "proof-epoch", eventSequence = sequence)),
      )
    }

    fun emit(
      state: String,
      runId: String = this.runId,
      text: String? = null,
    ) = runBlocking {
      sequence += 1
      val payload: JsonObject =
        buildJsonObject {
          put("sessionKey", "agent:main:proof")
          put("runId", runId)
          put("state", state)
          if (text != null) {
            put("streamText", text)
            put("streamTextComplete", true)
          }
        }
      client.handleMessage(
        "synthetic-phone",
        WearProtocol.EVENT_PATH,
        WearProtocolCodec.encode(WearMessage.Event(sequence = sequence, event = WearEventType.Chat, payload = payload, streamId = "proof-epoch")),
      )
    }
  }
}
