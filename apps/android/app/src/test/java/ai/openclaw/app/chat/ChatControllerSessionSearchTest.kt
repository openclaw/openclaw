package ai.openclaw.app.chat

import ai.openclaw.app.ui.SessionFilter
import ai.openclaw.app.ui.resolveSessionBrowserEntries
import ai.openclaw.app.ui.sidebarSessionPresentation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerSessionSearchTest {
  private val json = Json { ignoreUnknownKeys = true }

  private fun TestScope.newController(gateway: ScriptedGateway): ChatController = ChatController(scope = this, commandOutbox = this.createChatCommandOutbox(), cacheScope = { ChatCacheScope("gateway-test", 1L) }, json = json, requestGateway = gateway::request)

  private fun sessionRowJson(
    key: String,
    updatedAt: Long,
    displayName: String? = null,
    autoLabel: String? = null,
    archived: Boolean = false,
  ) = buildJsonObject {
    put("key", JsonPrimitive(key))
    put("updatedAt", JsonPrimitive(updatedAt))
    if (displayName != null) put("displayName", JsonPrimitive(displayName))
    if (autoLabel != null) put("autoLabel", JsonPrimitive(autoLabel))
    if (archived) put("archived", JsonPrimitive(true))
  }

  private fun sessionsListJson(vararg rows: kotlinx.serialization.json.JsonObject): String = buildJsonObject { put("sessions", JsonArray(rows.toList())) }.toString()

  private fun paramField(
    paramsJson: String?,
    field: String,
  ): String? =
    paramsJson
      ?.let { json.parseToJsonElement(it).jsonObject[field] }
      ?.jsonPrimitive
      ?.content

  @Test
  fun filterSessionEntriesMatchesDisplayNameLabelCategoryKeyAndLocalTitle() {
    val sessions =
      listOf(
        ChatSessionEntry(key = "agent:main:topic-a", updatedAtMs = 2, displayName = "Trip planning"),
        ChatSessionEntry(key = "agent:main:topic-b", updatedAtMs = 1, displayName = "Groceries", category = "Team Planning"),
        ChatSessionEntry(key = "agent:main:trip-notes", updatedAtMs = 3, displayName = "Notes"),
        ChatSessionEntry(key = "agent:main:topic-c", updatedAtMs = 4, localFallbackTitle = "Device A"),
      )
    assertEquals(
      listOf("agent:main:topic-a", "agent:main:trip-notes"),
      filterSessionEntries(sessions, "TRIP").map { it.key },
    )
    assertEquals(listOf("agent:main:topic-b"), filterSessionEntries(sessions, "TEAM PLANNING").map { it.key })
    assertEquals(listOf("agent:main:topic-c"), filterSessionEntries(sessions, "  DEVICE A  ").map { it.key })
    assertEquals(sessions, filterSessionEntries(sessions, "  "))
  }

  @Test
  fun localDeviceTitleFollowsBindingAcrossSearchReconnectAndGatewayChanges() =
    runTest {
      val key = "agent:main:node-device"
      var cacheScope = ChatCacheScope("gateway-a", 1)
      var offline = false
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { params ->
        if (offline) error("offline")
        val query = paramField(params, "search")
        if (query == null || key.contains(query, ignoreCase = true)) {
          sessionsListJson(sessionRowJson(key, updatedAt = 1))
        } else {
          sessionsListJson()
        }
      }
      gateway.respondWith("chat.history", """{"sessionId":"device-session","messages":[]}""")
      val controller =
        backgroundScope.createChatController(
          requestGateway = gateway::request,
          requestGatewayForGateway = { _, method, params -> gateway.request(method, params) },
          cacheScope = { cacheScope },
        )
      controller.prepareMainSessionKey(key)
      controller.onGatewayConnected(MainSessionBinding(key, "Device A"))
      runCurrent()
      controller.refreshSessions()
      runCurrent()
      assertEquals(
        "Device A",
        controller.sessions.value
          .single()
          .localFallbackTitle,
      )
      val searched = requireNotNull(controller.fetchSessionList(search = "node-device", archived = false)).single()
      assertEquals("Device A", searched.localFallbackTitle)
      assertNull(searched.autoLabel)
      assertNull(searched.displayName)

      offline = true
      val offlineMatches = requireNotNull(controller.fetchSessionList(search = "  dEvIcE a  ", archived = false))
      assertEquals(listOf(key), offlineMatches.map { it.key })
      assertEquals("Device A", offlineMatches.single().localFallbackTitle)
      assertNull(offlineMatches.single().autoLabel)
      assertNull(offlineMatches.single().displayName)
      assertNull(controller.fetchSessionList(search = "Device A", archived = true))
      assertTrue(requireNotNull(controller.fetchSessionList(search = "Device B", archived = false)).isEmpty())
      assertEquals("Device A", requireNotNull(controller.fetchSessionList(search = "node-device", archived = false)).single().localFallbackTitle)
      controller.onGatewayConnected(MainSessionBinding(key, "Renamed device A"))
      assertEquals(
        "Renamed device A",
        controller.sessions.value
          .single()
          .localFallbackTitle,
      )
      runCurrent()
      assertEquals(listOf(key), requireNotNull(controller.fetchSessionList(search = "Renamed device A", archived = false)).map { it.key })

      controller.onGatewayScopeChanging()
      cacheScope = ChatCacheScope("gateway-b", 2)
      assertTrue(controller.sessions.value.isEmpty())
      offline = false
      assertNull(requireNotNull(controller.fetchSessionList(search = null, archived = false)).single().localFallbackTitle)
      controller.prepareMainSessionKey(key)
      controller.onGatewayConnected(MainSessionBinding(key, "Device B"))
      runCurrent()
      controller.refreshSessions()
      runCurrent()
      assertEquals(
        "Device B",
        controller.sessions.value
          .single()
          .localFallbackTitle,
      )
      assertEquals("Device B", requireNotNull(controller.fetchSessionList(search = null, archived = false)).single().localFallbackTitle)
      offline = true
      assertTrue(requireNotNull(controller.fetchSessionList(search = "Device A", archived = false)).isEmpty())
      assertEquals(listOf(key), requireNotNull(controller.fetchSessionList(search = "Device B", archived = false)).map { it.key })
    }

  @Test
  fun fetchSessionListSendsSearchAndArchivedParams() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { paramsJson ->
        val params = json.parseToJsonElement(paramsJson.orEmpty()).jsonObject
        if (params["archived"]?.jsonPrimitive?.content == "true") {
          sessionsListJson(sessionRowJson(key = "agent:main:old", updatedAt = 10, archived = true))
        } else {
          sessionsListJson(sessionRowJson(key = "agent:main:topic-a", updatedAt = 100))
        }
      }
      val controller = newController(gateway)

      val archivedRows = requireNotNull(controller.fetchSessionList(search = null, archived = true))
      assertEquals(listOf("agent:main:old"), archivedRows.map { it.key })
      assertTrue(archivedRows.single().archived == true)

      controller.fetchSessionList(search = "  trip  ", archived = false)
      val searchCall = gateway.calls.last { it.method == "sessions.list" }
      assertEquals("trip", paramField(searchCall.paramsJson, "search"))
      assertEquals("200", paramField(searchCall.paramsJson, "limit"))
    }

  @Test
  fun fetchSessionPageFollowsTheServerOffsetWithoutTouchingTheActiveRoster() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { params ->
        val row = """{"key":"agent:main:old","archived":true}"""
        when (paramField(params, "offset")) {
          null -> """{"sessions":[$row],"totalCount":9,"hasMore":true,"nextOffset":5}"""
          "5" -> """{"sessions":[$row],"totalCount":7}"""
          "6" -> """{"sessions":[$row],"totalCount":7}"""
          "7" -> """{"sessions":[$row],"hasMore":true,"nextOffset":7}"""
          else -> """{"sessions":[],"hasMore":true,"nextOffset":20}"""
        }
      }
      val controller = newController(gateway)
      val activeRows = controller.sessions.value

      suspend fun page(offset: Int?) = requireNotNull(controller.fetchSessionPage(search = " trip ", archived = true, offset = offset))

      val first = page(offset = null)
      assertEquals(listOf("main"), first.entries.map { it.ownerAgentId })
      assertEquals(5 to true, first.nextOffset to first.isTruncated)
      // Without explicit metadata the total and the requested offset decide.
      assertEquals(6 to true, page(offset = 5).let { it.nextOffset to it.isTruncated })
      assertEquals(null to false, page(offset = 6).let { it.nextOffset to it.isTruncated })
      // A cursor that cannot advance leaves the window incomplete instead of looping.
      assertEquals(null to true, page(offset = 7).let { it.nextOffset to it.isTruncated })
      assertEquals(null to true, page(offset = 8).let { it.nextOffset to it.isTruncated })

      val calls = gateway.calls.filter { it.method == "sessions.list" }.map { it.paramsJson }
      assertEquals(listOf(null, "5", "6", "7", "8"), calls.map { paramField(it, "offset") })
      assertTrue(calls.all { paramField(it, "limit") == "200" && paramField(it, "search") == "trip" && paramField(it, "archived") == "true" && paramField(it, "agentId") == "main" })
      assertEquals(activeRows, controller.sessions.value)
    }

  @Test
  fun archivedPagesInferTheNextOffsetOnlyWithoutPaginationFields() =
    runTest {
      val gateway = ScriptedGateway(json)
      val rows = (201..400).joinToString { """{"key":"agent:main:archived-$it","archived":true}""" }
      var pagination = ""
      gateway.respond("sessions.list") { """{"sessions":[$rows]$pagination}""" }
      val controller = newController(gateway)

      suspend fun cursor(fields: String): Pair<Int?, Boolean> {
        pagination = fields
        val page = requireNotNull(controller.fetchSessionPage(search = null, archived = true, offset = 200))
        assertEquals(200, page.entries.size)
        return page.nextOffset to page.isTruncated
      }

      assertEquals(null to true, cursor(""","totalCount":401,"hasMore":true,"nextOffset":null"""))
      assertEquals(null to true, cursor(""","hasMore":true,"nextOffset":null"""))
      assertEquals(null to true, cursor(""","totalCount":401,"nextOffset":null"""))
      assertEquals(null to true, cursor(""","totalCount":401,"hasMore":true"""))
      assertEquals(null to true, cursor(""","hasMore":true,"nextOffset":"later""""))
      assertEquals(null to false, cursor(""","totalCount":400,"hasMore":false,"nextOffset":null"""))
      assertEquals(400 to true, cursor(""","totalCount":401,"hasMore":true,"nextOffset":400"""))
      // Gateways that predate both fields report only the total.
      assertEquals(400 to true, cursor(""","totalCount":401"""))
      assertEquals(null to false, cursor(""","totalCount":400"""))
    }

  @Test
  fun activePagesInferTheNextOffsetWhenTheCursorIsMissing() =
    runTest {
      val gateway = ScriptedGateway(json)
      val rows = (201..400).joinToString { """{"key":"agent:main:active-$it"}""" }
      var pagination = ""
      gateway.respond("sessions.list") { """{"sessions":[$rows]$pagination}""" }
      val controller = newController(gateway)

      suspend fun cursor(fields: String): Pair<Int?, Boolean> {
        pagination = fields
        val page = requireNotNull(controller.fetchSessionPage(search = null, archived = false, offset = 200))
        assertEquals(200, page.entries.size)
        return page.nextOffset to page.isTruncated
      }

      assertEquals(400 to true, cursor(""","hasMore":true"""))
      assertEquals(400 to true, cursor(""","hasMore":true,"nextOffset":null"""))
      assertEquals(400 to true, cursor(""","totalCount":401"""))
      assertEquals(350 to true, cursor(""","hasMore":true,"nextOffset":350"""))
      assertEquals(null to true, cursor(""","hasMore":true,"nextOffset":200"""))
      assertEquals(null to false, cursor(""","hasMore":false"""))
    }

  @Test
  fun failedContinuationNeverFallsBackToCachedRows() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { params ->
        if (paramField(params, "offset") != null) error("offline")
        sessionsListJson(sessionRowJson(key = "agent:main:topic-a", updatedAt = 1))
      }
      val controller = newController(gateway)
      controller.refreshSessions()
      advanceUntilIdle()

      assertNull(controller.fetchSessionPage(search = null, archived = true, offset = 200))
      assertNull(controller.fetchSessionPage(search = null, archived = false, offset = 200))
      assertEquals(listOf("agent:main:topic-a"), controller.sessions.value.map { it.key })
    }

  @Test
  fun sessionNavigationUsesGatewayProvenanceWithoutChangingPins() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "sessions.list",
        """{"sessions":[
          {"key":"agent:main:dashboard:work","pinned":true,"isBackground":true,"createdActor":{"type":"human"},"createdVia":"run","label":"Cron maintenance"},
          {"key":"agent:main:dashboard:spawned","pinned":true,"spawnedBy":"agent:main:main","createdVia":"spawn"},
          {"key":"agent:main:cron:daily","pinned":true,"createdActor":{"type":"human"},"label":"Daily planning"},
          {"key":"cron:legacy","pinned":true},
          {"key":"agent:main:system-probe","pinned":true,"createdActor":{"type":"system"},"label":"Named probe"},
          {"key":"agent:main:unnamed-run","pinned":true,"createdVia":"run","derivedTitle":"Generated title","autoLabel":"Device name"},
          {"key":"agent:main:unnamed-internal","pinned":true,"createdVia":"internal","label":"  "},
          {"key":"agent:main:human-run","pinned":true,"createdVia":"run","createdActor":{"type":"human"}},
          {"key":"agent:main:named-run","pinned":true,"createdVia":"run","label":"Batch work"},
          {"key":"agent:main:display-name","pinned":true,"createdVia":"internal","displayName":"Investigation"},
          {"key":"agent:main:subject","pinned":true,"createdVia":"internal","subject":"Incident"},
          {"key":"agent:main:legacy","pinned":true},
          {"key":"agent:main:hook:work","pinned":true,"classification":"hook","isBackground":true},
          {"key":"agent:main:dashboard:archived","pinned":true,"archived":true},
          {"key":"agent:main:dashboard:current","pinned":false}
        ]}""",
      )
      val controller = newController(gateway)
      val rows = requireNotNull(controller.fetchSessionList(search = null, archived = false))
      val expectedPinned =
        setOf(
          "agent:main:dashboard:work",
          "agent:main:dashboard:spawned",
          "agent:main:human-run",
          "agent:main:named-run",
          "agent:main:display-name",
          "agent:main:subject",
          "agent:main:legacy",
          "agent:main:hook:work",
        )

      assertEquals(
        expectedPinned,
        sidebarSessionPresentation(rows, knownGroups = emptyList()).pinned.map { it.key }.toSet(),
      )
      assertEquals(
        expectedPinned + "agent:main:dashboard:current",
        resolveSessionBrowserEntries(rows, "agent:main:dashboard:current", SessionFilter.Recent, recentFirst = true).map { it.key }.toSet(),
      )
      val automationKeys =
        setOf("agent:main:cron:daily", "cron:legacy", "agent:main:system-probe", "agent:main:unnamed-run", "agent:main:unnamed-internal")
      assertEquals(
        automationKeys,
        resolveSessionBrowserEntries(rows, "agent:main:dashboard:current", SessionFilter.Automations, recentFirst = true).map { it.key }.toSet(),
      )
      assertEquals(
        automationKeys - "agent:main:system-probe",
        resolveSessionBrowserEntries(
          rows.map { if (it.key == "agent:main:system-probe") it.copy(archived = true) else it },
          "agent:main:system-probe",
          SessionFilter.Automations,
          recentFirst = true,
        ).map { it.key }.toSet(),
      )
      for (selectedKey in listOf("agent:main:cron:daily", "agent:main:system-probe", "agent:main:dashboard:archived")) {
        assertEquals(
          expectedPinned + selectedKey,
          sidebarSessionPresentation(rows, knownGroups = emptyList(), currentSessionKey = selectedKey).pinned.map { it.key }.toSet(),
        )
        assertEquals(
          expectedPinned + selectedKey + "agent:main:dashboard:current",
          resolveSessionBrowserEntries(rows, selectedKey, SessionFilter.Recent, recentFirst = true).map { it.key }.toSet(),
        )
        assertEquals(
          listOf(selectedKey),
          resolveSessionBrowserEntries(rows, selectedKey, SessionFilter.Current, recentFirst = true).map { it.key },
        )
        assertEquals(
          automationKeys,
          resolveSessionBrowserEntries(rows, selectedKey, SessionFilter.Automations, recentFirst = true).map { it.key }.toSet(),
        )
      }
      assertEquals(
        listOf("agent:main:dashboard:archived"),
        resolveSessionBrowserEntries(rows, "agent:main:cron:daily", SessionFilter.Archived, recentFirst = true).map { it.key },
      )

      controller.refreshSessions()
      advanceUntilIdle()
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"agent:main:system-probe","updatedAt":200}}""",
      )
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"agent:main:subject","subject":null}}""",
      )
      assertEquals(
        expectedPinned - "agent:main:subject",
        sidebarSessionPresentation(controller.sessions.value, knownGroups = emptyList()).pinned.map { it.key }.toSet(),
      )
      assertEquals(14, rows.count { it.pinned == true })
      assertEquals(14, controller.sessions.value.count { it.pinned == true })
      assertTrue(gateway.calls.all { it.method == "sessions.list" })
    }

  @Test
  fun fetchSessionListPreservesGatewayClassificationFacts() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") {
        buildJsonObject {
          put(
            "sessions",
            JsonArray(
              listOf(
                buildJsonObject {
                  put("key", JsonPrimitive("agent:main:telegram:main:direct:491234567890"))
                  put("updatedAt", JsonPrimitive(100))
                  put("agentId", JsonPrimitive("main"))
                  put("classification", JsonPrimitive("direct"))
                  put("accountId", JsonPrimitive("main"))
                  put("peerKind", JsonPrimitive("direct"))
                  put("isMain", JsonPrimitive(false))
                  put("isBackground", JsonPrimitive(false))
                },
              ),
            ),
          )
        }.toString()
      }
      val controller = newController(gateway)

      val row = requireNotNull(controller.fetchSessionList(search = null, archived = false)).single()
      assertEquals("main", row.ownerAgentId)
      assertEquals("direct", row.classification)
      assertEquals("main", row.accountId)
      assertEquals("direct", row.peerKind)
      assertEquals(false, row.isMain)
      assertEquals(false, row.isBackground)
    }

  @Test
  fun pagedSessionRefreshKeepsActiveSettingsAndItsQueryLimit() =
    runTest {
      val activeKey = "agent:main:older"
      val gateway = ScriptedGateway(json)
      gateway.respondWith(
        "chat.history",
        """{"sessionId":"older-id","messages":[],"sessionInfo":{"key":"$activeKey","modelProvider":"openai","model":"reasoner"}}""",
      )
      gateway.respond("sessions.list") { params ->
        val limit = requireNotNull(paramField(params, "limit")).toInt()
        val rows = (1..limit).map { sessionRowJson("agent:main:recent-$it", updatedAt = 500L - it) }
        buildJsonObject {
          put("sessions", JsonArray(rows))
          put("totalCount", JsonPrimitive(500))
          put("hasMore", JsonPrimitive(true))
        }.toString()
      }
      val controller = newController(gateway)
      controller.load(activeKey)
      advanceUntilIdle()
      assertEquals("openai/reasoner", controller.selectedModelRef.value)

      // Lifecycle snapshots intentionally omit catalog-backed model fields.
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"$activeKey","agentId":"main","phase":"start","runId":"remote-run","session":{"key":"$activeKey","sessionId":"older-id","hasActiveRun":true,"activeRunIds":["remote-run"],"permissionMode":null,"permissionModePending":false}}""",
      )
      assertEquals("openai/reasoner", controller.selectedModelRef.value)

      controller.refreshSessions(limit = 2)
      advanceUntilIdle()
      repeat(2) {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"agent:main:roster-invalidated","agentId":"main"}""",
        )
        advanceUntilIdle()
        assertEquals("2", paramField(gateway.calls.last { it.method == "sessions.list" }.paramsJson, "limit"))
        assertEquals("openai/reasoner", controller.selectedModelRef.value)
      }
    }

  @Test
  fun fetchSessionListFallsBackToLocalFilterWhenOffline() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { paramsJson ->
        val params = json.parseToJsonElement(paramsJson.orEmpty()).jsonObject
        if ("search" in params || "archived" in params) error("offline")
        sessionsListJson(
          sessionRowJson(key = "agent:main:topic-a", updatedAt = 2, displayName = "Trip planning"),
          sessionRowJson(key = "agent:main:topic-b", updatedAt = 1, displayName = "Groceries"),
          sessionRowJson(key = "agent:main:topic-c", updatedAt = 3, autoLabel = "Remote device"),
        )
      }
      val controller = newController(gateway)
      controller.refreshSessions()
      advanceUntilIdle()

      val filtered = requireNotNull(controller.fetchSessionList(search = "trip", archived = false))
      assertEquals(listOf("agent:main:topic-a"), filtered.map { it.key })
      val automaticallyNamed = requireNotNull(controller.fetchSessionList(search = "REMOTE DEVICE", archived = false))
      assertEquals(listOf("agent:main:topic-c"), automaticallyNamed.map { it.key })
      assertNull(automaticallyNamed.single().displayName)
      // Archived rows exist only server-side; offline is not an authoritative empty result.
      assertNull(controller.fetchSessionList(search = null, archived = true))
    }

  @Test
  fun fetchSessionListDoesNotGuessMainWhileDefaultOwnerIsUnknown() =
    runTest {
      val gateway = ScriptedGateway(json)
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = gateway::request,
          currentDefaultAgentId = { null },
        )

      assertTrue(requireNotNull(controller.fetchSessionList(search = "trip", archived = false)).isEmpty())
      assertNull(controller.fetchSessionList(search = null, archived = true))
      assertTrue(gateway.calls.isEmpty())
    }

  @Test
  fun fetchSessionListRethrowsCancellationInsteadOfFallingBack() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { _ -> throw CancellationException("superseded") }
      val controller = newController(gateway)

      try {
        controller.fetchSessionList(search = "trip", archived = false)
        fail("expected CancellationException to propagate")
      } catch (_: CancellationException) {
        // A superseded search must cancel, not repaint stale fallback rows.
      }
    }

  @Test
  fun fetchSessionListDropsALateAnswerAcrossEachOwnershipBoundary() =
    runTest {
      for (change in listOf("agent", "gateway", "reconnect", "operator hello")) {
        var defaultAgentId = "agent-a"
        var cacheScope = ChatCacheScope("gateway-a", 1)
        var operatorEpoch = 1L
        val response = CompletableDeferred<String>()
        val gateway = ScriptedGateway(json)
        gateway.respond("sessions.list") { response.await() }
        val controller =
          ChatController(
            scope = this,
            commandOutbox = createChatCommandOutbox(),
            json = json,
            requestGateway = gateway::request,
            cacheScope = { cacheScope },
            currentDefaultAgentId = { defaultAgentId },
            currentGatewayCatalogRevision = { operatorEpoch },
          )
        val pending = async { controller.fetchSessionPage(search = "trip", archived = true, offset = 200) }
        runCurrent()
        assertEquals(1, gateway.callCount("sessions.list"))
        when (change) {
          "agent" -> defaultAgentId = "agent-b"
          "gateway" -> cacheScope = cacheScope.copy(gatewayId = "gateway-b")
          "reconnect" -> cacheScope = cacheScope.copy(connectionGeneration = 2)
          "operator hello" -> operatorEpoch++
        }
        response.complete(sessionsListJson(sessionRowJson("agent:agent-a:old", updatedAt = 10, archived = true)))
        assertNull(change, pending.await())
      }
    }

  @Test
  fun fetchSessionSelectionCandidatesQueriesRequestedOwnerWithoutChangingVisibleOwner() =
    runTest {
      val cacheScope = ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1)
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") {
        sessionsListJson(sessionRowJson(key = "agent:scout:topic", updatedAt = 100))
      }
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = gateway::request,
          cacheScope = { cacheScope },
        )

      val candidates = controller.fetchSessionSelectionCandidates("scout").orEmpty()

      assertEquals(listOf("agent:scout:topic"), candidates.map { it.key })
      assertEquals(listOf("scout"), candidates.map { it.ownerAgentId })
      assertEquals("scout", paramField(gateway.calls.single().paramsJson, "agentId"))
      assertEquals("main", controller.sessionKey.value)
    }

  @Test
  fun fetchSessionSelectionCandidatesDropsLateResponseAfterGatewaySwitch() =
    runTest {
      var cacheScope = ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1)
      val requestStarted = CompletableDeferred<Unit>()
      val releaseResponse = CompletableDeferred<String>()
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") {
        requestStarted.complete(Unit)
        releaseResponse.await()
      }
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = gateway::request,
          cacheScope = { cacheScope },
        )

      val pending = async { controller.fetchSessionSelectionCandidates("scout") }
      runCurrent()
      requestStarted.await()
      cacheScope = ChatCacheScope(gatewayId = "gateway-b", connectionGeneration = 2)
      releaseResponse.complete(sessionsListJson(sessionRowJson(key = "agent:scout:old", updatedAt = 10)))

      assertNull(pending.await())
    }

  @Test
  fun rememberedUnscopedSelectionUsesCapturedOwnerOutsideRecentPage() =
    runTest {
      val owner = ChatAgentSessionSelectionOwner("gateway-a", "scout")
      val gateway = ScriptedGateway(json)
      gateway.respond("chat.history") { params ->
        val key = requireNotNull(paramField(params, "sessionKey"))
        val agentId = requireNotNull(paramField(params, "agentId"))
        """{"sessionId":"$agentId-session","messages":[],"sessionInfo":{"key":"$key","sessionId":"$agentId-session","agentId":"$agentId","archived":false}}"""
      }
      gateway.respondWith("sessions.list", sessionsListJson(sessionRowJson("agent:scout:newer", updatedAt = 100)))
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = gateway::request,
          cacheScope = { ChatCacheScope("gateway-a", 1) },
        )
      controller.switchSession("global", "scout")
      runCurrent()
      assertEquals("scout-session", controller.sessionId.value)
      controller.switchSession("agent:writer:other", "writer", rememberSelection = false)
      runCurrent()
      val historyCalls = gateway.calls.count { it.method == "chat.history" }

      val selection = requireNotNull(controller.resolveSessionSelection(owner, "agent:scout:main"))

      assertEquals("global", selection.targetSessionKey)
      assertEquals("agent:writer:other", controller.sessionKey.value)
      assertEquals("writer", controller.sessionOwnerAgentId.value)
      val lookup =
        gateway.calls
          .filter { it.method == "chat.history" }
          .drop(historyCalls)
          .single()
      assertEquals("global", paramField(lookup.paramsJson, "sessionKey"))
      assertEquals("scout", paramField(lookup.paramsJson, "agentId"))
      assertEquals("1", paramField(lookup.paramsJson, "limit"))

      controller.restoreSessionSelection(owner, selection, "agent:scout:main")
      runCurrent()
      assertEquals("global", controller.sessionKey.value)
      assertEquals("scout", controller.sessionOwnerAgentId.value)
      assertEquals("scout-session", controller.sessionId.value)
    }

  @Test
  fun rememberedSelectionRejectsArchiveHistoryPredatingObservedSuccessor() =
    runTest {
      val chosenKey = "agent:scout:chosen"
      val mainKey = "agent:scout:main"
      val owner = ChatAgentSessionSelectionOwner("gateway-a", "scout")
      val scope = ChatCacheScope("gateway-a", 1)
      var sessionId = "session-before"
      val descriptionStarted = CompletableDeferred<Unit>()
      val releaseDescription = CompletableDeferred<Unit>()
      var lookupArchived = true
      val gateway = ScriptedGateway(json)
      gateway.respond("chat.history") { params ->
        if (paramField(params, "limit") == "1") {
          assertEquals(chosenKey, paramField(params, "sessionKey"))
          assertEquals("scout", paramField(params, "agentId"))
          val response = """{"sessionId":"$sessionId","messages":[],"sessionInfo":{"key":"$chosenKey","sessionId":"$sessionId","agentId":"scout","archived":$lookupArchived}}"""
          descriptionStarted.complete(Unit)
          releaseDescription.await()
          response
        } else {
          historyResponse(sessionId, listOf(ReplayHistoryMessage("user", sessionId, 1)))
        }
      }
      gateway.respondWith("sessions.list", sessionsListJson(sessionRowJson("agent:scout:newer", updatedAt = 100)))
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = gateway::request,
          cacheScope = { scope },
        )
      controller.switchSession(chosenKey, "scout")
      runCurrent()
      assertEquals("session-before", controller.sessionId.value)
      val selectionGeneration = controller.selectionGeneration.value
      val selection = async { controller.resolveSessionSelection(owner, mainKey) }
      try {
        runCurrent()
        descriptionStarted.await()
        sessionId = "session-successor"
        controller.refresh()
        runCurrent()
        assertEquals(sessionId, controller.sessionId.value)
        assertEquals(selectionGeneration, controller.selectionGeneration.value)

        releaseDescription.complete(Unit)
        controller.restoreSessionSelection(owner, requireNotNull(selection.await()), mainKey)
        assertEquals("An older archive lookup must not replace live successor history", chosenKey, controller.sessionKey.value)

        // The rejected result must not silently retire the remembered intent either.
        controller.switchSession("agent:writer:other", "writer", rememberSelection = false)
        runCurrent()
        lookupArchived = false
        val next = requireNotNull(controller.resolveSessionSelection(owner, mainKey))
        controller.restoreSessionSelection(owner, next, mainKey)
        runCurrent()
        assertEquals(chosenKey, controller.sessionKey.value)
        assertEquals("session-successor", controller.sessionId.value)
      } finally {
        releaseDescription.complete(Unit)
      }
    }

  @Test
  fun fetchSessionSelectionCandidatesRethrowsCancellation() =
    runTest {
      val gateway = ScriptedGateway(json)
      gateway.respond("sessions.list") { throw CancellationException("superseded") }
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = gateway::request,
          cacheScope = { ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1) },
        )

      try {
        controller.fetchSessionSelectionCandidates("scout")
        fail("expected CancellationException to propagate")
      } catch (_: CancellationException) {
        // A superseded owner lookup must cancel instead of restoring stale state.
      }
    }
}
