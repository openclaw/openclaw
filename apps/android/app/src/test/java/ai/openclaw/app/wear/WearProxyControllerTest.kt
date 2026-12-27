package ai.openclaw.app.wear

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearRpcMethod
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WearProxyControllerTest {
  private val json = Json

  @Test
  fun statusAndGatewayControlsProjectCurrentCompatibilityDiagnosis() =
    runTest {
      var connected = false
      var problemCode: String? = "PROTOCOL_MISMATCH"
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> error("Status must not request the Gateway") },
          isGatewayConnected = { connected },
          gatewayStatusText = { "Versions differ" },
          gatewayProblemCode = { problemCode },
        )
      for (method in listOf(WearRpcMethod.ProxyStatus, WearRpcMethod.GatewayConnect, WearRpcMethod.GatewayDisconnect)) {
        val result = checkNotNull(controller.handle(request(method)).result).jsonObject
        assertEquals("incompatible", result.getValue("failure").jsonPrimitive.content)
      }
      problemCode = null
      val offline = checkNotNull(controller.handle(request(WearRpcMethod.ProxyStatus)).result).jsonObject
      assertEquals("gateway_offline", offline.getValue("failure").jsonPrimitive.content)
      connected = true
      val recovered = checkNotNull(controller.handle(request(WearRpcMethod.ProxyStatus)).result).jsonObject
      assertFalse("failure" in recovered)
    }

  @Test
  fun historyIdentifiesOnlyInactiveFailedRuns() =
    runTest {
      for ((status, active) in listOf("failed" to true, "failed" to false, "timeout" to true, "timeout" to false)) {
        val controller =
          controller { _, _ ->
            json.parseToJsonElement("""{"sessionInfo":{"status":"$status","hasActiveRun":$active,"lastRunId":"failed-run"}}""")
          }
        val response = controller.handle(request(WearRpcMethod.ChatHistory, buildJsonObject { put("sessionKey", "main") }))
        val history = checkNotNull(response.result).jsonObject
        assertEquals("$status (active=$active)", if (active) null else "failed-run", history["failedRunId"]?.jsonPrimitive?.content)
      }
    }

  @Test
  fun statusDoesNotTouchGateway() =
    runTest {
      var gatewayCalls = 0
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            gatewayCalls += 1
            buildJsonObject {}
          },
          isGatewayConnected = { false },
          gatewayStatusText = { "Offline" },
          hasOperatorAdminScope = { true },
        )

      val response = controller.handle(request(WearRpcMethod.ProxyStatus))

      assertTrue(response.ok)
      assertEquals(0, gatewayCalls)
      val result = checkNotNull(response.result).jsonObject
      assertEquals(
        false,
        result
          .getValue("connected")
          .jsonPrimitive
          .content
          .toBoolean(),
      )
      assertEquals("Offline", result.getValue("status").jsonPrimitive.content)
      assertEquals(
        WearProxyCapability.entries
          .filter {
            it != WearProxyCapability.SessionScopedModelCatalog &&
              it != WearProxyCapability.ModelControls &&
              it != WearProxyCapability.ModelCatalogSearch &&
              it != WearProxyCapability.SessionSelectionLookup &&
              it != WearProxyCapability.ScopedSessionSelectionLookup && it != WearProxyCapability.NotificationSessionSelectionLookup
          }.map(WearProxyCapability::wireValue),
        result.getValue("capabilities").jsonArray.map { it.jsonPrimitive.content },
      )
    }

  @Test
  fun statusAdvertisesModelCapabilitiesOnlyWithOperatorAdminScope() =
    runTest {
      var hasOperatorAdminScope = false
      var supportsSessionModelCatalog = true
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          hasOperatorAdminScope = { hasOperatorAdminScope },
          supportsSessionModelCatalog = { supportsSessionModelCatalog },
        )

      val limitedCapabilities =
        checkNotNull(controller.handle(request(WearRpcMethod.ProxyStatus)).result)
          .jsonObject
          .getValue("capabilities")
          .jsonArray
          .map { it.jsonPrimitive.content }
      hasOperatorAdminScope = true
      val adminCapabilities =
        checkNotNull(controller.handle(request(WearRpcMethod.ProxyStatus)).result)
          .jsonObject
          .getValue("capabilities")
          .jsonArray
          .map { it.jsonPrimitive.content }

      assertEquals(
        WearProxyCapability.entries
          .filter {
            it != WearProxyCapability.ModelControls &&
              it != WearProxyCapability.ModelCatalogSearch &&
              it != WearProxyCapability.SessionScopedModelCatalog &&
              it != WearProxyCapability.SessionSelectionLookup &&
              it != WearProxyCapability.ScopedSessionSelectionLookup && it != WearProxyCapability.NotificationSessionSelectionLookup
          }.map(WearProxyCapability::wireValue),
        limitedCapabilities,
      )
      assertEquals(
        WearProxyCapability.entries
          .filter { it != WearProxyCapability.SessionSelectionLookup && it != WearProxyCapability.ScopedSessionSelectionLookup && it != WearProxyCapability.NotificationSessionSelectionLookup }
          .map(WearProxyCapability::wireValue),
        adminCapabilities,
      )
      supportsSessionModelCatalog = false
      val legacyCapabilities =
        checkNotNull(controller.handle(request(WearRpcMethod.ProxyStatus)).result)
          .jsonObject
          .getValue("capabilities")
          .jsonArray
          .map { it.jsonPrimitive.content }
      assertFalse("model-controls" in legacyCapabilities)
      assertFalse("model-catalog-search" in legacyCapabilities)
      assertFalse("session-scoped-model-catalog" in legacyCapabilities)
    }

  @Test
  fun agentPulseAcceptsOnlyTheSelectedSessionAndCallsItsLoaderOnce() =
    runTest {
      var loaderCalls = 0
      var requestedSessionKey: String? = null
      val projected =
        buildJsonObject {
          put("tasks", buildJsonObject { put("state", "unavailable") })
          put("swarm", buildJsonObject { put("state", "idle") })
          put("approvals", buildJsonObject { put("state", "unavailable") })
        }
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> error("Agent Pulse must stay on the Phone runtime boundary") },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          loadAgentPulse = { sessionKey ->
            loaderCalls += 1
            requestedSessionKey = sessionKey
            projected
          },
        )

      val response =
        controller.handle(
          request(
            WearRpcMethod.AgentPulse,
            buildJsonObject { put("sessionKey", "agent:main:thread-7") },
          ),
        )
      val rejected =
        controller.handle(
          request(
            WearRpcMethod.AgentPulse,
            buildJsonObject { put("detail", true) },
          ),
        )

      assertTrue(response.ok)
      assertEquals(projected, response.result)
      assertEquals("agent:main:thread-7", requestedSessionKey)
      assertEquals(1, loaderCalls)
      assertFalse(rejected.ok)
      assertEquals("invalid_request", rejected.error?.code)
      assertEquals(1, loaderCalls)
    }

  @Test
  fun gatewayCommandsStayOnPhoneRelayWithoutInventingReadiness() =
    runTest {
      var gatewayRequests = 0
      var gatewayConnects = 0
      val requestedMethods = mutableListOf<String>()
      var connected = true
      var selectedAgent = "main"
      val controller =
        WearProxyController(
          requestGateway = { method, _, _ ->
            gatewayRequests += 1
            requestedMethods += method
            if (!connected) {
              throw WearProxyGatewayException("unavailable", "Phone gateway is offline")
            }
            buildJsonObject {}
          },
          isGatewayConnected = { connected },
          gatewayStatusText = { if (connected) "Connected" else "Offline" },
          activeAgentId = { selectedAgent },
          activeSessionKey = { "agent:$selectedAgent:main" },
          selectedModelRef = { "openai/gpt-test" },
          agents = {
            listOf(
              GatewayAgentSummary(id = "main", name = "Main", emoji = "*"),
              GatewayAgentSummary(id = "ops", name = "Ops", emoji = null),
            )
          },
          selectGatewayAgent = { agentId ->
            selectedAgent = agentId
            true
          },
          connectGateway = { gatewayConnects += 1 },
          disconnectGateway = { connected = false },
        )

      val status = controller.handle(request(WearRpcMethod.ProxyStatus))
      val agents = controller.handle(request(WearRpcMethod.AgentsList))
      val selected =
        controller.handle(
          request(
            WearRpcMethod.AgentsSelect,
            buildJsonObject { put("agentId", "ops") },
          ),
        )
      val selectedStatus = controller.handle(request(WearRpcMethod.ProxyStatus))
      val disconnected = controller.handle(request(WearRpcMethod.GatewayDisconnect))
      assertEquals(0, gatewayRequests)
      val offlineSessions = controller.handle(request(WearRpcMethod.SessionsList))
      val reconnected = controller.handle(request(WearRpcMethod.GatewayConnect))

      val statusResult = checkNotNull(status.result).jsonObject
      val agentsResult = checkNotNull(agents.result).jsonObject
      val selectedResult = checkNotNull(selected.result).jsonObject
      val selectedStatusResult = checkNotNull(selectedStatus.result).jsonObject
      val disconnectedResult = checkNotNull(disconnected.result).jsonObject
      val reconnectedResult = checkNotNull(reconnected.result).jsonObject

      assertEquals("main", statusResult.getValue("activeAgentId").jsonPrimitive.content)
      assertEquals("agent:main:main", statusResult.getValue("activeSessionKey").jsonPrimitive.content)
      assertEquals("openai/gpt-test", statusResult.getValue("selectedModelRef").jsonPrimitive.content)
      assertEquals(2, agentsResult.getValue("agents").jsonArray.size)
      assertEquals("ops", selectedResult.getValue("activeAgentId").jsonPrimitive.content)
      assertEquals("ops", selectedStatusResult.getValue("activeAgentId").jsonPrimitive.content)
      assertEquals("agent:ops:main", selectedStatusResult.getValue("activeSessionKey").jsonPrimitive.content)
      assertEquals("openai/gpt-test", selectedStatusResult.getValue("selectedModelRef").jsonPrimitive.content)
      assertFalse(
        disconnectedResult
          .getValue("connected")
          .jsonPrimitive.content
          .toBoolean(),
      )
      assertFalse(
        reconnectedResult
          .getValue("connected")
          .jsonPrimitive.content
          .toBoolean(),
      )
      assertFalse(offlineSessions.ok)
      assertEquals("unavailable", offlineSessions.error?.code)
      assertEquals(1, gatewayConnects)
      assertEquals(1, gatewayRequests)
      assertEquals(listOf("sessions.list"), requestedMethods)
    }

  @Test
  fun boundedAgentListPreservesTheActiveAgent() =
    runTest {
      val activeAgentId = "agent-32"
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          activeAgentId = { activeAgentId },
          agents = {
            listOf(GatewayAgentSummary(id = " ", name = "Invalid", emoji = null)) +
              (0..32).map { index ->
                GatewayAgentSummary(id = "agent-$index", name = "Agent $index", emoji = null)
              }
          },
        )

      val response = controller.handle(request(WearRpcMethod.AgentsList))
      val agents = checkNotNull(response.result).jsonObject.getValue("agents").jsonArray

      assertEquals(32, agents.size)
      assertTrue(
        agents.any { agent ->
          val value = agent.jsonObject
          value.getValue("id").jsonPrimitive.content == activeAgentId &&
            value
              .getValue("selected")
              .jsonPrimitive
              .content
              .toBoolean()
        },
      )
    }

  @Test
  fun watchModelSelectionUsesTheSessionOwnerInsteadOfThePhoneCurrentCatalog() =
    runTest {
      var selection: Pair<String, String>? = null
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> error("Selection belongs to the session owner") },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          activeSessionKey = { "agent:main:phone" },
          selectedModelRef = { "fixture/phone-only" },
          selectSessionModel = { sessionKey, modelRef ->
            selection = sessionKey to modelRef
            true
          },
        )

      val response =
        controller.handle(
          request(
            WearRpcMethod.ModelsSelect,
            buildJsonObject {
              put("sessionKey", "agent:main:watch")
              put("modelRef", "fixture/watch-only")
            },
          ),
        )

      assertTrue(response.ok)
      assertEquals("agent:main:watch" to "fixture/watch-only", selection)
      assertEquals(
        "fixture/watch-only",
        response.result
          ?.jsonObject
          ?.get("selectedModelRef")
          ?.jsonPrimitive
          ?.content,
      )
    }

  @Test
  fun modelListAndSelectionStayBoundToTheRequestedSession() =
    runTest {
      var selection: Pair<String, String>? = null
      val controller =
        WearProxyController(
          requestGateway = { method, params, _ ->
            assertEquals("models.list", method)
            assertEquals(
              json.parseToJsonElement("""{"sessionKey":"agent:main:thread-7","view":"configured","includeDetails":true}"""),
              params,
            )
            json.parseToJsonElement(
              """{"models":[{"id":"gpt-a","provider":"openai","name":"GPT A","available":true},{"id":"gpt-b","provider":"openai","name":"GPT B"},{"id":"phone-only","provider":"openai","name":"Unavailable","available":false}],"refreshFailed":true}""",
            )
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          supportsSessionModelCatalog = { true },
          activeSessionKey = { "agent:main:phone" },
          selectedModelRef = { "openai/phone-only" },
          selectSessionModel = { sessionKey, modelRef ->
            selection = sessionKey to modelRef
            true
          },
        )

      val listed =
        controller.handle(request(WearRpcMethod.ModelsList, buildJsonObject { put("sessionKey", "agent:main:thread-7") }))
      val selected =
        controller.handle(
          request(
            WearRpcMethod.ModelsSelect,
            buildJsonObject {
              put("sessionKey", "agent:main:thread-7")
              put("modelRef", "openai/gpt-b")
            },
          ),
        )

      assertEquals(
        listOf("openai/gpt-a", "openai/gpt-b"),
        checkNotNull(listed.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .map {
            it.jsonObject
              .getValue("ref")
              .jsonPrimitive.content
          },
      )
      assertTrue(selected.ok)
      assertEquals(
        true,
        checkNotNull(listed.result)
          .jsonObject
          .getValue("refreshFailed")
          .jsonPrimitive.content
          .toBoolean(),
      )
      assertEquals("agent:main:thread-7" to "openai/gpt-b", selection)
      assertEquals(
        "openai/gpt-b",
        checkNotNull(selected.result)
          .jsonObject
          .getValue("selectedModelRef")
          .jsonPrimitive.content,
      )
    }

  @Test
  fun modelReferencesUseOneCanonicalNonLossyValue() =
    runTest {
      var selection: Pair<String, String>? = null
      val overlongRef = "m".repeat(201)
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            buildJsonObject {
              put(
                "models",
                JsonArray(
                  listOf(
                    catalogModel(id = "gpt-a", name = "GPT A"),
                    catalogModel(id = "openai/gpt-a", name = "Duplicate"),
                    catalogModel(id = overlongRef, name = "Too long"),
                  ),
                ),
              )
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          selectedModelRef = { " openai/gpt-a " },
          supportsSessionModelCatalog = { true },
          selectSessionModel = { sessionKey, modelRef ->
            selection = sessionKey to modelRef
            true
          },
        )

      val status = controller.handle(request(WearRpcMethod.ProxyStatus))
      val listed =
        controller.handle(request(WearRpcMethod.ModelsList, buildJsonObject { put("sessionKey", "agent:main:thread-7") }))
      val selected =
        controller.handle(
          request(
            WearRpcMethod.ModelsSelect,
            buildJsonObject {
              put("sessionKey", "agent:main:thread-7")
              put("modelRef", " openai/gpt-a ")
            },
          ),
        )

      assertEquals(
        "openai/gpt-a",
        checkNotNull(status.result)
          .jsonObject
          .getValue("selectedModelRef")
          .jsonPrimitive
          .content,
      )
      assertEquals(
        listOf("openai/gpt-a"),
        checkNotNull(listed.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .map {
            it.jsonObject
              .getValue("ref")
              .jsonPrimitive
              .content
          },
      )
      assertTrue(selected.ok)
      assertEquals("agent:main:thread-7" to "openai/gpt-a", selection)
    }

  @Test
  fun modelListCapCentersAWindowOnTheWatchSelectedSessionsModel() =
    runTest {
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            buildJsonObject {
              put("models", JsonArray((0 until 60).map { index -> catalogModel(id = "gpt-$index", name = "GPT $index") }))
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          selectedModelRef = { "openai/gpt-0" },
          supportsSessionModelCatalog = { true },
        )

      val listed =
        controller.handle(
          request(
            WearRpcMethod.ModelsList,
            buildJsonObject {
              put("sessionKey", "agent:main:watch")
              put("selectedModelRef", "openai/gpt-59")
            },
          ),
        )
      val refs =
        checkNotNull(listed.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .map { model ->
            model.jsonObject
              .getValue("ref")
              .jsonPrimitive
              .content
          }

      assertEquals(50, refs.size)
      assertTrue("openai/gpt-59" in refs)
      assertEquals("openai/gpt-10", refs.first())
      assertEquals("openai/gpt-59", refs.last())
    }

  @Test
  fun modelSearchFiltersTheFullCatalogBeforeApplyingTheTransportCap() =
    runTest {
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            buildJsonObject {
              put("models", JsonArray((0 until 80).map { index -> catalogModel(id = "model-$index", name = "Model $index", provider = "provider") }))
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          supportsSessionModelCatalog = { true },
        )

      val listed =
        controller.handle(
          request(
            WearRpcMethod.ModelsList,
            buildJsonObject {
              put("sessionKey", "agent:main:watch")
              put("query", "model-79")
            },
          ),
        )
      val refs =
        checkNotNull(listed.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .map { model ->
            model.jsonObject
              .getValue("ref")
              .jsonPrimitive
              .content
          }

      assertEquals(listOf("provider/model-79"), refs)
    }

  @Test
  fun modelListWindowKeepsAdjacentModelsReachableAcrossTheCap() =
    runTest {
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            buildJsonObject {
              put("models", JsonArray((0 until 120).map { index -> catalogModel(id = "gpt-$index", name = "GPT $index") }))
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          supportsSessionModelCatalog = { true },
        )

      val listed =
        controller.handle(
          request(
            WearRpcMethod.ModelsList,
            buildJsonObject {
              put("sessionKey", "agent:main:watch")
              put("selectedModelRef", "openai/gpt-49")
            },
          ),
        )
      val refs =
        checkNotNull(listed.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .map { model ->
            model.jsonObject
              .getValue("ref")
              .jsonPrimitive.content
          }

      val selectedIndex = refs.indexOf("openai/gpt-49")
      assertEquals("openai/gpt-48", refs[selectedIndex - 1])
      assertEquals("openai/gpt-50", refs[selectedIndex + 1])
    }

  @Test
  fun modelSelectionReportsTheSessionOwnersRejection() =
    runTest {
      var selections = 0
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          selectSessionModel = { _, _ ->
            selections += 1
            false
          },
        )

      val response =
        controller.handle(
          request(
            WearRpcMethod.ModelsSelect,
            buildJsonObject {
              put("sessionKey", "agent:main:thread-7")
              put("modelRef", "openai/removed")
            },
          ),
        )

      assertFalse(response.ok)
      assertEquals("action_rejected", response.error?.code)
      assertEquals(1, selections)
    }

  @Test
  fun modelSelectionRejectsInvalidReferencesBeforeCallingTheSessionOwner() =
    runTest {
      var selections = 0
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> error("Selection belongs to the session owner") },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          selectSessionModel = { _, _ ->
            selections += 1
            true
          },
        )

      for (modelRef in listOf("", " ", "m".repeat(201))) {
        val response =
          controller.handle(
            request(
              WearRpcMethod.ModelsSelect,
              buildJsonObject {
                put("sessionKey", "agent:main:watch")
                put("modelRef", modelRef)
              },
            ),
          )
        assertFalse(response.ok)
        assertEquals("invalid_request", response.error?.code)
      }
      assertEquals(0, selections)
    }

  @Test
  fun modelCatalogRejectsMissingScopeAndUnsupportedGatewayWithoutRequestingFallback() =
    runTest {
      var supportsSessionModelCatalog = false
      var gatewayCalls = 0
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ ->
            gatewayCalls += 1
            buildJsonObject {}
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          supportsSessionModelCatalog = { supportsSessionModelCatalog },
        )

      val unsupported =
        controller.handle(request(WearRpcMethod.ModelsList, buildJsonObject { put("sessionKey", "agent:main:watch") }))
      assertFalse(unsupported.ok)
      assertEquals("unsupported_peer", unsupported.error?.code)
      supportsSessionModelCatalog = true
      val unscoped = controller.handle(request(WearRpcMethod.ModelsList))
      assertFalse(unscoped.ok)
      assertEquals("invalid_request", unscoped.error?.code)
      assertEquals(0, gatewayCalls)
    }

  @Test
  fun legacyWatchCatalogUsesThePhoneSessionThroughTheSameGatewayOwner() =
    runTest {
      val requests = mutableListOf<JsonObject>()
      val controller =
        WearProxyController(
          requestGateway = { method, params, _ ->
            assertEquals("models.list", method)
            requests += params
            buildJsonObject { put("models", JsonArray(listOf(catalogModel("legacy", "Legacy choice")))) }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          supportsSessionModelCatalog = { true },
          activeSessionKey = { "agent:main:phone" },
        )

      val response = controller.handle(request(WearRpcMethod.ModelsList))

      assertTrue(response.ok)
      assertEquals(
        "agent:main:phone",
        requests
          .single()
          .getValue("sessionKey")
          .jsonPrimitive.content,
      )
      assertEquals(
        "openai/legacy",
        checkNotNull(response.result)
          .jsonObject
          .getValue("models")
          .jsonArray
          .single()
          .jsonObject
          .getValue("ref")
          .jsonPrimitive.content,
      )
    }

  @Test
  fun talkStartBindsTheWatchNodeAndSelectedSession() =
    runTest {
      var startArgs: List<String?>? = null
      val controller =
        WearProxyController(
          gatewayRoute = "gateway-a",
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          startRealtimeTalk = { nodeId, sessionKey, attemptId, language, attemptScopedAudio ->
            startArgs = listOf(nodeId, sessionKey, attemptId, language, attemptScopedAudio.toString())
            WearRealtimeTalkSnapshot(attemptId = attemptId, active = true)
          },
        )

      fun startOn(route: String) =
        request(
          WearRpcMethod.TalkStart,
          buildJsonObject {
            put("sessionKey", "agent:main:thread-7")
            put("attemptId", "attempt-7")
            put("language", "DE")
            put("attemptScopedAudio", true)
            put("gatewayRoute", route)
          },
        )

      val offline =
        WearProxyController(
          requestGateway = { _, _, _ -> error("No active connection") },
          isGatewayConnected = { false },
          gatewayStatusText = { "Offline" },
          startRealtimeTalk = { _, _, _, _, _ -> error("No relay while offline") },
        )
      val disconnected = offline.handle(startOn("gateway-a"), sourceNodeId = "watch-a")
      assertEquals("gateway_offline", disconnected.error?.code)
      val changed = controller.handle(startOn("gateway-b"), sourceNodeId = "watch-a")
      assertEquals("gateway_changed", changed.error?.code)
      assertEquals(null, startArgs)
      val response = controller.handle(startOn("gateway-a"), sourceNodeId = "watch-a")
      assertTrue(response.ok)
      assertEquals(listOf("watch-a", "agent:main:thread-7", "attempt-7", "de", "true"), startArgs)
      assertTrue(
        checkNotNull(response.result)
          .jsonObject
          .getValue("active")
          .jsonPrimitive
          .content
          .toBoolean(),
      )
    }

  @Test
  fun talkStartReturnsTheAttemptFailureInsteadOfAnAudioSession() =
    runTest {
      val reason = "Set up a Talk provider on the Gateway."
      val response = rejectedTalkStart { throw WearProxyGatewayException("action_rejected", reason) }
      assertEquals("action_rejected", response.error?.code)
      assertEquals(reason, response.error?.message)
    }

  @Test
  fun talkStartNeverPromotesRelayDiagnosticsToRecovery() =
    runTest {
      for (reason in listOf(null, "", "Relay failed: internal diagnostic")) {
        val response =
          rejectedTalkStart { attemptId ->
            reason?.let { WearRealtimeTalkSnapshot(attemptId = attemptId, status = WearRealtimeTalkStatus.ERROR, statusText = it) }
          }
        assertEquals("rejected", response.error?.code)
        assertEquals("Real-Time Talk is unavailable", response.error?.message)
      }
    }

  private suspend fun rejectedTalkStart(start: (attemptId: String) -> WearRealtimeTalkSnapshot?): WearMessage.Response {
    val controller =
      WearProxyController(
        requestGateway = { _, _, _ -> error("Talk startup owns the Gateway request") },
        isGatewayConnected = { true },
        gatewayStatusText = { "Connected" },
        startRealtimeTalk = { _, _, attemptId, _, _ -> start(attemptId) },
      )
    val response =
      controller.handle(
        request(
          WearRpcMethod.TalkStart,
          buildJsonObject {
            put("sessionKey", "agent:main:thread-7")
            put("attemptId", "attempt-7")
          },
        ),
        sourceNodeId = "watch-a",
      )
    assertFalse(response.ok)
    return response
  }

  @Test
  fun talkStartRejectsAMissingSessionBeforeStarting() =
    runTest {
      var starts = 0
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          startRealtimeTalk = { _, _, _, _, _ ->
            starts += 1
            WearRealtimeTalkSnapshot(active = true)
          },
        )

      val response = controller.handle(request(WearRpcMethod.TalkStart), sourceNodeId = "watch-a")

      assertFalse(response.ok)
      assertEquals("invalid_request", response.error?.code)
      assertEquals(0, starts)
    }

  @Test
  fun legacyTalkStartDefaultsToTheFixedAudioChannel() =
    runTest {
      var attemptScopedAudio: Boolean? = null
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          startRealtimeTalk = { _, _, attemptId, _, scoped ->
            attemptScopedAudio = scoped
            WearRealtimeTalkSnapshot(attemptId = attemptId, active = true)
          },
        )

      val response =
        controller.handle(
          request(
            WearRpcMethod.TalkStart,
            buildJsonObject {
              put("sessionKey", "agent:main:thread-7")
              put("attemptId", "attempt-7")
            },
          ),
          sourceNodeId = "watch-a",
        )

      assertTrue(response.ok)
      assertEquals(false, attemptScopedAudio)
    }

  @Test
  fun talkStopBindsTheWatchNodeAndAttempt() =
    runTest {
      var stopArgs: List<String>? = null
      val controller =
        WearProxyController(
          requestGateway = { _, _, _ -> buildJsonObject {} },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          stopRealtimeTalk = { nodeId, attemptId ->
            stopArgs = listOf(nodeId, attemptId)
            WearRealtimeTalkSnapshot(attemptId = attemptId)
          },
        )

      val response =
        controller.handle(
          request(WearRpcMethod.TalkStop, buildJsonObject { put("attemptId", "attempt-7") }),
          sourceNodeId = "watch-a",
        )

      assertTrue(response.ok)
      assertEquals(listOf("watch-a", "attempt-7"), stopArgs)
    }

  @Test
  fun sessionsListReturnsTheNewAgentsChatsWhenTheWatchStillHasTheOldKey() =
    runTest {
      var requestedMethod: String? = null
      var requestedParams: JsonObject? = null
      val controller =
        WearProxyController(
          requestGateway = { method, params, _ ->
            requestedMethod = method
            requestedParams = params
            if (method != "sessions.list") {
              throw WearProxyGatewayException("INVALID_REQUEST", "agent \"main\" does not match session key agent \"work\"")
            }
            json.parseToJsonElement(
              """{"sessions":[{"key":"agent:main","displayName":"Main","updatedAt":7,"modelProvider":"openai","model":"gpt-test","lastMessage":"hidden"}],"hasMore":true,"nextOffset":10,"totalCount":9}""",
            )
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          activeAgentId = { "main" },
          gatewayRoute = "gateway-a",
        )

      val response =
        controller.handle(
          request(
            WearRpcMethod.SessionsList,
            buildJsonObject {
              put("limit", 5)
              put("offset", 5)
              put("search", "older")
              put("gatewayRoute", "gateway-a")
              put("selectedSessionKey", "agent:work:chat")
            },
          ),
        )

      assertTrue(response.error.toString(), response.ok)
      assertEquals("sessions.list", requestedMethod)
      assertEquals(
        json
          .parseToJsonElement("""{"limit":5,"offset":5,"search":"older","includeGlobal":false,"includeUnknown":false,"agentId":"main"}""")
          .jsonObject,
        requestedParams,
      )
      val result = checkNotNull(response.result).jsonObject
      assertFalse(result["selectedSessionValid"]?.jsonPrimitive?.content.toBoolean())
      val session =
        result
          .getValue("sessions")
          .jsonArray
          .single()
          .jsonObject
      assertEquals(setOf("key", "agentId", "displayName", "updatedAt", "modelRef"), session.keys)
      assertEquals("openai/gpt-test", session.getValue("modelRef").jsonPrimitive.content)
      assertEquals("main", result.getValue("activeAgentId").jsonPrimitive.content)
      assertEquals(
        true,
        result
          .getValue("hasMore")
          .jsonPrimitive
          .content
          .toBoolean(),
      )
      assertEquals(
        10,
        result
          .getValue("nextOffset")
          .jsonPrimitive
          .content
          .toInt(),
      )
    }

  @Test
  fun notificationLookupConfirmsOnlyItsExactChatWithoutChangingTheActiveRoster() =
    runTest {
      val key = "agent:work:notification"
      var resolvedKey = key
      val controller =
        WearProxyController(
          requestGateway = { method, params, route ->
            if (method == "sessions.describe") {
              assertEquals("gateway-a", route)
              assertEquals("work", params.getValue("agentId").jsonPrimitive.content)
              assertEquals(key, params.getValue("key").jsonPrimitive.content)
              buildJsonObject {
                put(
                  "session",
                  buildJsonObject {
                    put("key", resolvedKey)
                    put("archived", false)
                  },
                )
              }
            } else {
              assertEquals("main", params.getValue("agentId").jsonPrimitive.content)
              json.parseToJsonElement("""{"sessions":[{"key":"agent:main:recent"}]}""")
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          gatewayRoute = "gateway-a",
          activeAgentId = { "main" },
        )

      suspend fun lookup(route: String) =
        checkNotNull(
          controller
            .handle(
              request(
                WearRpcMethod.SessionsList,
                buildJsonObject {
                  put("selectedSessionKey", key)
                  put("gatewayRoute", route)
                  put("notification", true)
                },
              ),
            ).result,
        ).jsonObject

      val result = lookup("gateway-a")
      assertTrue(
        result
          .getValue("selectedSessionValid")
          .jsonPrimitive.content
          .toBoolean(),
      )
      assertEquals("work", result.getValue("selectedSessionAgentId").jsonPrimitive.content)
      assertEquals("main", result.getValue("activeAgentId").jsonPrimitive.content)
      assertEquals(
        listOf("agent:main:recent"),
        result.getValue("sessions").jsonArray.map {
          it.jsonObject
            .getValue("key")
            .jsonPrimitive.content
        },
      )
      assertFalse("selectedSessionValid" in lookup("gateway-b"))
      resolvedKey = "agent:work:unrelated"
      assertFalse(
        lookup("gateway-a")
          .getValue("selectedSessionValid")
          .jsonPrimitive.content
          .toBoolean(),
      )
    }

  @Test
  fun sessionsListValidatesSelectedSessionOutsideBoundedPage() =
    runTest {
      val requestedMethods = mutableListOf<String>()
      val requestedParams = mutableListOf<JsonObject>()
      var archived = false
      var exists = true
      var provisional = false
      val controller =
        WearProxyController(
          requestGateway = { method, params, _ ->
            requestedMethods += method
            requestedParams += params
            if (method == "sessions.describe") {
              if (!exists) return@WearProxyController json.parseToJsonElement("""{"session":null}""")
              buildJsonObject {
                put(
                  "session",
                  buildJsonObject {
                    put("key", "agent:main:watch-selected")
                    put("archived", archived)
                  },
                )
              }
            } else {
              assertEquals("sessions.list", method)
              json.parseToJsonElement(
                """{"sessions":[{"key":"agent:main:recent","displayName":"Recent"}],"hasMore":true}""",
              )
            }
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          gatewayRoute = "gateway-a",
          activeAgentId = { "main" },
          activeSessionKey = { "agent:main:watch-selected" },
          isProvisionalReplySession = { provisional },
        )

      val selectionRequest =
        request(
          WearRpcMethod.SessionsList,
          buildJsonObject {
            put("limit", 5)
            put("gatewayRoute", "gateway-a")
            put("selectedSessionKey", "agent:main:watch-selected")
          },
        )
      val response = controller.handle(selectionRequest)

      assertTrue(response.ok)
      assertEquals(
        listOf("agent:main:recent"),
        checkNotNull(response.result)
          .jsonObject
          .getValue("sessions")
          .jsonArray
          .map {
            it.jsonObject
              .getValue("key")
              .jsonPrimitive.content
          },
      )
      assertEquals(listOf("sessions.list", "sessions.describe"), requestedMethods)
      assertEquals("agent:main:watch-selected", requestedParams[1].getValue("key").jsonPrimitive.content)
      assertEquals("main", requestedParams[1].getValue("agentId").jsonPrimitive.content)
      assertTrue(
        checkNotNull(response.result)
          .jsonObject
          .getValue("selectedSessionValid")
          .jsonPrimitive.content
          .toBoolean(),
      )
      archived = true
      requestedMethods.clear()
      val archivedResponse = controller.handle(selectionRequest)
      assertTrue(archivedResponse.ok)
      assertFalse(
        checkNotNull(archivedResponse.result)
          .jsonObject
          .getValue("selectedSessionValid")
          .jsonPrimitive.content
          .toBoolean(),
      )
      assertEquals(listOf("sessions.list", "sessions.describe"), requestedMethods)
      assertEquals(
        JsonNull,
        checkNotNull(archivedResponse.result).jsonObject.getValue("activeSessionKey"),
      )
      val phoneOnly = controller.handle(request(WearRpcMethod.SessionsList))
      assertEquals(
        JsonNull,
        checkNotNull(phoneOnly.result).jsonObject.getValue("activeSessionKey"),
      )
      exists = false
      val missing = controller.handle(selectionRequest)
      assertTrue(missing.ok)
      assertEquals(JsonNull, checkNotNull(missing.result).jsonObject.getValue("activeSessionKey"))
      provisional = true
      val fresh = checkNotNull(controller.handle(selectionRequest).result).jsonObject
      assertEquals("agent:main:watch-selected", fresh.getValue("activeSessionKey").jsonPrimitive.content)
      assertEquals("false", fresh.getValue("selectedSessionValid").jsonPrimitive.content)
    }

  @Test
  fun phoneTargetLookupFailureKeepsTheRosterWithoutAdvertisingTheTarget() =
    runBlocking {
      var slow = false
      val controller =
        WearProxyController(
          requestGateway = { method, _, _ ->
            if (method == "sessions.describe") {
              if (slow) awaitCancellation()
              throw WearProxyGatewayException("UNAVAILABLE", "Metadata unavailable")
            }
            assertEquals("sessions.list", method)
            if (slow) delay(3_000)
            json.parseToJsonElement("""{"sessions":[{"key":"agent:main:recent"}]}""")
          },
          isGatewayConnected = { true },
          gatewayStatusText = { "Connected" },
          gatewayRoute = "gateway-a",
          activeAgentId = { "main" },
          activeSessionKey = { "agent:main:phone" },
        )
      for (delayed in listOf(false, true)) {
        slow = delayed
        val response = withTimeout(WearProtocol.RPC_REQUEST_TIMEOUT_MILLIS) { controller.handle(request(WearRpcMethod.SessionsList)) }
        assertTrue(response.ok)
        val result = checkNotNull(response.result).jsonObject
        val recent =
          result
            .getValue("sessions")
            .jsonArray
            .single()
            .jsonObject
        assertEquals("agent:main:recent", recent.getValue("key").jsonPrimitive.content)
        assertEquals(JsonNull, result.getValue("activeSessionKey"))
      }
    }

  @Test
  fun phoneSelectionChangesDuringRosterReadsSuppressOnlyTheFallback() =
    runTest {
      for (changedDuring in listOf("sessions.list", "sessions.describe")) {
        var phoneKey = "agent:main:old"
        val controller =
          WearProxyController(
            requestGateway = { method, _, _ ->
              delay(1)
              if (method == changedDuring) phoneKey = "agent:main:new"
              if (method == "sessions.list") {
                json.parseToJsonElement("""{"sessions":[{"key":"agent:main:recent"}]}""")
              } else {
                json.parseToJsonElement("""{"session":{"key":"agent:main:old","archived":false}}""")
              }
            },
            isGatewayConnected = { true },
            gatewayStatusText = { "Connected" },
            gatewayRoute = "gateway-a",
            activeAgentId = { "main" },
            activeSessionKey = { phoneKey },
          )
        val response = controller.handle(request(WearRpcMethod.SessionsList))
        assertTrue(response.ok)
        val result = checkNotNull(response.result).jsonObject
        assertEquals(JsonNull, result.getValue("activeSessionKey"))
        val recent =
          result
            .getValue("sessions")
            .jsonArray
            .single()
            .jsonObject
        assertEquals("agent:main:recent", recent.getValue("key").jsonPrimitive.content)
      }
    }

  @Test
  fun historyBoundsGatewayRequestAndDropsBinaryContent() =
    runTest {
      var requestedParams: JsonObject? = null
      var inputReceipt = """{"runId":"earlier-run","state":"consumed","consumedByEventId":"older-user-row"}"""
      val controller =
        controller { method, params ->
          assertEquals("chat.history", method)
          requestedParams = params
          json.parseToJsonElement(
            """{"sessionKey":"main","messages":[{"id":"m1","role":"assistant","idempotencyKey":"wear-history-run","content":[{"type":"text","text":"hello 😀"},{"type":"image","base64":"private"}],"timestamp":9}],"sessionInfo":{"model":"${"m".repeat(201)}","lastRunId":"wear-history-run","status":"done","hasActiveRun":false},"inputReceipts":[$inputReceipt],"defaults":{"token":"hidden"},"offset":40,"nextOffset":60,"totalMessages":80,"hasMore":true}""",
          )
        }

      val response =
        controller.handle(
          request(
            WearRpcMethod.ChatHistory,
            buildJsonObject {
              put("sessionKey", "main")
              put("limit", 20)
              put("maxChars", 2_000)
              put("offset", 40)
              put("inputRunId", "earlier-run")
            },
          ),
        )

      assertEquals(
        json
          .parseToJsonElement("""{"sessionKey":"main","limit":20,"maxChars":2000,"offset":40,"inputRunIds":["earlier-run"]}""")
          .jsonObject,
        requestedParams,
      )
      val result = checkNotNull(response.result).jsonObject
      assertFalse("defaults" in result)
      assertEquals("wear-history-run", result.getValue("completedRunId").jsonPrimitive.content)
      assertEquals("earlier-run", result.getValue("resolvedInputRunId").jsonPrimitive.content)
      assertFalse("selectedModelRef" in result)
      assertEquals(
        40,
        result
          .getValue("offset")
          .jsonPrimitive
          .content
          .toInt(),
      )
      assertEquals(
        60,
        result
          .getValue("nextOffset")
          .jsonPrimitive
          .content
          .toInt(),
      )
      assertEquals(
        80,
        result
          .getValue("totalMessages")
          .jsonPrimitive
          .content
          .toInt(),
      )
      assertTrue(
        result
          .getValue("hasMore")
          .jsonPrimitive
          .content
          .toBoolean(),
      )
      val message =
        result
          .getValue("messages")
          .jsonArray
          .single()
          .jsonObject
      assertEquals("wear-history-run", message.getValue("idempotencyKey").jsonPrimitive.content)
      assertEquals("9", message.getValue("timestamp").jsonPrimitive.content)
      val content =
        message
          .getValue("content")
          .jsonArray
      assertEquals(1, content.size)
      assertEquals(
        "hello 😀",
        content
          .single()
          .jsonObject
          .getValue("text")
          .jsonPrimitive
          .content,
      )
      assertTrue(WearProtocolCodec.encode(response).isNotEmpty())
      for ((receipt, resolved) in listOf(
        """{"runId":"earlier-run","state":"pending","cancelled":true}""" to "earlier-run",
        """{"runId":"earlier-run","state":"pending"}""" to null,
      )) {
        inputReceipt = receipt
        val next =
          controller.handle(
            request(
              WearRpcMethod.ChatHistory,
              buildJsonObject {
                put("sessionKey", "main")
                put("inputRunId", "earlier-run")
              },
            ),
          )
        assertEquals(
          resolved,
          next.result
            ?.jsonObject
            ?.get("resolvedInputRunId")
            ?.jsonPrimitive
            ?.content,
        )
      }
    }

  @Test
  fun sendForwardsOnlyApprovedFields() =
    runTest {
      var requestedParams: JsonObject? = null
      val controller =
        controller { method, params ->
          assertEquals("chat.send", method)
          requestedParams = params
          json.parseToJsonElement("""{"runId":"run-1","status":"started","internal":true}""")
        }

      val response =
        controller.handle(
          request(
            WearRpcMethod.ChatSend,
            buildJsonObject {
              put("sessionKey", "main")
              put("message", "reply")
              put("idempotencyKey", "wear-1")
            },
          ),
        )

      assertEquals(
        json
          .parseToJsonElement(
            """{"sessionKey":"main","message":"reply","idempotencyKey":"wear-1","deliver":false}""",
          ).jsonObject,
        requestedParams,
      )
      assertEquals(setOf("runId", "status"), checkNotNull(response.result).jsonObject.keys)
    }

  @Test
  fun rejectsUnknownOrOversizedWatchFieldsBeforeGateway() =
    runTest {
      var gatewayCalls = 0
      val controller =
        controller { _, _ ->
          gatewayCalls += 1
          buildJsonObject {}
        }
      val unknownField =
        controller.handle(
          request(
            WearRpcMethod.ChatSend,
            buildJsonObject {
              put("sessionKey", "main")
              put("message", "reply")
              put("idempotencyKey", "wear-1")
              put("attachments", "not allowed")
            },
          ),
        )
      val oversized =
        controller.handle(
          request(
            WearRpcMethod.ChatSend,
            buildJsonObject {
              put("sessionKey", "main")
              put("message", "x".repeat(4_001))
              put("idempotencyKey", "wear-2")
            },
          ),
        )

      assertEquals(0, gatewayCalls)
      assertEquals("invalid_request", unknownField.error?.code)
      assertEquals("invalid_request", oversized.error?.code)
    }

  @Test
  fun preservesBoundedGatewayError() =
    runTest {
      val controller =
        controller { _, _ -> throw WearProxyGatewayException("INVALID_REQUEST", "session unavailable") }

      val response =
        controller.handle(
          request(
            WearRpcMethod.ChatAbort,
            buildJsonObject { put("sessionKey", "main") },
          ),
        )

      assertFalse(response.ok)
      assertEquals("INVALID_REQUEST", response.error?.code)
      assertEquals("session unavailable", response.error?.message)
      assertNotNull(WearProtocolCodec.encode(response))
    }

  @Test
  fun chatEventPreservesReplacementSemantics() {
    val payload =
      checkNotNull(
        projectWearChatEvent(
          json.parseToJsonElement(
            """{"runId":"run-1","state":"delta","deltaText":"replacement","replace":true,"privateField":"drop"}""",
          ),
        ),
      )

    assertEquals(setOf("runId", "state", "deltaText", "replace"), payload.keys)
    assertTrue(
      payload
        .getValue("replace")
        .jsonPrimitive
        .content
        .toBoolean(),
    )
  }

  @Test
  fun anonymousFinalEmissionTimeDoesNotBecomeTranscriptIdentity() {
    val payload =
      checkNotNull(
        projectWearChatEvent(
          json.parseToJsonElement(
            """{"runId":"run-1","sessionKey":"main","state":"final","message":{"role":"assistant","content":[{"type":"text","text":"Done"}],"timestamp":1791927975662}}""",
          ),
        ),
      )

    val message = payload.getValue("message").jsonObject
    assertFalse("Anonymous final time is the broadcast time, not the stored reply identity", "timestamp" in message)
    assertEquals("run-1", payload.getValue("runId").jsonPrimitive.content)
    assertEquals(
      "Done",
      message
        .getValue("content")
        .jsonArray
        .single()
        .jsonObject
        .getValue("text")
        .jsonPrimitive.content,
    )
  }

  @Test
  fun identifiedFinalAndNonFinalMessageTimestampsRemainIntact() {
    val variants = listOf("final" to "id", "final" to "entryId", "final" to "idempotencyKey", "delta" to null, "aborted" to null)
    for ((state, identity) in variants) {
      val payload =
        checkNotNull(
          projectWearChatEvent(
            buildJsonObject {
              put("runId", "run-1")
              put("state", state)
              put(
                "message",
                buildJsonObject {
                  put("role", "assistant")
                  put("content", "Done")
                  put("timestamp", 7)
                  identity?.let {
                    if (it == "entryId") {
                      put("__openclaw", buildJsonObject { put("id", "canonical-identity") })
                    } else {
                      put(it, "canonical-identity")
                    }
                  }
                },
              )
            },
          ),
        )
      val message = payload.getValue("message").jsonObject
      assertEquals("$state/$identity retains its timestamp", "7", message.getValue("timestamp").jsonPrimitive.content)
      identity?.let { assertEquals("canonical-identity", message.getValue(it).jsonPrimitive.content) }
    }
  }

  @Test
  fun chatEventBoundsAggregateContentAndPreservesTerminalState() {
    val payload =
      checkNotNull(
        projectWearChatEvent(
          buildJsonObject {
            put("runId", "run-1")
            put("state", "final")
            put(
              "message",
              buildJsonObject {
                put("role", "assistant")
                put(
                  "content",
                  buildJsonArray {
                    repeat(100) {
                      add(
                        buildJsonObject {
                          put("type", "text")
                          put("text", "😀".repeat(2_000))
                        },
                      )
                    }
                  },
                )
              },
            )
          },
        ),
      )

    assertEquals("final", payload.getValue("state").jsonPrimitive.content)
    val content =
      payload
        .getValue("message")
        .jsonObject
        .getValue("content")
        .jsonArray
    val projectedBytes =
      content.sumOf { part ->
        part.jsonObject
          .getValue("text")
          .jsonPrimitive.content
          .toByteArray(Charsets.UTF_8)
          .size
      }
    assertTrue(projectedBytes <= 1_024)
    assertTrue(content.size < 100)
    assertTrue(
      WearProtocolCodec
        .encode(
          WearMessage.Event(
            sequence = 1,
            event = WearEventType.Chat,
            payload = payload,
          ),
        ).isNotEmpty(),
    )
  }

  private fun catalogModel(
    id: String,
    name: String,
    provider: String = "openai",
  ): JsonObject =
    buildJsonObject {
      put("id", id)
      put("name", name)
      put("provider", provider)
    }

  private fun controller(requestGateway: suspend (String, JsonObject) -> JsonElement): WearProxyController =
    WearProxyController(
      requestGateway = { method, params, _ -> requestGateway(method, params) },
      isGatewayConnected = { true },
      gatewayStatusText = { "Connected" },
    )

  private fun request(
    method: WearRpcMethod,
    params: JsonObject = buildJsonObject {},
  ): WearMessage.Request = WearMessage.Request(requestId = "req-1", method = method, params = params)
}
