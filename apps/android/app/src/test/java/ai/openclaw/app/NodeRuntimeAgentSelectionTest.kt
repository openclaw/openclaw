package ai.openclaw.app

import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatCacheScope
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatSessionDeletion
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.selectChatAgentSessionKey
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayHelloSummary
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NodeRuntimeAgentSelectionTest {
  @Test
  fun browserFocusAvailabilityFollowsOperatorHelloAndDisconnect() {
    val runtime = createConnectedRuntime()
    try {
      for (capabilities in listOf(null, setOf("control-ui-browser-focus"), emptySet())) {
        reconnectOperator(runtime, capabilities = capabilities)
        assertEquals(capabilities?.contains("control-ui-browser-focus") == true, runtime.gatewayControlPage.value?.browserFocusAvailable)
      }
      reconnectOperator(runtime, capabilities = setOf("control-ui-browser-focus"))
      val session = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
      ReflectionHelpers.getField<(String) -> Unit>(session, "onDisconnected")("Gateway closed")
      assertEquals(false, runtime.gatewayControlPage.value?.browserFocusAvailable)
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun legacyHintsPreserveActiveCatalogsAndCatchUpAtBoundedCadence() =
    runTest {
      val runtime = createConnectedRuntime()
      val gateway = NodeRuntimeGatewayTestFixture(runtime, testScheduler)
      val originalChatScope = ReflectionHelpers.getField<CoroutineScope>(runtime.chat, "scope")
      gateway.controlRuntimeTime()
      ReflectionHelpers.setField(runtime.chat, "scope", ReflectionHelpers.getField<CoroutineScope>(runtime, "scope"))
      val firstResponse = CompletableDeferred<String>()
      val laterResponse = CompletableDeferred<String>()
      val responses = ConcurrentHashMap<String, Int>()
      val revision = AtomicInteger()
      try {
        gateway.respond = { request ->
          when (request.method) {
            "models.list" -> {
              val owner = modelReadOwner(request)
              val count = responses.merge(owner, 1, Int::plus)
              if (count == 1) firstResponse.await() else laterResponse.await()
            }

            "chat.metadata" -> {
              """{"commands":[{"name":"command-${revision.get()}","textAliases":["/command-${revision.get()}"]}]}"""
            }

            "models.authStatus" -> {
              """{"providers":[{"provider":"credential-${revision.get()}","status":"ok","profiles":[]}]}"""
            }

            else -> {
              null
            }
          }
        }
        runBlocking { gateway.connect(capabilities = setOf("session-scoped-model-catalog")) }
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels()
        runtime.chat.handleGatewayEvent("health", null)
        runCurrent()
        runBlocking { gateway.await { modelReadCounts(gateway).size == 3 } }
        assertEquals(mapOf("general" to 1, "provider" to 1, "chat" to 1), modelReadCounts(gateway))

        repeat(20) {
          publishMetadataChange(runtime)
          advanceTimeBy(500)
          runCurrent()
        }
        runBlocking { gateway.awaitWire() }
        assertEquals("Repeated hints must join active reads", mapOf("general" to 1, "provider" to 1, "chat" to 1), modelReadCounts(gateway))
        firstResponse.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
        runBlocking {
          gateway.await {
            runtime.modelCatalog.value.map { it.id } == listOf("current") &&
              runtime.providerModelCatalog.value.map { it.id } == listOf("current") &&
              runtime.chat.modelCatalog.value
                .map { it.id } == listOf("current") && modelCatalogsSettled(runtime)
          }
        }
        assertEquals("Legacy observations cannot discard the active general catalog", listOf("current"), runtime.modelCatalog.value.map { it.id })
        assertEquals("Legacy observations cannot discard the active provider catalog", listOf("current"), runtime.providerModelCatalog.value.map { it.id })
        assertEquals(
          "Legacy observations cannot discard the active chat catalog",
          listOf("current"),
          runtime.chat.modelCatalog.value
            .map { it.id },
        )
        assertEquals(mapOf("general" to 1, "provider" to 1, "chat" to 1), modelReadCounts(gateway))

        // Catch up at the original fixed window without further hints.
        revision.set(1)
        laterResponse.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture","available":false}]}""")
        advanceTimeBy(20_000)
        runCurrent()
        runBlocking {
          gateway.await {
            modelReadCounts(gateway).values.all { it >= 2 } && runtime.chat.modelCatalog.value
              .singleOrNull()
              ?.available == false &&
              runtime.chat.commands.value
                .map { it.name } == listOf("command-1") &&
              runtime.modelAuthProviders.value.map { it.id } == listOf("credential-1") && modelCatalogsSettled(runtime)
          }
        }
        assertEquals(mapOf("general" to 2, "provider" to 2, "chat" to 2), modelReadCounts(gateway))
        assertEquals(
          false,
          runtime.chat.modelCatalog.value
            .single()
            .available,
        )
        assertEquals(
          listOf("command-1"),
          runtime.chat.commands.value
            .map { it.name },
        )
        assertEquals(listOf("credential-1"), runtime.modelAuthProviders.value.map { it.id })
      } finally {
        firstResponse.complete("""{"models":[]}""")
        laterResponse.complete("""{"models":[]}""")
        ReflectionHelpers.setField(runtime.chat, "scope", originalChatScope)
        runBlocking { gateway.close() }
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun continuousLegacyHintsCannotDelayChangesOrThrottleExplicitRefreshes() =
    runTest {
      val runtime = createConnectedRuntime()
      val gateway = NodeRuntimeGatewayTestFixture(runtime, testScheduler)
      gateway.controlRuntimeTime()

      fun reads() = gateway.requests.count { it.method == "models.list" && modelReadOwner(it) != "chat" }
      val revision = AtomicInteger()
      try {
        gateway.respond = { request ->
          when (request.method) {
            "models.list" -> {
              if (modelReadOwner(request) == "chat") {
                """{"models":[]}"""
              } else {
                """{"models":[{"id":"current","name":"Revision ${revision.get()}","provider":"fixture"}]}"""
              }
            }

            "models.authStatus" -> {
              """{"providers":[]}"""
            }

            else -> {
              null
            }
          }
        }
        runBlocking { gateway.connect(capabilities = setOf("session-scoped-model-catalog")) }
        publishMetadataChange(runtime)
        runCurrent()
        runBlocking { gateway.await { reads() >= 2 && modelCatalogsSettled(runtime) } }
        assertEquals(2, reads())
        revision.set(1)
        repeat(60) {
          advanceTimeBy(500)
          publishMetadataChange(runtime)
          runCurrent()
        }
        runBlocking {
          gateway.await {
            reads() >= 4 && runtime.providerModelCatalog.value
              .singleOrNull()
              ?.name == "Revision 1" && modelCatalogsSettled(runtime)
          }
        }
        assertEquals("Continuous hints admit one batch each fixed window", 4, reads())
        assertEquals(
          "Revision 1",
          runtime.providerModelCatalog.value
            .single()
            .name,
        )

        for (payload in listOf(
          """{"modelCatalogChanged":true}""",
          """{"modelCatalogChanged":false,"authChanged":true}""",
          """{"modelCatalogChanged":false,"modelSelectionChanged":true}""",
        )) {
          val before = reads()
          publishMetadataChange(runtime, payload)
          runCurrent()
          runBlocking { gateway.await { reads() >= before + 2 && modelCatalogsSettled(runtime) } }
          assertEquals("Semantic invalidations bypass the legacy cadence", before + 2, reads())
        }
        val beforeManual = reads()
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels(refresh = true)
        runCurrent()
        runBlocking { gateway.await { reads() >= beforeManual + 2 && modelCatalogsSettled(runtime) } }
        assertEquals(beforeManual + 2, reads())

        publishMetadataChange(runtime)
        runtime.selectChatAgent("beta")
        runCurrent()
        runBlocking { gateway.await { runtime.modelCatalog.value.isNotEmpty() && runtime.providerModelCatalog.value.isNotEmpty() && modelCatalogsSettled(runtime) } }
        val afterSwitch = reads()
        advanceTimeBy(30_000)
        runCurrent()
        runBlocking { gateway.awaitWire() }
        assertEquals(afterSwitch, reads())

        publishMetadataChange(runtime, """{"agentId":"beta"}""")
        runCurrent()
        runBlocking { gateway.await { reads() >= afterSwitch + 2 && modelCatalogsSettled(runtime) } }
        val beforeCatchUp = reads()
        revision.set(2)
        publishMetadataChange(runtime, """{"agentId":"beta"}""")
        publishMetadataChange(runtime, """{"agentId":"other"}""")
        advanceTimeBy(30_000)
        runCurrent()
        runBlocking {
          gateway.await {
            reads() >= beforeCatchUp + 2 && runtime.providerModelCatalog.value
              .singleOrNull()
              ?.name == "Revision 2" && modelCatalogsSettled(runtime)
          }
        }
        assertEquals(beforeCatchUp + 2, reads())
        assertEquals(
          "Revision 2",
          runtime.providerModelCatalog.value
            .single()
            .name,
        )

        publishMetadataChange(runtime)
        runtime.disconnect()
        runCurrent()
        val afterDisconnect = reads()
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals("Disconnect retires the old Gateway's pending hint", afterDisconnect, reads())
      } finally {
        runBlocking { gateway.close() }
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun generalCatalogStatusRecoversFailedReadWithoutSupersedingRecovery() =
    runTest {
      val runtime = createConnectedRuntime()
      val gateway = NodeRuntimeGatewayTestFixture(runtime, testScheduler)
      gateway.controlRuntimeTime()
      val recovered = CompletableDeferred<String>()
      val responses = AtomicInteger()

      fun reads() = gateway.requests.count { it.method == "models.list" && modelReadOwner(it) == "general" }
      val status = """{"modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}"""
      try {
        gateway.respond = { request ->
          if (request.method == "models.list" && modelReadOwner(request) == "general") {
            if (responses.incrementAndGet() == 1) throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "catalog read failed"))
            recovered.await()
          } else {
            null
          }
        }
        runBlocking { gateway.connect(capabilities = setOf("session-scoped-model-catalog")) }
        val failed = gateway.captureRefresh { runtime.refreshModelCatalog() }
        runBlocking { gateway.await { failed.isCompleted } }
        assertTrue(runtime.modelCatalog.value.isEmpty())
        publishMetadataChange(runtime, status)
        runCurrent()
        runBlocking { gateway.await { reads() >= 2 } }
        assertEquals("Unchanged provider settlement must recover a failed general read", 2, reads())
        repeat(20) { publishMetadataChange(runtime, status) }
        runCurrent()
        runBlocking { gateway.awaitWire() }
        assertEquals("Status observations join the active general recovery", 2, reads())
        recovered.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
        runBlocking { gateway.await { runtime.modelCatalog.value.map { it.id } == listOf("current") && modelCatalogsSettled(runtime) } }
        assertEquals(listOf("current"), runtime.modelCatalog.value.map { it.id })
        repeat(20) { publishMetadataChange(runtime, status) }
        runCurrent()
        runBlocking { gateway.awaitWire() }
        assertEquals("A clean response absorbs settlement without polling", 2, reads())
      } finally {
        recovered.complete("""{"models":[]}""")
        runBlocking { gateway.close() }
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun generalCatalogPendingResponseRetainsOneStatusCatchUp() =
    runTest {
      val runtime = createConnectedRuntime()
      val gateway = NodeRuntimeGatewayTestFixture(runtime, testScheduler)
      gateway.controlRuntimeTime()
      val initial = CompletableDeferred<String>()
      val responses = AtomicInteger()

      fun reads() = gateway.requests.count { it.method == "models.list" && modelReadOwner(it) == "general" }
      val status = """{"modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}"""
      try {
        gateway.respond = { request ->
          if (request.method == "models.list" && modelReadOwner(request) == "general") {
            if (responses.incrementAndGet() == 1) initial.await() else """{"models":[{"id":"current","name":"Current","provider":"fixture"}]}"""
          } else {
            null
          }
        }
        runBlocking { gateway.connect(capabilities = setOf("session-scoped-model-catalog")) }
        runtime.refreshModelCatalog()
        runCurrent()
        runBlocking { gateway.await { reads() >= 1 } }
        repeat(20) { publishMetadataChange(runtime, status) }
        runCurrent()
        runBlocking { gateway.awaitWire() }
        assertEquals(1, reads())
        initial.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}],"pendingProviders":["fixture"]}""")
        runBlocking { gateway.await { reads() >= 2 && runtime.modelCatalog.value.map { it.id } == listOf("current") && modelCatalogsSettled(runtime) } }
        assertEquals("A pending response keeps one settlement catch-up", 2, reads())
        assertEquals(listOf("current"), runtime.modelCatalog.value.map { it.id })
        repeat(20) { publishMetadataChange(runtime, status) }
        runCurrent()
        runBlocking { gateway.awaitWire() }
        assertEquals(2, reads())
      } finally {
        initial.complete("""{"models":[]}""")
        runBlocking { gateway.close() }
      }
    }

  private fun modelReadOwner(request: GatewayWireRequest): String =
    when {
      "sessionKey" in request.params -> "chat"
      "view" in request.params -> "provider"
      else -> "general"
    }

  private fun modelReadCounts(gateway: NodeRuntimeGatewayTestFixture): Map<String, Int> =
    gateway.requests
      .filter { it.method == "models.list" }
      .groupingBy(::modelReadOwner)
      .eachCount()

  // General catalog reads have no public busy flag. Settle both owners before advancing virtual time.
  private fun modelCatalogsSettled(runtime: NodeRuntime): Boolean =
    ReflectionHelpers.getField<Any?>(runtime, "modelCatalogRefresh") == null &&
      ReflectionHelpers.getField<Any?>(runtime, "providerModelCatalogRefresh") == null

  private fun publishMetadataChange(
    runtime: NodeRuntime,
    payload: String = "{}",
  ) {
    ReflectionHelpers.callInstanceMethod<Unit>(
      runtime,
      "handleGatewayEvent",
      ReflectionHelpers.ClassParameter.from(String::class.java, "chat.metadata.changed"),
      ReflectionHelpers.ClassParameter.from(String::class.java, payload),
    )
  }

  @Test
  fun selectedAgentPublishesRefreshFailureAndSuccessfulEmptyResult() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val catalogJobs = Channel<Job>(Channel.UNLIMITED)
      val response = AtomicReference("""{"models":[{"id":"previous","name":"Previous","provider":"fixture","available":true}]}""")
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, paramsJson ->
          assertEquals(
            "beta",
            Json
              .parseToJsonElement(paramsJson.orEmpty())
              .jsonObject["agentId"]
              ?.jsonPrimitive
              ?.content,
          )
          when (method) {
            "models.list" -> {
              catalogJobs.send(currentCoroutineContext().job)
              response.get()
            }

            "models.authStatus" -> {
              """{"providers":[{"provider":"current-credential","status":"ok","profiles":[]}]}"""
            }

            else -> {
              error("Unexpected catalog request: $method")
            }
          }
        }
        runtime.selectChatAgent("beta")
        withTimeout(2_000) { repeat(2) { catalogJobs.receive().join() } }
        assertEquals(listOf("previous"), runtime.providerModelCatalog.value.map { it.id })

        response.set("""{"models":[{"id":"compatible","name":"Compatible","provider":"fixture","available":true}],"refreshFailed":true}""")
        runtime.refreshProviderModels(refresh = true)
        withTimeout(2_000) { catalogJobs.receive().join() }

        assertEquals(listOf("compatible"), runtime.providerModelCatalog.value.map { it.id })
        assertEquals(listOf("current-credential"), runtime.modelAuthProviders.value.map { it.id })
        assertFalse("A failed refresh must remain visible alongside its returned rows", runtime.providerModelCatalogErrorText.value.isNullOrBlank())
        assertFalse(runtime.providerModelCatalogRefreshing.value)

        response.set("""{"models":[],"refreshFailed":false}""")
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels(refresh = true)
        withTimeout(2_000) { repeat(2) { catalogJobs.receive().join() } }
        assertTrue(runtime.modelCatalog.value.isEmpty())
        assertTrue(runtime.providerModelCatalog.value.isEmpty())
        assertEquals(null, runtime.providerModelCatalogErrorText.value)
        assertFalse(runtime.providerModelCatalogRefreshing.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        catalogJobs.close()
      }
    }

  @Test
  fun catalogStatusRecoveryClearsProviderWarningWithoutChangingRows() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val originalScope = ReflectionHelpers.getField<CoroutineScope>(runtime, "scope")
      var failTransport = false
      var catalogReads = 0
      try {
        ReflectionHelpers.setField(runtime, "scope", CoroutineScope(originalScope.coroutineContext + Dispatchers.Unconfined))
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          when (method) {
            "models.list" -> {
              catalogReads += 1
              if (failTransport) error("catalog transport timed out")
              """{"models":[{"id":"unchanged","name":"Unchanged","provider":"fixture"}]}"""
            }

            "models.authStatus" -> {
              """{"providers":[]}"""
            }

            else -> {
              error("Unexpected status-recovery request: $method")
            }
          }
        }
        runtime.refreshProviderModels()
        assertEquals(listOf("unchanged"), runtime.providerModelCatalog.value.map { it.id })
        assertEquals(1, catalogReads)
        failTransport = true
        runtime.refreshProviderModels(refresh = true)
        assertFalse("The failed discovery read must remain visible", runtime.providerModelCatalogErrorText.value.isNullOrBlank())
        assertEquals(2, catalogReads)

        // The server's unchanged discovery can finish after the app-side read failed.
        failTransport = false
        ReflectionHelpers.callInstanceMethod<Unit>(
          runtime,
          "handleGatewayEvent",
          ReflectionHelpers.ClassParameter.from(String::class.java, "chat.metadata.changed"),
          ReflectionHelpers.ClassParameter.from(String::class.java, """{"modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}"""),
        )

        assertEquals("Successful status recovery must clear the retained provider warning", null, runtime.providerModelCatalogErrorText.value)
        assertEquals(listOf("unchanged"), runtime.providerModelCatalog.value.map { it.id })
        assertEquals("Status recovery needs only its provider-config read", 3, catalogReads)
        assertFalse(runtime.providerModelCatalogRefreshing.value)
      } finally {
        ReflectionHelpers.setField(runtime, "scope", originalScope)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun failedRefreshCannotRestoreRowsWithRejectedAuth() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val catalogJobs = Channel<Job>(Channel.UNLIMITED)
      val response = AtomicReference("""{"models":[{"id":"retired-private-model","name":"Retired private model","provider":"fixture","available":true}]}""")
      val authResponse = AtomicReference("""{"providers":[{"provider":"fixture","status":"ok","profiles":[]}]}""")
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          when (method) {
            "models.list" -> {
              catalogJobs.send(currentCoroutineContext().job)
              response.get()
            }

            "models.authStatus" -> {
              authResponse.get()
            }

            else -> {
              error("Unexpected catalog request: $method")
            }
          }
        }
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels()
        withTimeout(2_000) { repeat(2) { catalogJobs.receive().join() } }
        assertEquals(listOf("retired-private-model"), runtime.modelCatalog.value.map { it.id })
        assertEquals(listOf("retired-private-model"), runtime.providerModelCatalog.value.map { it.id })

        response.set("""{"models":[],"refreshFailed":true,"providerOutcomes":[{"provider":"fixture","status":"auth-rejected"}]}""")
        authResponse.set("""{"providers":[{"provider":"fixture","status":"missing","profiles":[]}]}""")
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels(refresh = true)
        withTimeout(2_000) { repeat(2) { catalogJobs.receive().join() } }

        assertTrue(runtime.modelCatalog.value.isEmpty())
        assertTrue(runtime.providerModelCatalog.value.isEmpty())
        assertEquals(
          "missing",
          runtime.modelAuthProviders.value
            .single()
            .status,
        )
        assertFalse("An unavailable empty result must show the refresh failure", runtime.providerModelCatalogErrorText.value.isNullOrBlank())
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        catalogJobs.close()
      }
    }

  @Test
  fun publicationsRefreshOnlySelectedAgentCatalogsWithoutDiscovery() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val originalScope = ReflectionHelpers.getField<CoroutineScope>(runtime, "scope")
      val catalogRequests = Channel<Pair<JsonObject, Job>>(Channel.UNLIMITED)
      val revision = AtomicInteger(0)
      try {
        // Settle these synchronous request stubs inline without joining unrelated runtime work.
        ReflectionHelpers.setField(runtime, "scope", CoroutineScope(originalScope.coroutineContext + Dispatchers.Unconfined))
        runtime.gatewayDataRequestOverrideForTests = { _, method, paramsJson ->
          when (method) {
            "models.list" -> {
              catalogRequests.send(Json.parseToJsonElement(paramsJson.orEmpty()).jsonObject to currentCoroutineContext().job)
              if (revision.get() == 0) {
                """{"models":[]}"""
              } else {
                """{"models":[{"id":"model-${revision.get()}","provider":"fixture","name":"Published","available":true}]}"""
              }
            }

            "models.authStatus" -> {
              assertEquals(
                "beta",
                Json
                  .parseToJsonElement(paramsJson.orEmpty())
                  .jsonObject["agentId"]
                  ?.jsonPrimitive
                  ?.content,
              )
              """{"providers":[{"provider":"credential-${revision.get()}","status":"ok","profiles":[]}]}"""
            }

            "config.get" -> {
              """{"config":{}}"""
            }

            else -> {
              error("Unexpected publication request: $method")
            }
          }
        }
        runtime.selectChatAgent("beta")
        withTimeout(2_000) {
          repeat(2) { catalogRequests.receive().second.join() }
        }
        assertTrue(runtime.modelCatalog.value.isEmpty())
        assertTrue(runtime.providerModelCatalog.value.isEmpty())
        assertEquals(
          "credential-0",
          runtime.modelAuthProviders.value
            .single()
            .id,
        )
        var publishedRevision = 0
        val publications =
          listOf(
            Triple("chat.metadata.changed", """{"agentId":"beta","modelCatalogChanged":false,"authChanged":false}""", false),
            Triple("chat.metadata.changed", """{"agentId":"other","modelCatalogChanged":true}""", false),
            Triple("chat.metadata.changed", """{"agentId":" BETA ","modelCatalogChanged":true}""", true),
            Triple("chat.metadata.changed", """{"agentId":"beta","modelCatalogChanged":false,"authChanged":true}""", true),
            Triple("chat.metadata.changed", """{"modelCatalogChanged":false,"modelSelectionChanged":true}""", true),
            Triple("chat.metadata.changed", "{}", true),
            Triple("config.changed", "{}", true),
          )
        for ((event, payload, refreshes) in publications) {
          revision.incrementAndGet()
          ReflectionHelpers.callInstanceMethod<Unit>(
            runtime,
            "handleGatewayEvent",
            ReflectionHelpers.ClassParameter.from(String::class.java, event),
            ReflectionHelpers.ClassParameter.from(String::class.java, payload),
          )
          withTimeout(2_000) {
            if (refreshes) {
              publishedRevision = revision.get()
              repeat(2) {
                val (params, job) = catalogRequests.receive()
                job.join()
                assertEquals("beta", params["agentId"]?.jsonPrimitive?.content)
                assertFalse(params.containsKey("refresh"))
              }
            }
          }
          assertTrue("Unexpected catalog read for $event: $payload", catalogRequests.tryReceive().isFailure)
          val expectedModels = if (publishedRevision == 0) emptyList() else listOf("model-$publishedRevision")
          assertEquals(expectedModels, runtime.modelCatalog.value.map { it.id })
          assertEquals(expectedModels, runtime.providerModelCatalog.value.map { it.id })
          assertEquals(
            "credential-$publishedRevision",
            runtime.modelAuthProviders.value
              .single()
              .id,
          )
        }
      } finally {
        ReflectionHelpers.setField(runtime, "scope", originalScope)
        closeNodeRuntimeTestFixture(runtime)
        catalogRequests.close()
      }
    }

  @Test
  fun defaultModelReadsKeepTheLegacyGatewayContract() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val catalogJobs = Channel<Job>(Channel.UNLIMITED)
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, paramsJson ->
          when (method) {
            "models.list" -> {
              catalogJobs.send(currentCoroutineContext().job)
              if ("agentId" in Json.parseToJsonElement(paramsJson.orEmpty()).jsonObject) {
                throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "Legacy catalog parameters unsupported"))
              }
              """{"models":[{"id":"legacy-model","provider":"fixture","name":"Legacy"}]}"""
            }

            "models.authStatus" -> {
              """{"providers":[{"provider":"legacy-credential","status":"ok","profiles":[]}]}"""
            }

            else -> {
              error("Unexpected model request: $method")
            }
          }
        }
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels()
        withTimeout(2_000) {
          val jobs = listOf(catalogJobs.receive(), catalogJobs.receive())
          jobs.forEach { it.join() }
        }
        assertEquals(listOf("legacy-model"), runtime.modelCatalog.value.map { it.id })
        assertEquals(listOf("legacy-model"), runtime.providerModelCatalog.value.map { it.id })
        assertEquals(listOf("legacy-credential"), runtime.modelAuthProviders.value.map { it.id })
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        catalogJobs.close()
      }
    }

  @Test
  fun selectingAgentPublishesItsModelsWithoutAnotherPageRead() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, paramsJson ->
          val agentId =
            Json
              .parseToJsonElement(paramsJson.orEmpty())
              .jsonObject["agentId"]
              ?.jsonPrimitive
              ?.content ?: "alpha"
          when (method) {
            "models.list" -> {
              """{"models":[{"id":"$agentId-model","provider":"fixture","name":"$agentId"}]}"""
            }

            "models.authStatus" -> {
              """{"providers":[{"provider":"$agentId-credential","status":"ok","profiles":[]}]}"""
            }

            else -> {
              error("Unexpected model request: $method")
            }
          }
        }
        runtime.selectChatAgent("beta")

        val catalog = withTimeout(2_000) { runtime.modelCatalog.first { it.isNotEmpty() } }
        val providerCatalog = withTimeout(2_000) { runtime.providerModelCatalog.first { it.isNotEmpty() } }
        val providers = withTimeout(2_000) { runtime.modelAuthProviders.first { it.isNotEmpty() } }
        assertEquals("beta-model", catalog.single().id)
        assertEquals("beta-model", providerCatalog.single().id)
        assertEquals("beta-credential", providers.single().id)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun switchingAwayAndBackRetiresPendingModelReads() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val phase = AtomicInteger(0)
      val catalogStarted = CompletableDeferred<Job>()
      val providerCatalogStarted = CompletableDeferred<Job>()
      val catalogResponse = CompletableDeferred<String>()
      val providerCatalogResponse = CompletableDeferred<String>()
      val newReads = Channel<Job>(Channel.UNLIMITED)
      val newResponse = CompletableDeferred<Unit>()
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, paramsJson ->
          val params = Json.parseToJsonElement(paramsJson.orEmpty()).jsonObject
          val agentId = params["agentId"]?.jsonPrimitive?.content ?: "alpha"
          when (method) {
            "models.list" -> {
              when (phase.get()) {
                1 -> {
                  if (params["view"]?.jsonPrimitive?.content == "provider-config") {
                    providerCatalogStarted.complete(currentCoroutineContext().job)
                    providerCatalogResponse.await()
                  } else {
                    catalogStarted.complete(currentCoroutineContext().job)
                    catalogResponse.await()
                  }
                }

                2 -> {
                  assertFalse("Owner changes must not request discovery", params.containsKey("refresh"))
                  newReads.send(currentCoroutineContext().job)
                  newResponse.await()
                  """{"models":[{"id":"$agentId-current","name":"$agentId current","provider":"fixture"}]}"""
                }

                else -> {
                  """{"models":[{"id":"alpha-model","name":"Alpha","provider":"fixture"}]}"""
                }
              }
            }

            "models.authStatus" -> {
              """{"providers":[{"provider":"$agentId-credential","status":"ok","profiles":[]}]}"""
            }

            else -> {
              error("Unexpected model request: $method")
            }
          }
        }
        runtime.selectChatAgent("alpha")
        withTimeout(2_000) { runtime.modelCatalog.first { it.isNotEmpty() } }
        withTimeout(2_000) { runtime.modelAuthProviders.first { it.isNotEmpty() } }

        phase.set(1)
        runtime.refreshModelCatalog()
        runtime.refreshProviderModels()
        val catalogJob = withTimeout(2_000) { catalogStarted.await() }
        val providerCatalogJob = withTimeout(2_000) { providerCatalogStarted.await() }
        phase.set(2)
        runtime.selectChatAgent("beta")
        runtime.selectChatAgent("alpha")
        assertTrue(runtime.modelCatalog.value.isEmpty())
        assertTrue(runtime.providerModelCatalog.value.isEmpty())
        assertTrue(runtime.modelAuthProviders.value.isEmpty())

        catalogResponse.complete("""{"models":[{"id":"retired-model","name":"Retired model","provider":"fixture"}],"refreshFailed":true}""")
        providerCatalogResponse.completeExceptionally(IllegalStateException("Retired model read failed"))
        withTimeout(2_000) {
          catalogJob.join()
          providerCatalogJob.join()
        }
        assertTrue(runtime.modelCatalog.value.isEmpty())
        assertTrue(runtime.providerModelCatalog.value.isEmpty())
        assertTrue(runtime.modelAuthProviders.value.isEmpty())
        assertEquals(null, runtime.providerModelCatalogErrorText.value)

        newResponse.complete(Unit)
        withTimeout(2_000) { repeat(4) { newReads.receive().join() } }
        assertEquals(
          "alpha-current",
          runtime.modelCatalog.value
            .single()
            .id,
        )
        assertEquals(
          "alpha-current",
          runtime.providerModelCatalog.value
            .single()
            .id,
        )
        assertEquals(
          "alpha-credential",
          runtime.modelAuthProviders.value
            .single()
            .id,
        )
        assertEquals(null, runtime.providerModelCatalogErrorText.value)
        assertFalse(runtime.providerModelCatalogRefreshing.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        newReads.close()
      }
    }

  @Test
  fun reselectingSameAgentKeepsRowsAndAcceptsItsPendingRefresh() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val jobs = Channel<Job>(Channel.UNLIMITED)
      val response = CompletableDeferred<String>()
      val hold = AtomicInteger(0)
      try {
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          when (method) {
            "models.list" -> {
              jobs.send(currentCoroutineContext().job)
              if (hold.get() == 1) response.await() else """{"models":[{"id":"retained","name":"Retained","provider":"fixture"}]}"""
            }

            "models.authStatus" -> {
              """{"providers":[]}"""
            }

            else -> {
              error("Unexpected model request: $method")
            }
          }
        }
        runtime.selectChatAgent("alpha")
        withTimeout(2_000) { repeat(2) { jobs.receive().join() } }
        hold.set(1)
        runtime.refreshProviderModels()
        val pending = withTimeout(2_000) { jobs.receive() }

        runtime.selectChatAgent("alpha")
        assertEquals(listOf("retained"), runtime.modelCatalog.value.map { it.id })
        assertEquals(listOf("retained"), runtime.providerModelCatalog.value.map { it.id })
        response.complete("""{"models":[{"id":"updated","name":"Updated","provider":"fixture"}]}""")
        withTimeout(2_000) { pending.join() }
        assertEquals(listOf("updated"), runtime.providerModelCatalog.value.map { it.id })
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        jobs.close()
      }
    }

  @Test
  fun selectingAgentRebindsCanonicalMainSession() {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.secure.test.${UUID.randomUUID()}",
        Context.MODE_PRIVATE,
      )
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs))

    try {
      runtime.selectChatAgent(" scout ")

      assertEquals("scout", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
      assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun reconnectKeepsSelectedAgentBeforeTheAgentListReturns() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val releaseList = CompletableDeferred<Unit>()
      try {
        val agentRefreshes = answerAgentList(runtime, "main", "scout", beforeAnswer = { releaseList.await() })
        runtime.selectChatAgent("scout")

        reconnectOperator(runtime, disconnectCallbacks = 2)
        val refresh = withTimeout(2_000) { agentRefreshes.receive() }
        // Talk can start as soon as hello publishes connection readiness, before metadata returns.
        assertEquals("scout", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
        assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)

        releaseList.complete(Unit)
        withTimeout(2_000) { refresh.join() }
        assertEquals("scout", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
      } finally {
        releaseList.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun lateAgentListCannotEraseANewerPickerChoice() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val releaseList = CompletableDeferred<Unit>()
      try {
        val agentRefreshes = answerAgentList(runtime, "main", "scout", beforeAnswer = { releaseList.await() })
        runtime.selectChatAgent("scout")
        reconnectOperator(runtime)
        val refresh = withTimeout(2_000) { agentRefreshes.receive() }

        runtime.selectChatAgent("ops")
        assertEquals("ops", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
        releaseList.complete(Unit)
        withTimeout(2_000) { refresh.join() }
        assertEquals("ops", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
        assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)

        val current = answerAgentList(runtime, "main", "scout", "ops")
        reconnectOperator(runtime)
        awaitAgentRefresh(current)
        assertEquals("ops", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
      } finally {
        releaseList.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun removedAgentFallsBackToGatewayDefaultAfterReconnect() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        answerAgentList(runtime, "main", "scout")
        runtime.selectChatAgent("scout")

        val withoutScout = answerAgentList(runtime, "main")
        reconnectOperator(runtime)
        awaitAgentRefresh(withoutScout)
        assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
        assertEquals("main", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))

        // The fallback forgets the removed choice instead of resurrecting it later.
        val withScout = answerAgentList(runtime, "main", "scout")
        reconnectOperator(runtime)
        runtime.refreshAgents()
        awaitAgentRefresh(withScout)
        assertEquals("main", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun coldStartUsesAnAllowedAgentBeforePatchingTheGatewayDefault() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val releaseRoster = CompletableDeferred<Unit>()
      val history = CompletableDeferred<String?>()
      val requests = Collections.synchronizedList(mutableListOf<Pair<String, String?>>())
      val observations = Collections.synchronizedList(mutableListOf<String>())
      val phase = AtomicReference("installing-fixture")
      val operatorSession = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")

      fun diagnosticState(): String =
        "phase=${phase.get()} thread=${Thread.currentThread().name} " +
          "operatorConnected=${ReflectionHelpers.getField<Boolean>(runtime, "operatorConnected")} " +
          "transportReady=${operatorSession.isReady()} " +
          "main=${runtime.mainSessionKey.value} chat=${runtime.chat.sessionKey.value}"

      try {
        // Finish constructor hydration before replacing its request adapters with this recorder.
        withTimeout(2_000) { runtime.chat.historyLoading.first { !it } }
        val refreshes = answerAgentList(runtime, "agent-b", beforeAnswer = { releaseRoster.await() })
        installChatGateway(runtime, requestGateway = { method, params ->
          observations += "${diagnosticState()} method=$method params=$params"
          requests += method to params
          when (method) {
            "sessions.describe" -> {
              """{"session":null}"""
            }

            "chat.history" -> {
              history.complete(params)
              """{"sessionId":"allowed-session","messages":[]}"""
            }

            else -> {
              "{}"
            }
          }
        })
        phase.set("reconnect-callbacks")
        reconnectOperator(runtime, mainSessionKey = "agent:agent-a:main")
        phase.set("awaiting-roster-request")
        val refresh = withTimeout(2_000) { refreshes.receive() }
        phase.set("roster-held")
        assertTrue("Chat must wait for the allowed roster", requests.isEmpty())

        phase.set("roster-released")
        releaseRoster.complete(Unit)
        withTimeout(2_000) { refresh.join() }
        phase.set("roster-settled")
        assertTrue(withTimeout(2_000) { history.await() }.orEmpty().contains("agent:agent-b:"))
        assertEquals("agent-b", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
        assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
        synchronized(requests) {
          assertFalse(requests.any { (_, params) -> params.orEmpty().contains("agent:agent-a:") })
        }
      } catch (error: Throwable) {
        println("COLD_START_DIAGNOSTIC ${diagnosticState()} requests=$requests observations=$observations")
        throw error
      } finally {
        releaseRoster.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun initialDiscoveryCompletesWithoutReplacingANewerConversationSelection() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val releaseRoster = CompletableDeferred<Unit>()
      val conversation = "agent:agent-b:notification"
      try {
        val refreshes = answerAgentList(runtime, "agent-b", beforeAnswer = { releaseRoster.await() })
        reconnectOperator(runtime)
        val refresh = withTimeout(2_000) { refreshes.receive() }
        runtime.switchChatSession(conversation, "agent-b")

        releaseRoster.complete(Unit)
        withTimeout(2_000) { refresh.join() }
        assertTrue(runtime.gatewayConnectionDisplay.value.isConnected)
        assertEquals(conversation, runtime.chat.sessionKey.value)
        assertEquals("agent-b", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
      } finally {
        releaseRoster.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun failedDiscoveryRetryInitializesChatEvenWhenTheMainKeyIsUnchanged() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val attempts = AtomicInteger()
      val history = CompletableDeferred<String?>()
      try {
        val refreshes =
          answerAgentList(runtime, "main", beforeAnswer = {
            if (attempts.incrementAndGet() == 1) error("Synthetic discovery failure")
          })
        installChatGateway(runtime, requestGateway = { method, params ->
          when (method) {
            "sessions.describe" -> {
              """{"session":null}"""
            }

            "chat.history" -> {
              history.complete(params)
              """{"sessionId":"recovered-session","messages":[]}"""
            }

            else -> {
              "{}"
            }
          }
        })
        val originalKey = runtime.mainSessionKey.value
        reconnectOperator(runtime)
        awaitAgentRefresh(refreshes)
        assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
        assertTrue(
          runtime.gatewayConnectionDisplay.value.statusText
            .contains("Retry"),
        )
        assertFalse(history.isCompleted)

        runtime.refreshAgents()
        awaitAgentRefresh(refreshes)
        assertEquals(originalKey, runtime.mainSessionKey.value)
        assertTrue(withTimeout(2_000) { history.await() }.orEmpty().contains(originalKey))
        assertTrue(runtime.gatewayConnectionDisplay.value.isConnected)
        assertEquals(2, attempts.get())
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun disconnectCancelsPendingAgentDiscoveryWithoutPublishingConnected() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val releaseRoster = CompletableDeferred<Unit>()
      try {
        val refreshes = answerAgentList(runtime, "agent-b", beforeAnswer = { releaseRoster.await() })
        reconnectOperator(runtime)
        val refresh = withTimeout(2_000) { refreshes.receive() }
        val session = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
        ReflectionHelpers.getField<(String) -> Unit>(session, "onDisconnected")("Gateway closed")
        releaseRoster.complete(Unit)
        withTimeout(2_000) { refresh.join() }

        assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
        assertFalse(ReflectionHelpers.getField(runtime, "operatorConnected"))
        assertTrue(runtime.gatewayAgents.value.isEmpty())
      } finally {
        releaseRoster.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun emptyAllowedRosterLeavesChatUnavailable() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val refreshes = answerAgentList(runtime)
        reconnectOperator(runtime, mainSessionKey = "agent:excluded:main")
        awaitAgentRefresh(refreshes)

        assertTrue(runtime.gatewayAgents.value.isEmpty())
        assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
        assertEquals("No agents available for this role", runtime.gatewayConnectionDisplay.value.statusText)
        assertFalse(runtime.chat.healthOk.value)
        assertFalse(
          runtime.chat.sessionKey.value
            .contains("excluded"),
        )
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun switchingGatewayRetiresThePreviousAgentChoice() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        answerAgentList(runtime, "main", "scout")
        runtime.selectChatAgent("scout")
        runtime.prepareForGatewaySetup()
        ReflectionHelpers.setField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.1", 18790))

        reconnectOperator(runtime)
        assertEquals("main", resolveAgentIdFromMainSessionKey(runtime.mainSessionKey.value))
        assertEquals(runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun currentChatHydrationPreservesSelectionPublishedWhileItWaits() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val loaded = CompletableDeferred<Unit>()
      val loader =
        Thread {
          try {
            runtime.loadCurrentChat()
            loaded.complete(Unit)
          } catch (err: Throwable) {
            loaded.completeExceptionally(err)
          }
        }
      try {
        val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
        val publicationLock = ReflectionHelpers.getField<Any>(chat, "gatewayScopeApplyLock")
        synchronized(publicationLock) {
          loader.start()
          val deadline = System.nanoTime() + 2_000_000_000L
          while (loader.state != Thread.State.BLOCKED && !loaded.isCompleted && System.nanoTime() < deadline) {
            Thread.yield()
          }
          assertEquals("Hydration must wait for the selection owner", Thread.State.BLOCKED, loader.state)
          // New publishes through the controller, independently of the runtime navigation lock.
          chat.switchSession("selected-after-mount", "scout")
        }
        withTimeout(2_000) { loaded.await() }

        assertEquals("selected-after-mount", runtime.chat.sessionKey.value)
        assertEquals("scout", runtime.chat.sessionOwnerAgentId.value)
      } finally {
        loader.join(2_000)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun cancelledCatalogContinuationClearsBusyStateAndAllowsRetry() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val requestStarted = CompletableDeferred<Unit>()
      val releaseResponse = CompletableDeferred<Unit>()
      val entry =
        SessionCatalogEntry(
          catalogId = "codex",
          hostId = "desktop",
          threadId = "cancelled-thread",
          agentId = "main",
          status = "idle",
          archived = false,
          canContinue = true,
        )
      try {
        val originalSessionKey = runtime.chat.sessionKey.value
        var requestCount = 0
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          check(method == "sessions.catalog.continue")
          requestCount += 1
          requestStarted.complete(Unit)
          releaseResponse.await()
          """{"sessionKey":"agent:main:catalog"}"""
        }
        val continuation = async { runtime.continueSessionCatalogEntry(entry) }
        withTimeout(2_000) { requestStarted.await() }
        assertEquals(entry.locatorId, runtime.sessionCatalogState.value.continuingEntryId)
        assertFalse(runtime.continueSessionCatalogEntry(entry))
        assertEquals(1, requestCount)

        // The ViewModel caller can be cleared without disconnecting the process runtime.
        withTimeout(2_000) { continuation.cancelAndJoin() }
        assertTrue(continuation.isCancelled)
        assertEquals(null, runtime.sessionCatalogState.value.continuingEntryId)
        assertEquals(null, runtime.sessionCatalogState.value.errorText)
        assertEquals(originalSessionKey, runtime.chat.sessionKey.value)

        releaseResponse.complete(Unit)
        assertTrue(withTimeout(2_000) { runtime.continueSessionCatalogEntry(entry) })
        assertEquals(2, requestCount)
        assertEquals("agent:main:catalog", runtime.chat.sessionKey.value)
        assertEquals(null, runtime.sessionCatalogState.value.continuingEntryId)
      } finally {
        releaseResponse.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun failedCatalogContinuationClearsBusyStateWithoutSelectingSession() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val originalSessionKey = runtime.chat.sessionKey.value
        val entry =
          SessionCatalogEntry(
            catalogId = "codex",
            hostId = "desktop",
            threadId = "failed-thread",
            agentId = "main",
            status = "idle",
            archived = false,
            canContinue = true,
          )
        var requestedMethod: String? = null
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          requestedMethod = method
          "{}"
        }

        assertFalse(withTimeout(2_000) { runtime.continueSessionCatalogEntry(entry) })
        assertEquals("sessions.catalog.continue", requestedMethod)
        assertEquals(null, runtime.sessionCatalogState.value.continuingEntryId)
        assertEquals("Could not open this session.", runtime.sessionCatalogState.value.errorText)
        assertEquals(originalSessionKey, runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun manualSessionSelectionWinsOverLateCatalogContinuation() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val requestStarted = CompletableDeferred<Unit>()
        val releaseResponse = CompletableDeferred<Unit>()
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          check(method == "sessions.catalog.continue")
          requestStarted.complete(Unit)
          releaseResponse.await()
          """{"sessionKey":"agent:main:catalog"}"""
        }
        val entry =
          SessionCatalogEntry(
            catalogId = "codex",
            hostId = "desktop",
            threadId = "thread-1",
            agentId = "main",
            status = "idle",
            archived = false,
            canContinue = true,
          )

        val continuation = async { runtime.continueSessionCatalogEntry(entry) }
        withTimeout(2_000) { requestStarted.await() }
        runtime.switchChatSession("agent:main:user")
        assertEquals(null, runtime.sessionCatalogState.value.continuingEntryId)
        releaseResponse.complete(Unit)

        assertFalse(withTimeout(2_000) { continuation.await() })
        assertEquals("agent:main:user", runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun agentSessionSelectionRestoresRememberedThenFallsBackToNewestNonMain() {
    val candidates =
      listOf(
        ChatSessionEntry(
          key = "agent:scout:main",
          updatedAtMs = 500,
          ownerAgentId = "scout",
          isMain = true,
        ),
        ChatSessionEntry(
          key = "agent:scout:remembered",
          updatedAtMs = 10,
          ownerAgentId = "scout",
        ),
        ChatSessionEntry(
          key = "agent:scout:newest",
          updatedAtMs = 20,
          ownerAgentId = "scout",
        ),
        ChatSessionEntry(
          key = "agent:scout:archived",
          updatedAtMs = 30,
          ownerAgentId = "scout",
          archived = true,
        ),
        ChatSessionEntry(
          key = "agent:other:wrong-owner",
          updatedAtMs = 40,
          ownerAgentId = "other",
        ),
      )

    assertEquals(
      "agent:scout:remembered",
      selectChatAgentSessionKey(candidates, "scout", "agent:scout:remembered", "agent:scout:main"),
    )
    assertEquals(
      "agent:scout:newest",
      selectChatAgentSessionKey(candidates, "scout", "agent:scout:missing", "agent:scout:main"),
    )
    assertEquals(
      "agent:scout:main",
      selectChatAgentSessionKey(candidates.take(1), "scout", null, "agent:scout:main"),
    )
  }

  @Test
  fun explicitSessionSelectionWinsOverLateAgentSessionLookup() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val requestStarted = CompletableDeferred<Job>()
        val releaseResponse = CompletableDeferred<Unit>()
        stubAgentSessionLookup(runtime) {
          requestStarted.complete(currentCoroutineContext().job)
          releaseResponse.await()
          """{"sessions":[{"key":"agent:scout:late","updatedAt":20}]}"""
        }

        runtime.selectChatAgent("scout")
        val lookupJob = withTimeout(2_000) { requestStarted.await() }
        runtime.switchChatSession("agent:scout:chosen")
        releaseResponse.complete(Unit)
        withTimeout(2_000) { lookupJob.join() }

        assertEquals("agent:scout:chosen", runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun currentSessionSelectionWinsAfterAgentLookupValidation() = assertCurrentSessionSelectionWinsAtPublication(catalogContinuation = false)

  @Test
  fun currentSessionSelectionWinsAfterCatalogContinuationValidation() = assertCurrentSessionSelectionWinsAtPublication(catalogContinuation = true)

  @Test
  fun newSessionWinsWhenAgentLookupReturnsBeforeCreation() = assertNewSessionWinsOverAgentLookup(catalogId = null, lookupBeforeCreation = true)

  @Test
  fun newSessionWinsWhenAgentLookupReturnsAfterCreation() = assertNewSessionWinsOverAgentLookup(catalogId = null, lookupBeforeCreation = false)

  @Test
  fun newCatalogSessionWinsWhenAgentLookupReturnsBeforeCreation() = assertNewSessionWinsOverAgentLookup(catalogId = "codex", lookupBeforeCreation = true)

  @Test
  fun newCatalogSessionWinsWhenAgentLookupReturnsAfterCreation() = assertNewSessionWinsOverAgentLookup(catalogId = "codex", lookupBeforeCreation = false)

  @Test
  fun agentSelectionRestoresNewChatAfterSwitchingAway() = assertAgentSelectionRestoresCreatedSession(catalogId = null)

  @Test
  fun agentSelectionRestoresNewCatalogChatAfterSwitchingAway() = assertAgentSelectionRestoresCreatedSession(catalogId = "codex")

  @Test
  fun agentSelectionRestoresNewChatWhileItsInitialHistoryIsPending() = assertAgentSelectionRestoresCreatedSession(catalogId = null, holdCreatedHistory = true)

  @Test
  fun pendingCatalogContinuationRetiresLateAgentSessionLookup() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val lookupStarted = CompletableDeferred<Job>()
      val releaseLookup = CompletableDeferred<Unit>()
      val continueStarted = CompletableDeferred<Unit>()
      val releaseContinue = CompletableDeferred<Unit>()
      try {
        stubAgentSessionLookup(runtime) {
          lookupStarted.complete(currentCoroutineContext().job)
          releaseLookup.await()
          """{"sessions":[{"key":"agent:scout:old","updatedAt":20}]}"""
        }
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          check(method == "sessions.catalog.continue")
          continueStarted.complete(Unit)
          releaseContinue.await()
          """{"sessionKey":"agent:scout:catalog"}"""
        }
        runtime.selectChatAgent("scout")
        val lookupJob = withTimeout(2_000) { lookupStarted.await() }
        val mainSessionKey = runtime.chat.sessionKey.value
        val entry =
          SessionCatalogEntry(
            catalogId = "codex",
            hostId = "desktop",
            threadId = "remote-thread",
            agentId = "scout",
            status = "idle",
            archived = false,
            canContinue = true,
          )

        val continuation = async { runtime.continueSessionCatalogEntry(entry) }
        withTimeout(2_000) { continueStarted.await() }
        releaseLookup.complete(Unit)
        withTimeout(2_000) { lookupJob.join() }
        assertEquals(mainSessionKey, runtime.chat.sessionKey.value)

        releaseContinue.complete(Unit)
        assertTrue(withTimeout(2_000) { continuation.await() })
        assertEquals("agent:scout:catalog", runtime.chat.sessionKey.value)
      } finally {
        releaseLookup.complete(Unit)
        releaseContinue.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun newerAgentSelectionWinsOverLatePreviousAgentLookup() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val scoutStarted = CompletableDeferred<Job>()
        val releaseScout = CompletableDeferred<Unit>()
        stubAgentSessionLookup(runtime) { agentId ->
          if (agentId == "scout") {
            scoutStarted.complete(currentCoroutineContext().job)
            releaseScout.await()
            """{"sessions":[{"key":"agent:scout:late","updatedAt":20}]}"""
          } else {
            """{"sessions":[]}"""
          }
        }

        runtime.selectChatAgent("scout")
        val lookupJob = withTimeout(2_000) { scoutStarted.await() }
        runtime.selectChatAgent("writer")
        val writerMain = runtime.mainSessionKey.value
        releaseScout.complete(Unit)
        withTimeout(2_000) { lookupJob.join() }

        assertEquals("writer", resolveAgentIdFromMainSessionKey(writerMain))
        assertEquals(writerMain, runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  @Test
  fun agentSelectionRestoresLastExplicitSessionForThatAgent() = assertOffPageRememberedSessionSelection(RememberedSessionState.Active)

  @Test
  fun agentSelectionRetriesOffPageSessionAfterHistoryLacksIdentity() = assertOffPageRememberedSessionSelection(RememberedSessionState.MissingIdentity)

  @Test
  fun agentSelectionForgetsOffPageArchivedSession() = assertOffPageRememberedSessionSelection(RememberedSessionState.Archived)

  @Test
  fun agentSelectionRetriesOffPageSessionAfterHistoryUnavailable() = assertOffPageRememberedSessionSelection(RememberedSessionState.Unavailable)

  @Test
  fun inactiveOwnerArchiveRetiresRememberedSelectionBeforeReturn() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedEvent)

  @Test
  fun successfulArchiveAckRetiresRememberedSelectionWithoutAnArchiveEvent() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck)

  @Test
  fun archiveAckRetiresInactiveOwnerSelectionWithoutNavigating() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck, ArchiveAckOrder.AfterAgentSwitch)

  @Test
  fun archiveAckPreservesLaterExplicitSameKeySelection() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck, ArchiveAckOrder.AfterSameKeyReselection)

  @Test
  fun archiveAckPreservesHistoryObservedSuccessorAfterAgentSwitch() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck, ArchiveAckOrder.AfterNewSessionIdentity)

  @Test
  fun archiveAckCannotAcquireOwnershipOfALaterMatchingSessionIdentity() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck, ArchiveAckOrder.AfterDifferentArchivedIdentity)

  @Test
  fun retiredPhysicalLeaseCannotForgetRememberedSelection() = assertOffPageRememberedSessionSelection(RememberedSessionState.ArchivedAck, ArchiveAckOrder.AfterLeaseRetirement)

  @Test
  fun sessionDeletionInvalidatesLateAgentSessionLookup() =
    runBlocking {
      val runtime = createConnectedRuntime()
      try {
        val requestStarted = CompletableDeferred<Job>()
        val releaseResponse = CompletableDeferred<Unit>()
        stubAgentSessionLookup(runtime) {
          requestStarted.complete(currentCoroutineContext().job)
          releaseResponse.await()
          """{"sessions":[{"key":"agent:scout:deleted","updatedAt":20}]}"""
        }

        runtime.selectChatAgent("scout")
        val lookupJob = withTimeout(2_000) { requestStarted.await() }
        val scoutMain = runtime.mainSessionKey.value
        ReflectionHelpers.callInstanceMethod<Unit>(
          runtime,
          "publishChatSessionDeletion",
          ReflectionHelpers.ClassParameter.from(
            ChatSessionDeletion::class.java,
            ChatSessionDeletion(
              gatewayId = GatewayEndpoint.manual("127.0.0.1", 18789).stableId,
              agentId = "scout",
              sessionKey = "agent:scout:deleted",
              mainSessionKey = scoutMain,
            ),
          ),
        )
        releaseResponse.complete(Unit)
        withTimeout(2_000) { lookupJob.join() }

        assertEquals(scoutMain, runtime.chat.sessionKey.value)
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  private enum class RememberedSessionState {
    Active,
    MissingIdentity,
    Archived,
    ArchivedEvent,
    ArchivedAck,
    Unavailable,
  }

  private enum class ArchiveAckOrder {
    Active,
    AfterAgentSwitch,
    AfterSameKeyReselection,
    AfterNewSessionIdentity,
    AfterDifferentArchivedIdentity,
    AfterLeaseRetirement,
  }

  private fun assertOffPageRememberedSessionSelection(
    describedState: RememberedSessionState,
    archiveAckOrder: ArchiveAckOrder = ArchiveAckOrder.Active,
  ) = runBlocking {
    val runtime = createConnectedRuntime()
    val chosenKey = "agent:scout:chosen"
    val chosenSession = ChatSessionEntry(key = chosenKey, updatedAtMs = 10, ownerAgentId = "scout")
    val sessions = AtomicReference(listOf(chosenSession))
    val description = AtomicReference(RememberedSessionState.Active)
    val chosenSessionId = AtomicReference("session-$chosenKey")
    val leaseGeneration = AtomicInteger()
    val archiveRequested = CompletableDeferred<Unit>()
    val releaseArchive = CompletableDeferred<Unit>()
    val lookupStarted = AtomicReference<CompletableDeferred<Job>?>(null)
    val mainAdoptionStarted = AtomicReference<CompletableDeferred<Job>?>(null)
    val releaseInitialAdoption = CompletableDeferred<Unit>()
    val preservesChoice = archiveAckOrder !in setOf(ArchiveAckOrder.Active, ArchiveAckOrder.AfterAgentSwitch)
    val archiveSessionId = if (archiveAckOrder == ArchiveAckOrder.AfterDifferentArchivedIdentity) "replacement-$chosenKey" else "session-$chosenKey"
    var exactLookups = 0

    fun sessionId(key: String): String = if (key == chosenKey) chosenSessionId.get() else "session-$key"
    try {
      drainWithMainLooper {
        ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases").clientStateDatabase()
      }
      val requestGateway: suspend (String, String?) -> String = { method, params ->
        val request = Json.parseToJsonElement(params ?: "{}").jsonObject
        when (method) {
          "sessions.list" -> {
            val limit = request["limit"]?.jsonPrimitive?.content?.toInt() ?: 50
            val rows =
              if (request["agentId"]?.jsonPrimitive?.content == "scout") {
                sessions
                  .get()
                  .filter { row ->
                    row.key != chosenKey || description.get() !in setOf(RememberedSessionState.Archived, RememberedSessionState.ArchivedEvent, RememberedSessionState.ArchivedAck)
                  }.sortedByDescending { it.updatedAtMs }
              } else {
                emptyList()
              }
            val page = rows.take(limit)
            page.joinToString(
              prefix = """{"sessions":[""",
              postfix = """],"totalCount":${rows.size},"hasMore":${page.size < rows.size}}""",
            ) { row ->
              """{"key":"${row.key}","sessionId":"${sessionId(row.key)}","agentId":"scout","updatedAt":${row.updatedAtMs},"archived":false}"""
            }
          }

          "sessions.patch" -> {
            check(describedState == RememberedSessionState.ArchivedAck)
            check(request.keys == setOf("key", "agentId", "expectedSessionId", "archived"))
            assertEquals(JsonPrimitive(chosenKey), request["key"])
            assertEquals(JsonPrimitive("scout"), request["agentId"])
            assertEquals(JsonPrimitive(archiveSessionId), request["expectedSessionId"])
            assertEquals(JsonPrimitive(true), request["archived"])
            assertEquals("session-$chosenKey", runtime.chat.sessionId.value)
            description.set(RememberedSessionState.ArchivedAck)
            archiveRequested.complete(Unit)
            releaseArchive.await()
            // Return the saved ACK without an event, even if a new selection or
            // physical lease took over while the response was pending.
            """{"ok":true,"key":"$chosenKey","entry":{"sessionId":"$archiveSessionId","updatedAt":200,"archivedAt":200}}"""
          }

          "sessions.describe" -> {
            mainAdoptionStarted.get()?.complete(currentCoroutineContext().job)
            if (archiveAckOrder == ArchiveAckOrder.AfterDifferentArchivedIdentity) {
              releaseInitialAdoption.await()
            }
            check(request.keys.all { it in setOf("key", "includeDerivedTitles", "includeLastMessage") })
            val key = request.getValue("key").jsonPrimitive.content
            val agentId = requireNotNull(resolveAgentIdFromMainSessionKey(key))
            """{"session":{"key":"$key","sessionId":"session-$key","agentId":"$agentId","label":"App","archived":false}}"""
          }

          "chat.history" -> {
            val key = request.getValue("sessionKey").jsonPrimitive.content
            if (key == chosenKey && request["limit"] == JsonPrimitive(1)) {
              assertEquals(JsonPrimitive("scout"), request["agentId"])
              exactLookups += 1
              lookupStarted.get()?.complete(currentCoroutineContext().job)
              when (description.get()) {
                RememberedSessionState.MissingIdentity, RememberedSessionState.ArchivedEvent, RememberedSessionState.ArchivedAck -> {
                  // A missing Gateway row still projects default sessionInfo fields.
                  """{"messages":[],"sessionInfo":{"key":"$key","agentId":"scout","archived":false}}"""
                }

                RememberedSessionState.Unavailable -> {
                  error("Session lookup temporarily unavailable")
                }

                else -> {
                  val archived = description.get() == RememberedSessionState.Archived
                  """{"sessionId":"${sessionId(key)}","messages":[],"sessionInfo":{"key":"$key","sessionId":"${sessionId(key)}","agentId":"scout","updatedAt":10,"archived":$archived}}"""
                }
              }
            } else {
              // Identity comes from live history, not a sessionInfo/list-row shortcut.
              """{"sessionId":"${sessionId(key)}","messages":[]}"""
            }
          }

          "health" -> {
            """{"ok":true}"""
          }

          "chat.metadata" -> {
            "{}"
          }

          "question.list" -> {
            """{"questions":[]}"""
          }

          "progressCard.get" -> {
            """{"card":null}"""
          }

          else -> {
            error("Unexpected gateway request: $method")
          }
        }
      }
      installChatGateway(
        runtime,
        requestGateway,
        requestLeaseGeneration = leaseGeneration::get,
        onBoundSessionList = { lookupStarted.get()?.complete(currentCoroutineContext().job) },
      )

      suspend fun selectAgentAndWait(
        agentId: String,
        verifyDelayedAdoption: Boolean = false,
      ) {
        val started = CompletableDeferred<Job>()
        val mainAdoption = CompletableDeferred<Job>()
        lookupStarted.set(started)
        mainAdoptionStarted.set(mainAdoption)
        runtime.selectChatAgent(agentId)
        withTimeout(2_000) {
          suspend fun awaitSelection() {
            started.await().join()
            // Main adoption can refresh the selected chat after the selector has finished.
            mainAdoption.await().join()
            runtime.chat.sessionId.first { it != null }
            runtime.chat.historyLoading.first { !it }
          }

          if (verifyDelayedAdoption) {
            val adoption = mainAdoption.await()
            started.await().join()
            runtime.chat.sessionId.first { it == "session-$chosenKey" }
            runtime.chat.historyLoading.first { !it }
            assertFalse(adoption.isCompleted)
            // The old waits are already satisfied; run inline to prove adoption still blocks completion.
            val selection = async(start = CoroutineStart.UNDISPATCHED) { awaitSelection() }
            assertFalse("Selection must wait for the held main adoption", selection.isCompleted)
            releaseInitialAdoption.complete(Unit)
            selection.await()
          } else {
            awaitSelection()
          }
        }
        lookupStarted.compareAndSet(started, null)
        mainAdoptionStarted.compareAndSet(mainAdoption, null)
      }

      selectAgentAndWait("scout", verifyDelayedAdoption = archiveAckOrder == ArchiveAckOrder.AfterDifferentArchivedIdentity)
      assertEquals(chosenKey, runtime.chat.sessionKey.value)

      runtime.switchChatSession(chosenKey, "scout")
      // More than one full page is newer; absence remains non-authoritative in every outcome.
      val newerSessions =
        (1..201).map { index ->
          ChatSessionEntry(key = "agent:scout:recent-$index", updatedAtMs = 100L + index, ownerAgentId = "scout")
        }
      val newestKey = newerSessions.last().key
      sessions.set(newerSessions + chosenSession)
      if (describedState == RememberedSessionState.ArchivedAck) {
        val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
        if (archiveAckOrder == ArchiveAckOrder.AfterDifferentArchivedIdentity) chosenSessionId.set(archiveSessionId)
        val archive =
          async {
            chat.patchSession(
              ChatSessionPatch(
                key = chosenKey,
                ownerAgentId = "scout",
                expectedSessionId = archiveSessionId,
                archived = true,
              ),
            )
          }
        withTimeout(2_000) { archiveRequested.await() }
        if (preservesChoice) {
          // The old archive has committed; an intervening restore/recreation is
          // visible without requiring its best-effort notification to arrive.
          description.set(RememberedSessionState.Active)
          when (archiveAckOrder) {
            ArchiveAckOrder.AfterSameKeyReselection -> {
              runtime.switchChatSession(chosenKey, "scout")
            }

            ArchiveAckOrder.AfterNewSessionIdentity, ArchiveAckOrder.AfterDifferentArchivedIdentity -> {
              val selectionGeneration = chat.selectionGeneration.value
              chosenSessionId.set("replacement-$chosenKey")
              chat.refresh()
              withTimeout(2_000) {
                runtime.chat.sessionId.first { it == chosenSessionId.get() }
                runtime.chat.historyLoading.first { !it }
              }
              assertEquals(selectionGeneration, chat.selectionGeneration.value)
            }

            ArchiveAckOrder.AfterLeaseRetirement -> {
              leaseGeneration.incrementAndGet()
            }

            else -> {
              error("Expected a newer selection or a retired lease")
            }
          }
        }
        if (archiveAckOrder != ArchiveAckOrder.Active) selectAgentAndWait("writer")
        val selectedBeforeAck = runtime.chat.sessionKey.value
        releaseArchive.complete(Unit)
        assertTrue(withTimeout(2_000) { archive.await() })
        if (archiveAckOrder == ArchiveAckOrder.Active) {
          assertEquals("The acknowledged active archive must navigate away", runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
        } else {
          assertEquals("Retiring an old owner's memory must not navigate", selectedBeforeAck, runtime.chat.sessionKey.value)
        }
      } else {
        description.set(describedState)
      }
      if (resolveAgentIdFromMainSessionKey(runtime.chat.sessionKey.value) != "writer") selectAgentAndWait("writer")
      assertEquals("writer", resolveAgentIdFromMainSessionKey(runtime.chat.sessionKey.value))
      if (describedState == RememberedSessionState.ArchivedEvent) {
        val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
        chat.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"$chosenKey","agentId":"scout","reason":"archive","sessionId":"session-$chosenKey","archived":true,"archivedAt":200,"permissionMode":null,"permissionModePending":false}""",
        )
      }
      selectAgentAndWait("scout")

      when (describedState) {
        RememberedSessionState.Active -> {
          assertEquals("Explicitly selecting the already-visible chat must be remembered", chosenKey, runtime.chat.sessionKey.value)
        }

        RememberedSessionState.Archived, RememberedSessionState.ArchivedEvent -> {
          assertEquals("An archived session must not be restored", newestKey, runtime.chat.sessionKey.value)
        }

        RememberedSessionState.ArchivedAck -> {
          val expectedKey = if (preservesChoice) chosenKey else newestKey
          assertEquals("The archive ACK may retire only its own remembered occurrence", expectedKey, runtime.chat.sessionKey.value)
          if (preservesChoice) assertEquals(chosenSessionId.get(), runtime.chat.sessionId.value)
        }

        RememberedSessionState.MissingIdentity, RememberedSessionState.Unavailable -> {
          assertEquals("An unresolved selection must stay on the agent main chat", runtime.mainSessionKey.value, runtime.chat.sessionKey.value)
          assertEquals(
            "An unresolved selection must show an action hint",
            "Could not restore the last chat. Select a chat from the sidebar.",
            runtime.chat.errorText.value,
          )
        }
      }
      if (describedState == RememberedSessionState.ArchivedEvent || (describedState == RememberedSessionState.ArchivedAck && !preservesChoice)) {
        assertEquals("An acknowledged retirement must not depend on another exact lookup", 0, exactLookups)
      }
      if (describedState != RememberedSessionState.Active) {
        description.set(RememberedSessionState.Active)
        selectAgentAndWait("writer")
        selectAgentAndWait("scout")
        if (describedState in setOf(RememberedSessionState.Archived, RememberedSessionState.ArchivedEvent, RememberedSessionState.ArchivedAck) && !preservesChoice) {
          assertEquals("A retired preference must not return when its old session reappears", newestKey, runtime.chat.sessionKey.value)
        } else {
          assertEquals("A later agent return must retry the remembered session", chosenKey, runtime.chat.sessionKey.value)
        }
      }
    } finally {
      releaseInitialAdoption.complete(Unit)
      releaseArchive.complete(Unit)
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  private fun assertCurrentSessionSelectionWinsAtPublication(catalogContinuation: Boolean) =
    runBlocking {
      val runtime = createConnectedRuntime()
      val requestStarted = CompletableDeferred<Job>()
      val releaseResponse = CompletableDeferred<Unit>()
      val destinationThread = AtomicReference<Thread?>()
      val selectionFinished = CompletableDeferred<Unit>()
      var selectionThread: Thread? = null
      try {
        if (catalogContinuation) {
          runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
            check(method == "sessions.catalog.continue")
            requestStarted.complete(currentCoroutineContext().job)
            releaseResponse.await()
            destinationThread.set(Thread.currentThread())
            """{"sessionKey":"agent:main:old-destination"}"""
          }
          async(Dispatchers.Default) {
            runtime.continueSessionCatalogEntry(
              SessionCatalogEntry(
                catalogId = "codex",
                hostId = "desktop",
                threadId = "remote-thread",
                agentId = "main",
                status = "idle",
                archived = false,
                canContinue = true,
              ),
            )
          }
        } else {
          stubAgentSessionLookup(runtime) {
            requestStarted.complete(currentCoroutineContext().job)
            releaseResponse.await()
            destinationThread.set(Thread.currentThread())
            """{"sessions":[{"key":"agent:main:old-destination","updatedAt":20}]}"""
          }
          runtime.selectChatAgent("main")
        }
        val destinationJob = withTimeout(2_000) { requestStarted.await() }
        val selectedKey = runtime.chat.sessionKey.value
        val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
        val publicationLock = ReflectionHelpers.getField<Any>(chat, "gatewayScopeApplyLock")
        val newerSelection =
          Thread {
            try {
              runtime.switchChatSession(selectedKey, "main")
              selectionFinished.complete(Unit)
            } catch (err: Throwable) {
              selectionFinished.completeExceptionally(err)
            }
          }
        selectionThread = newerSelection
        synchronized(publicationLock) {
          releaseResponse.complete(Unit)
          val destinationDeadline = System.nanoTime() + 2_000_000_000L
          while (destinationThread.get()?.state != Thread.State.BLOCKED && System.nanoTime() < destinationDeadline) {
            Thread.yield()
          }
          assertEquals(
            "The older destination must wait at the chat publication lock",
            Thread.State.BLOCKED,
            destinationThread.get()?.state,
          )
          // Selecting the current session still retires older intent, even without a new history load.
          newerSelection.start()
          val selectionDeadline = System.nanoTime() + 2_000_000_000L
          while (!selectionFinished.isCompleted && newerSelection.state != Thread.State.BLOCKED && System.nanoTime() < selectionDeadline) {
            Thread.yield()
          }
          // A serialized owner may defer the newer selection until the older commit completes.
          assertTrue(
            "The newer selection must finish or wait for the in-flight destination commit",
            selectionFinished.isCompleted || newerSelection.state == Thread.State.BLOCKED,
          )
        }
        withTimeout(2_000) { destinationJob.join() }
        withTimeout(2_000) { selectionFinished.await() }

        assertEquals("The newer explicit session selection must win", selectedKey, runtime.chat.sessionKey.value)
      } finally {
        releaseResponse.complete(Unit)
        selectionThread?.join(2_000)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  private fun assertNewSessionWinsOverAgentLookup(
    catalogId: String?,
    lookupBeforeCreation: Boolean,
  ): Unit =
    runBlocking {
      val runtime = createConnectedRuntime()
      val lookupStarted = CompletableDeferred<Job>()
      val releaseLookup = CompletableDeferred<Unit>()
      val createStarted = CompletableDeferred<Job>()
      val releaseCreate = CompletableDeferred<Unit>()
      val createdKey = "agent:scout:created"
      try {
        val requestGateway: suspend (String, String?) -> String = { method, _ ->
          when (method) {
            "sessions.describe" -> {
              """{"session":{"label":"App"}}"""
            }

            "sessions.create" -> {
              createStarted.complete(currentCoroutineContext().job)
              releaseCreate.await()
              """{"ok":true,"key":"$createdKey"}"""
            }

            "chat.history" -> {
              """{"sessionId":"test-session","messages":[]}"""
            }

            "sessions.list" -> {
              """{"sessions":[]}"""
            }

            "health" -> {
              """{"ok":true}"""
            }

            "chat.metadata" -> {
              "{}"
            }

            "question.list" -> {
              """{"questions":[]}"""
            }

            else -> {
              error("Unexpected gateway request: $method")
            }
          }
        }
        installChatGateway(runtime, requestGateway)
        stubAgentSessionLookup(runtime) {
          lookupStarted.complete(currentCoroutineContext().job)
          releaseLookup.await()
          """{"sessions":[{"key":"agent:scout:old","updatedAt":20}]}"""
        }

        runtime.selectChatAgent("scout")
        val lookupJob = withTimeout(5_000) { lookupStarted.await() }
        withTimeout(5_000) {
          runtime.chat.sessionId.first { it != null }
          runtime.chat.historyLoading.first { !it }
        }
        val catalogCreation =
          if (catalogId == null) {
            runtime.startNewChat()
            null
          } else {
            async { runtime.createSessionCatalogEntry(catalogId) }
          }
        val createJob = withTimeout(5_000) { createStarted.await() }

        if (lookupBeforeCreation) {
          releaseLookup.complete(Unit)
          withTimeout(5_000) { lookupJob.join() }
          releaseCreate.complete(Unit)
          withTimeout(5_000) { createJob.join() }
        } else {
          releaseCreate.complete(Unit)
          withTimeout(5_000) { createJob.join() }
          assertEquals(createdKey, runtime.chat.sessionKey.value)
          releaseLookup.complete(Unit)
          withTimeout(5_000) { lookupJob.join() }
        }

        assertEquals(createdKey, runtime.chat.sessionKey.value)
        catalogCreation?.let { assertTrue(it.await()) }
      } finally {
        releaseLookup.complete(Unit)
        releaseCreate.complete(Unit)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  private fun assertAgentSelectionRestoresCreatedSession(
    catalogId: String?,
    holdCreatedHistory: Boolean = false,
  ) = runBlocking {
    val runtime = createConnectedRuntime()
    val lookupJobs = Channel<Job>(capacity = 3)
    val createStarted = CompletableDeferred<Job>()
    val createdHistoryStarted = CompletableDeferred<Unit>()
    val releaseCreatedHistory = CompletableDeferred<Unit>()
    val previousKey = "agent:scout:previous"
    val createdKey = "agent:scout:created"
    val sessions =
      AtomicReference(
        listOf(ChatSessionEntry(key = previousKey, updatedAtMs = 10, ownerAgentId = "scout")),
      )
    try {
      val requestGateway: suspend (String, String?) -> String = { method, params ->
        val request = Json.parseToJsonElement(params ?: "{}").jsonObject
        when (method) {
          "sessions.describe" -> {
            """{"session":{"label":"App"}}"""
          }

          "sessions.create" -> {
            createStarted.complete(currentCoroutineContext().job)
            sessions.set(
              sessions.get() + ChatSessionEntry(key = createdKey, updatedAtMs = 20, ownerAgentId = "scout"),
            )
            """{"ok":true,"key":"$createdKey","sessionId":"session-$createdKey","runStarted":false}"""
          }

          "chat.history" -> {
            val key = request.getValue("sessionKey").jsonPrimitive.content
            if (holdCreatedHistory && key == createdKey) {
              createdHistoryStarted.complete(Unit)
              releaseCreatedHistory.await()
            }
            """{"sessionId":"session-$key","messages":[]}"""
          }

          "sessions.list" -> {
            val rows = if (request["agentId"]?.jsonPrimitive?.content == "scout") sessions.get() else emptyList()
            rows.joinToString(prefix = """{"sessions":[""", postfix = "]}") { row ->
              """{"key":"${row.key}","sessionId":"session-${row.key}","agentId":"scout","updatedAt":${row.updatedAtMs},"archived":false}"""
            }
          }

          "health" -> {
            """{"ok":true}"""
          }

          "chat.metadata" -> {
            "{}"
          }

          "question.list" -> {
            """{"questions":[]}"""
          }

          else -> {
            error("Unexpected gateway request: $method")
          }
        }
      }
      installChatGateway(runtime, requestGateway, onBoundSessionList = { lookupJobs.send(currentCoroutineContext().job) })

      runtime.selectChatAgent("scout")
      withTimeout(5_000) { lookupJobs.receive().join() }
      runtime.switchChatSession(previousKey, "scout")
      withTimeout(5_000) {
        runtime.chat.sessionId.first { it != null }
        runtime.chat.historyLoading.first { !it }
      }
      assertEquals(previousKey, runtime.chat.sessionKey.value)

      val catalogCreation =
        if (catalogId == null) {
          runtime.startNewChat()
          null
        } else {
          async { runtime.createSessionCatalogEntry(catalogId) }
        }
      val createJob = withTimeout(5_000) { createStarted.await() }
      if (holdCreatedHistory) {
        withTimeout(5_000) { createdHistoryStarted.await() }
        assertFalse("Creation must still be waiting for its initial history", createJob.isCompleted)
      } else {
        withTimeout(5_000) { createJob.join() }
        catalogCreation?.let { assertTrue(it.await()) }
      }
      assertEquals(createdKey, runtime.chat.sessionKey.value)

      runtime.selectChatAgent("writer")
      withTimeout(5_000) { lookupJobs.receive().join() }
      assertEquals("writer", resolveAgentIdFromMainSessionKey(runtime.chat.sessionKey.value))
      runtime.selectChatAgent("scout")
      withTimeout(5_000) { lookupJobs.receive().join() }

      assertEquals("Agent return must restore the newly selected chat", createdKey, runtime.chat.sessionKey.value)
      releaseCreatedHistory.complete(Unit)
      withTimeout(5_000) { createJob.join() }
    } finally {
      releaseCreatedHistory.complete(Unit)
      lookupJobs.close()
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  private fun installChatGateway(
    runtime: NodeRuntime,
    requestGateway: suspend (String, String?) -> String,
    requestLeaseGeneration: () -> Int = { 0 },
    onBoundSessionList: suspend () -> Unit = {},
  ) {
    val requestGatewayForGateway: suspend (String, String, String?) -> String = { _, method, params ->
      if (method == "sessions.list") onBoundSessionList()
      requestGateway(method, params)
    }
    val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
    ReflectionHelpers.setField(chat, "requestGateway", requestGateway)
    ReflectionHelpers.setField(chat, "requestGatewayForGateway", requestGatewayForGateway)
    val captureLease: (ChatCacheScope?) -> GatewaySession.RequestLease? = { gatewayScope ->
      val generation = requestLeaseGeneration()
      GatewaySession.RequestLease(
        endpointStableId = gatewayScope?.gatewayId.orEmpty(),
        isCurrentImpl = { generation == requestLeaseGeneration() },
      ) { method, paramsJson, _, withEnqueue ->
        withEnqueue {}
        if (gatewayScope == null) {
          requestGateway(method, paramsJson)
        } else {
          requestGatewayForGateway(gatewayScope.gatewayId, method, paramsJson)
        }
      }
    }
    ReflectionHelpers.setField(chat, "captureRequestLease", captureLease)
  }

  private fun stubAgentSessionLookup(
    runtime: NodeRuntime,
    onLookup: suspend (String) -> String,
  ) {
    val chat = ReflectionHelpers.getField<ChatController>(runtime, "chat")
    val requestGatewayForGateway =
      ReflectionHelpers.getField<suspend (String, String, String?) -> String>(chat, "requestGatewayForGateway")
    val request: suspend (String, String, String?) -> String = { gatewayId, method, paramsJson ->
      val params = if (method == "sessions.list") Json.parseToJsonElement(paramsJson.orEmpty()) as JsonObject else null
      // Candidate lookups use this bound request path; drawer bootstrap uses requestGateway.
      if (params != null) {
        onLookup((params["agentId"] as JsonPrimitive).content)
      } else {
        requestGatewayForGateway(gatewayId, method, paramsJson)
      }
    }
    ReflectionHelpers.setField(chat, "requestGatewayForGateway", request)
  }

  // Report the refresh coroutine so the assertion can distinguish hello from metadata settlement.
  private fun answerAgentList(
    runtime: NodeRuntime,
    vararg agentIds: String,
    beforeAnswer: suspend () -> Unit = {},
  ): Channel<Job> {
    val agents = agentIds.joinToString(",") { """{"id":"$it"}""" }
    val refreshes = Channel<Job>(Channel.UNLIMITED)
    runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
      when (method) {
        "agents.list" -> {
          refreshes.send(currentCoroutineContext().job)
          beforeAnswer()
          """{"defaultId":"main","mainKey":"main","agents":[$agents]}"""
        }

        "models.list" -> {
          """{"models":[]}"""
        }

        "models.authStatus" -> {
          """{"providers":[]}"""
        }

        else -> {
          "{}"
        }
      }
    }
    return refreshes
  }

  private suspend fun awaitAgentRefresh(refreshes: Channel<Job>) {
    withTimeout(2_000) { refreshes.receive().join() }
  }

  @Test
  fun configChangeReplacesCachedRealtimeAdmissionWithNativeTalk() =
    runBlocking {
      val runtime = createConnectedRuntime()
      val originalScope = ReflectionHelpers.getField<CoroutineScope>(runtime, "scope")
      try {
        ReflectionHelpers.setField(runtime, "scope", CoroutineScope(originalScope.coroutineContext + Dispatchers.Unconfined))
        val readiness = ReflectionHelpers.getField<MutableStateFlow<GatewayTalkSetupReadiness>>(runtime, "_talkSetupReadiness")
        val unconfiguredRealtime =
          """{"realtime":{"ready":false,"providers":[]},"transcription":{"ready":true,"activeProvider":"system","providers":[{"id":"system","label":"System","configured":true}]}}"""
        readiness.value =
          talkSetupReadinessFromGateway(
            catalog =
              Json
                .parseToJsonElement(unconfiguredRealtime)
                .jsonObject,
            talkConfig =
              Json
                .parseToJsonElement("""{"talk":{"realtime":{"mode":"realtime"}}}""")
                .jsonObject,
          )
        assertTrue(runtime.talkSetupReadiness.value.launch.requiresSetup)
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          when (method) {
            "talk.catalog" -> {
              unconfiguredRealtime
            }

            "talk.config" -> {
              """{"config":{"talk":{"realtime":{"mode":"stt-tts"}}}}"""
            }

            "models.list" -> {
              """{"models":[]}"""
            }

            "models.authStatus" -> {
              """{"providers":[]}"""
            }

            "config.get" -> {
              """{"config":{}}"""
            }

            else -> {
              "{}"
            }
          }
        }
        ReflectionHelpers.callInstanceMethod<Unit>(
          runtime,
          "handleGatewayEvent",
          ReflectionHelpers.ClassParameter.from(String::class.java, "config.changed"),
          ReflectionHelpers.ClassParameter.from(String::class.java, "{}"),
        )
        assertEquals(TalkLaunchRoute.Native, runtime.talkSetupReadiness.value.talkLaunchRoute)
        assertFalse(runtime.talkSetupReadiness.value.launch.requiresSetup)
      } finally {
        ReflectionHelpers.setField(runtime, "scope", originalScope)
        closeNodeRuntimeTestFixture(runtime)
      }
    }

  // This fixture owns reconnect callbacks; discovery must not start a competing connection.
  private fun reconnectOperator(
    runtime: NodeRuntime,
    disconnectCallbacks: Int = 1,
    capabilities: Set<String>? = null,
    mainSessionKey: String = "agent:main:main",
  ) {
    val session = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
    val onDisconnected = ReflectionHelpers.getField<(String) -> Unit>(session, "onDisconnected")
    repeat(disconnectCallbacks) { onDisconnected("Gateway closed") }
    ReflectionHelpers.getField<(GatewayHelloSummary) -> Unit>(session, "onConnected")(
      GatewayHelloSummary(
        serverName = "Test gateway",
        remoteAddress = "127.0.0.1:18789",
        serverVersion = null,
        mainSessionKey = mainSessionKey,
        updateAvailable = null,
        authScopes = listOf("operator.read"),
        capabilities = capabilities,
      ),
    )
  }

  private fun createConnectedRuntime(): NodeRuntime {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.session.selection.test.${UUID.randomUUID()}",
        Context.MODE_PRIVATE,
      )
    return NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs), initialReconnectSuppressed = true).also { runtime ->
      ReflectionHelpers.setField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.1", 18789))
      ReflectionHelpers.setField(runtime, "operatorConnected", true)
    }
  }
}
