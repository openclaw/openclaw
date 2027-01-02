package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.ui.folderPatch
import ai.openclaw.app.ui.placement
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerCommandControlsTest {
  private val json = chatControllerTestJson

  @Test
  fun parseChatCommandsKeepsTextAliasesAndArgumentFlag() {
    val commands =
      parseChatCommands(
        json
          .parseToJsonElement(
            """
            {
              "commands": [
                {
                  "name": "new",
                  "description": "Start a fresh chat",
                  "category": "session",
                  "textAliases": ["/new", "/reset"],
                  "acceptsArgs": false
                },
                {
                  "name": "/model",
                  "description": "Switch models",
                  "category": "options",
                  "textAliases": ["model", "/model"],
                  "acceptsArgs": true
                }
              ]
            }
            """.trimIndent(),
          ).jsonObject,
      )

    assertEquals(2, commands.size)
    assertEquals("new", commands[0].name)
    assertEquals(listOf("/new", "/reset"), commands[0].textAliases)
    assertEquals(false, commands[0].acceptsArgs)
    assertEquals("model", commands[1].name)
    assertEquals(listOf("/model"), commands[1].textAliases)
    assertEquals(true, commands[1].acceptsArgs)
  }

  @Test
  fun healthEventRefreshesCommandsAfterReconnect() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.metadata", commandResponse("model", "Switch models", acceptsArgs = true))
        }

      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(
        listOf("/model"),
        controller.commands.value
          .single()
          .textAliases,
      )

      controller.onDisconnected("gateway closed")
      assertEquals(emptyList<ChatCommandEntry>(), controller.commands.value)

      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(
        listOf("/model"),
        controller.commands.value
          .single()
          .textAliases,
      )
      assertEquals(2, requests.count { it.first == "chat.metadata" })
    }

  @Test
  fun commandListScopesToActiveAgentAndRefreshesAfterAgentSwitch() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.metadata") { paramsJson ->
            if (paramsJson.orEmpty().contains("\"agentId\":\"ops\"")) {
              commandResponse("ops", "Ops command")
            } else {
              commandResponse("main", "Main command")
            }
          }
          respond("chat.history", """{"sessionId":"loaded-session","messages":[]}""")
          respond("health", "{}")
        }

      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(
        listOf("/main"),
        controller.commands.value
          .single()
          .textAliases,
      )

      controller.switchSession("agent:ops:dashboard:parent")
      advanceUntilIdle()
      assertEquals(
        listOf("/ops"),
        controller.commands.value
          .single()
          .textAliases,
      )

      val commandRequests = requests.filter { it.first == "chat.metadata" }
      assertTrue(commandRequests.any { it.second.orEmpty().contains("\"agentId\":\"main\"") })
      assertTrue(commandRequests.any { it.second.orEmpty().contains("\"agentId\":\"ops\"") })
    }

  @Test
  fun delayedCommandListFromPreviousGatewayCannotReplaceCurrentCommands() =
    runTest {
      var cacheScope = ChatCacheScope(gatewayId = "gateway-a", connectionGeneration = 1)
      val gatewayAResponse = CompletableDeferred<String>()
      val controller =
        createChatController(
          requestGatewayForGateway = { gatewayId, method, _ ->
            require(method == "chat.metadata" || method == "models.list")
            if (method == "models.list") {
              """{"models":[]}"""
            } else if (gatewayId == "gateway-a") {
              gatewayAResponse.await()
            } else {
              commandResponse("gateway-b")
            }
          },
          cacheScope = { cacheScope },
        ) { _, _ -> error("gateway-bound request expected") }

      controller.refreshCommands()
      runCurrent()
      cacheScope = ChatCacheScope(gatewayId = "gateway-b", connectionGeneration = 2)
      controller.onGatewayScopeChanging()
      controller.refreshCommands()
      runCurrent()
      assertEquals(
        "gateway-b",
        controller.commands.value
          .single()
          .name,
      )

      gatewayAResponse.complete(commandResponse("gateway-a"))
      advanceUntilIdle()

      assertEquals(
        "gateway-b",
        controller.commands.value
          .single()
          .name,
      )
    }

  @Test
  fun startNewChatCreatesUnnamedWriteScopedSessionAndReloadsHistory() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
          respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      advanceUntilIdle()

      assertTrue(controller.startNewChatAwait())

      val create = requests.first { it.first == "sessions.create" }
      assertTrue(create.second.orEmpty().contains("\"agentId\":\"main\""))
      assertTrue(create.second.orEmpty().contains("\"parentSessionKey\":\"main\""))
      assertTrue(create.second.orEmpty().contains("\"emitCommandHooks\":true"))
      assertTrue(create.second.orEmpty().contains("\"succeedsParent\":false"))
      assertTrue(create.second.orEmpty().contains("\"sidebarRoot\":true"))
      assertFalse(create.second.orEmpty().contains("\"label\""))
      assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
      assertEquals("fresh-session", controller.sessionId.value)
      assertTrue(controller.takeNewChatFocus(controller.selectionGeneration.value))
      assertFalse(controller.takeNewChatFocus(controller.selectionGeneration.value))
      assertTrue(requests.any { it.first == "chat.history" })
      assertTrue(requests.any { it.first == "sessions.list" })
    }

  @Test
  fun lockedParentRejectsGenericForkAndWorktreeChats() =
    runTest {
      for (action in listOf("fork", "worktree")) {
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.create", """{"key":"agent:main:dashboard:child"}""")
            respond(
              "chat.history",
              """{"sessionId":"locked-parent","messages":[],"sessionInfo":{"key":"main","agentId":"main","sessionId":"locked-parent","modelSelectionLocked":true,"agentRuntime":{"id":"codex","source":"session"}}}""",
            )
            respond("sessions.list", """{"sessions":[]}""")
          }
        controller.load("main")
        runCurrent()

        val accepted =
          if (action == "fork") {
            controller.forkSession("main", ownerAgentId = "main") != null
          } else {
            controller.startNewChatAwait(worktree = action == "worktree")
          }

        assertFalse("$action must not create a child of a locked parent", accepted)
        assertTrue(requests.none { it.first == "sessions.create" })
        assertTrue("The rejected action needs a visible explanation", !controller.errorText.value.isNullOrBlank())
        assertEquals("main", controller.sessionKey.value)
      }
    }

  @Test
  fun parentActionsRecheckLockBeforeTransportEnqueue() =
    runTest {
      for (fork in listOf(false, true)) {
        val transportStarted = CompletableDeferred<Unit>()
        val releaseTransport = CompletableDeferred<Unit>()
        val creates = mutableListOf<String?>()

        suspend fun request(
          method: String,
          paramsJson: String?,
          withEnqueue: (() -> Unit) -> Unit = { it() },
        ): String {
          if (method == "sessions.create") {
            transportStarted.complete(Unit)
            releaseTransport.await()
          }
          withEnqueue { if (method == "sessions.create") creates += paramsJson }
          return when (method) {
            "sessions.create" -> {
              """{"key":"agent:main:dashboard:child"}"""
            }

            "chat.history" -> {
              """{"sessionId":"lineage-parent","messages":[],"sessionInfo":{"key":"main","agentId":"main","sessionId":"lineage-parent","modelSelectionLocked":false}}"""
            }

            "sessions.list" -> {
              """{"sessions":[]}"""
            }

            else -> {
              emptyChatGatewayResponse(method)
            }
          }
        }

        val controller =
          createChatController(
            captureRequestLease = {
              GatewaySession.RequestLease(endpointStableId = "") { method, paramsJson, _, withEnqueue ->
                request(method, paramsJson, withEnqueue)
              }
            },
          ) { method, paramsJson -> request(method, paramsJson) }
        controller.load("main")
        runCurrent()
        val pending =
          async {
            if (fork) {
              controller.forkSession("main", ownerAgentId = "main") != null
            } else {
              controller.startNewChatAwait(worktree = true)
            }
          }

        try {
          transportStarted.await()
          controller.handleGatewayEvent(
            "sessions.changed",
            """{"sessionKey":"main","agentId":"main","phase":"message","session":{"key":"main","modelSelectionLocked":true,"agentRuntime":{"id":"codex","source":"session"}}}""",
          )
        } finally {
          releaseTransport.complete(Unit)
        }

        assertFalse("A newly locked parent must reject fork=$fork before enqueue", pending.await())
        assertTrue("No child-create request may reach the transport", creates.isEmpty())
        assertEquals("main", controller.sessionKey.value)
      }
    }

  @Test
  fun startNewChatRetriesWithoutFieldsOlderGatewayLacks() =
    runTest {
      for ((unsupported, dropped) in listOf(
        setOf("succeedsParent", "sidebarRoot") to
          setOf("succeedsParent", "parentSessionKey", "emitCommandHooks", "sidebarRoot"),
        setOf("sidebarRoot") to setOf("sidebarRoot"),
      )) {
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.create") { paramsJson ->
              val firstUnsupported =
                json
                  .parseToJsonElement(paramsJson.orEmpty())
                  .jsonObject.keys
                  .firstOrNull { it in unsupported }
              if (firstUnsupported != null) {
                throw GatewayRequestRejected(
                  ErrorShape(
                    code = "INVALID_REQUEST",
                    message = "invalid sessions.create params: at root: unexpected property '$firstUnsupported'",
                  ),
                )
              }
              """{"ok":true,"key":"agent:main:dashboard:fresh"}"""
            }
            respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
            respond("health", "{}")
            respond("sessions.list", """{"sessions":[]}""")
          }
        controller.handleGatewayEvent("health", null)
        controller.load("main")
        advanceUntilIdle()

        assertTrue(controller.startNewChatAwait())

        val creates =
          requests
            .filter { it.first == "sessions.create" }
            .map { json.parseToJsonElement(it.second.orEmpty()).jsonObject }
        assertEquals(2, creates.size)
        assertEquals(setOf("agentId", "parentSessionKey", "emitCommandHooks", "succeedsParent", "sidebarRoot"), creates[0].keys)
        assertEquals(JsonPrimitive("main"), creates[0]["agentId"])
        assertEquals(creates[0].filterKeys { it !in dropped }, creates[1].toMap())
        assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
      }
    }

  @Test
  fun newSessionCreatesRootSessionFromLockedParentForSelectedAgent() =
    runTest {
      for (catalogId in listOf(null, "codex")) {
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
            respond(
              "chat.history",
              """{"sessionId":"locked-session","messages":[],"sessionInfo":{"key":"main","agentId":"main","sessionId":"locked-session","modelSelectionLocked":true,"agentRuntime":{"id":"codex","source":"session"}}}""",
            )
            respond("health", "{}")
            respond("sessions.list", """{"sessions":[]}""")
          }
        controller.handleGatewayEvent("health", null)
        controller.load("main")
        advanceUntilIdle()

        assertTrue("New session must work with catalog=$catalogId", controller.startNewChatAwait(catalogId = catalogId))

        val create = json.parseToJsonElement(requests.single { it.first == "sessions.create" }.second.orEmpty()).jsonObject
        assertEquals(setOfNotNull("agentId", catalogId?.let { "catalogId" }), create.keys)
        assertEquals(JsonPrimitive("main"), create["agentId"])
        assertEquals(catalogId?.let(::JsonPrimitive), create["catalogId"])
        assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
        assertEquals(null, controller.errorText.value)
      }
    }

  @Test
  fun startNewChatInWorktreeIncludesWorktreeFlag() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:worktree"}""")
          respond("chat.history", """{"sessionId":"worktree-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      advanceUntilIdle()

      assertTrue(controller.startNewChatAwait(worktree = true))

      val create = requests.first { it.first == "sessions.create" }
      assertTrue(create.second.orEmpty().contains("\"worktree\":true"))
      assertFalse(create.second.orEmpty().contains("sidebarRoot"))
    }

  @Test
  fun sessionMutationsSendGatewayContractsAndRefresh() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list", """{"sessions":[]}""")
          respond("sessions.delete", """{"deleted":true}""")
        }

      controller.patchSession(
        ChatSessionPatch(
          key = "main",
          ownerAgentId = "owner-a",
          expectedSessionId = "session-main",
          expectedSidebarParentKey = "agent:main:project",
          clearLabel = true,
          clearCategory = true,
          sidebarRoot = true,
          archived = false,
          unread = true,
        ),
      )
      controller.patchSession(
        ChatSessionPatch(key = "main", category = "Work", expectedSidebarParentKey = "agent:main:project", expectedCategory = "Home"),
      )
      controller.patchSession(
        ChatSessionPatch(key = "main", category = "Work", sidebarRoot = true, expectedSessionId = "session-main", expectedSidebarParentHiddenAt = 42),
      )
      controller.patchSession(ChatSessionPatch(key = "main", category = "Work", expectedSessionId = "session-main", expectedCategory = "Home"))
      controller.deleteSession("main", ownerAgentId = "main")

      val hiddenRegroup = requests.last { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(hiddenRegroup.contains("\"expectedCategory\":\"Home\""))
      assertFalse(hiddenRegroup.contains("expectedSidebarParentKey"))

      val hidden = requests.filter { it.first == "sessions.patch" }[2].second.orEmpty()
      assertTrue(hidden.contains("\"expectedSidebarParentKey\":{\"hiddenAt\":42}"))
      assertTrue(hidden.contains("\"expectedCategory\":null"))

      val regroup = requests.filter { it.first == "sessions.patch" }[1].second.orEmpty()
      assertTrue(regroup.contains("\"category\":\"Work\""))
      assertTrue(regroup.contains("\"expectedCategory\":\"Home\""))
      assertFalse(regroup.contains("sidebarRoot"))

      val patch = requests.first { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(patch.contains("\"key\":\"main\""))
      assertTrue(patch.contains("\"agentId\":\"owner-a\""))
      assertTrue(patch.contains("\"expectedSessionId\":\"session-main\""))
      assertTrue(patch.contains("\"label\":null"))
      assertTrue(patch.contains("\"category\":null"))
      assertTrue(patch.contains("\"sidebarRoot\":true"))
      assertTrue(patch.contains("\"expectedSidebarParentKey\":\"agent:main:project\""))
      assertTrue(patch.contains("\"expectedCategory\":null"))
      assertFalse(patch.contains("\"pinned\""))
      assertTrue(patch.contains("\"archived\":false"))
      assertTrue(patch.contains("\"unread\":true"))

      val delete = requests.first { it.first == "sessions.delete" }.second.orEmpty()
      assertTrue(delete.contains("\"key\":\"main\""))
      assertTrue(delete.contains("\"deleteTranscript\":true"))
      assertEquals(5, requests.count { it.first == "sessions.list" })
    }

  @Test
  fun groupingAFiledChatPromotesItOnlyWhenTheGatewayRequiresIt() =
    runTest {
      val placementRefusal = "Chat placement changed. Refresh before moving it to a group."
      val movedRefusal = "Session agent:main:tiles changed before patch. Retry."
      var refusals = emptyList<String?>()
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list", """{"sessions":[]}""")
          respond("sessions.patch") {
            val refusal = refusals.first()
            refusals = refusals.drop(1)
            if (refusal != null) throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", refusal))
            "{}"
          }
        }
      val filed =
        ChatSessionPatch(
          key = "agent:main:tiles",
          category = "Work",
          expectedSessionId = "session-tiles",
          expectedSidebarParentKey = "agent:main:kitchen",
        )
      val hidden = filed.copy(expectedSidebarParentKey = null, expectedSidebarParentHiddenAt = 42)

      suspend fun send(
        patch: ChatSessionPatch,
        vararg answers: String?,
      ): Triple<Boolean, List<JsonObject>, List<String>> {
        refusals = answers.toList()
        requests.clear()
        val reported = mutableListOf<String>()
        val saved = controller.patchSession(patch) { reported += it.message }
        assertEquals(emptyList<String?>(), refusals)
        return Triple(saved, requests.filter { it.first == "sessions.patch" }.map { json.parseToJsonElement(it.second!!).jsonObject }, reported)
      }

      for (patch in listOf(filed, hidden)) {
        val (kept, direct) = send(patch, null)
        assertTrue(kept)
        assertFalse("sidebarRoot" in direct.single())

        val (promoted, sent, reported) = send(patch, placementRefusal, null)
        assertTrue(promoted)
        assertEquals(JsonObject(direct.single() + ("sidebarRoot" to JsonPrimitive(true))), sent.last())
        assertEquals(emptyList<String>(), reported)
      }

      assertEquals(listOf(movedRefusal), send(filed, placementRefusal, movedRefusal).third)
      assertEquals(listOf(movedRefusal), send(filed, movedRefusal).third)
      assertEquals(listOf(placementRefusal), send(filed.copy(expectedCategory = "Home"), placementRefusal).third)
    }

  @Test
  fun sessionColorCanBeSetAndClearedWithoutOtherChanges() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list", """{"sessions":[]}""")
        }

      assertTrue(controller.patchSession(ChatSessionPatch(key = "main", ownerAgentId = "owner-a", color = "purple")))
      assertTrue(controller.patchSession(ChatSessionPatch(key = "main", ownerAgentId = "owner-a", clearColor = true)))

      val patches = requests.filter { it.first == "sessions.patch" }.map { json.parseToJsonElement(it.second!!).jsonObject }
      assertEquals(listOf(JsonPrimitive("purple"), JsonNull), patches.map { it["color"] })
      assertTrue(patches.all { it["agentId"] == JsonPrimitive("owner-a") })
      assertEquals(2, requests.count { it.first == "sessions.list" })
    }

  @Test
  fun manualSessionRenamePersistsExplicitLabel() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.patch", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }

      assertTrue(controller.patchSession(ChatSessionPatch(key = "main", ownerAgentId = "owner-a", label = "Renamed chat")))

      val patch = requests.single { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(patch.contains("\"key\":\"main\""))
      assertTrue(patch.contains("\"agentId\":\"owner-a\""))
      assertTrue(patch.contains("\"label\":\"Renamed chat\""))
    }

  @Test
  fun archiveUsesObservedIdentityAndArchiveDeadline() =
    runTest {
      var archiveParams: String? = null
      var archiveTimeoutMs: Long? = null
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          json = json,
          requestGateway = { method, _ ->
            check(method != "sessions.patch") { "archive must use its captured request lease" }
            if (method == "sessions.list") """{"sessions":[]}""" else "{}"
          },
          cacheScope = { ChatCacheScope("gateway-a", 1) },
          captureRequestLease = { capturedScope ->
            assertEquals(ChatCacheScope("gateway-a", 1), capturedScope)
            GatewaySession.RequestLease(endpointStableId = "gateway-a") { method, paramsJson, timeoutMs, withEnqueue ->
              withEnqueue {}
              assertEquals("sessions.patch", method)
              archiveParams = paramsJson
              archiveTimeoutMs = timeoutMs
              "{}"
            }
          },
        )

      assertTrue(
        controller.patchSession(
          ChatSessionPatch(
            key = "agent:main:side",
            expectedSessionId = "session-side",
            archived = true,
          ),
        ),
      )

      assertTrue(archiveParams.orEmpty().contains("\"expectedSessionId\":\"session-side\""))
      assertEquals(10 * 60_000L, archiveTimeoutMs)
    }

  @Test
  fun archiveWithoutObservedIdentityDoesNotDispatch() =
    runTest {
      val requests = mutableListOf<String>()
      val controller =
        ChatController(
          scope = this,
          commandOutbox = this.createChatCommandOutbox(),
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          json = json,
          requestGateway = { method, _ ->
            requests += method
            "{}"
          },
        )

      assertFalse(controller.patchSession(ChatSessionPatch(key = "agent:main:cached", archived = true)))
      assertFalse(requests.contains("sessions.patch"))
    }

  @Test
  fun renameSessionGroupPatchesEveryMemberIncludingArchivedOnlyOnes() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list") { paramsJson ->
            if (paramsJson.orEmpty().contains("\"archived\":true")) {
              """{"sessions":[{"key":"agent:main:active","category":"Work"},{"key":"agent:main:archived","category":" Work "}]}"""
            } else {
              """{"sessions":[{"key":"agent:main:active","category":"Work"},{"key":"agent:main:other","category":"Play"}]}"""
            }
          }
        }

      controller.refreshSessions(limit = 100)
      advanceUntilIdle()
      requests.clear()

      controller.renameSessionGroup(from = "Work", to = "Focus", expectedGatewayId = "gateway-test")

      // Membership enumeration sends the explicit high bound (absent limit is
      // capped at 100 rows server-side) across active + archived rows.
      val lists = requests.filter { it.first == "sessions.list" }.map { it.second.orEmpty() }
      assertEquals(2, lists.count { it.contains("\"limit\":10000") })
      assertEquals(1, lists.count { it.contains("\"archived\":true") })

      val patches = requests.filter { it.first == "sessions.patch" }.map { it.second.orEmpty() }
      assertEquals(2, patches.size)
      assertTrue(patches.any { it.contains("\"key\":\"agent:main:active\"") && it.contains("\"category\":\"Focus\"") })
      assertTrue(patches.any { it.contains("\"key\":\"agent:main:archived\"") && it.contains("\"category\":\"Focus\"") })
      // Group enumeration must not replace the requested display window.
      assertEquals(JsonPrimitive(100), json.parseToJsonElement(lists.last()).jsonObject["limit"])
    }

  @Test
  fun renameSessionGroupDoesNotCrossGatewayAfterAcceptedListResponse() =
    runTest {
      var gatewayScope = ChatCacheScope("gateway-a", 1)
      val listEntered = CompletableDeferred<Unit>()
      val firstListResponse = CompletableDeferred<String>()
      val patches = mutableListOf<Pair<String, String?>>()

      suspend fun request(
        gatewayId: String,
        method: String,
        paramsJson: String?,
      ): String =
        when (method) {
          "sessions.list" -> {
            if (gatewayId == "gateway-a" && !paramsJson.orEmpty().contains("\"archived\":true")) {
              listEntered.complete(Unit)
              firstListResponse.await()
            } else {
              """{"sessions":[]}"""
            }
          }

          "sessions.patch" -> {
            patches += gatewayId to paramsJson
            "{}"
          }

          else -> {
            emptyChatGatewayResponse(method)
          }
        }

      val controller =
        createChatController(
          cacheScope = { gatewayScope },
          requestGatewayForGateway = { gatewayId, method, paramsJson ->
            if (gatewayId != gatewayScope.gatewayId) throw GatewayRequestNotEnqueued("gateway request lease changed")
            request(gatewayId, method, paramsJson)
          },
          requestGateway = { method, paramsJson -> request(gatewayScope.gatewayId, method, paramsJson) },
        )
      val rename = async { controller.renameSessionGroup(from = "Work", to = "Focus", expectedGatewayId = "gateway-a") }
      try {
        listEntered.await()
        // A accepted this reply before retirement; its queued continuation resumes on B.
        firstListResponse.complete("""{"sessions":[{"key":"agent:main:from-a","category":"Work"}]}""")
        gatewayScope = ChatCacheScope("gateway-b", 2)
        controller.onGatewayScopeChanging()
        controller.handleGatewayEvent("agent", """{"stream":"error"}""")
        val replacementError = controller.errorText.value
        assertFalse(replacementError.isNullOrEmpty())
        rename.await()

        assertTrue("Retired group selection must not mutate a replacement gateway: $patches", patches.isEmpty())
        assertEquals(replacementError, controller.errorText.value)
      } finally {
        firstListResponse.complete("""{"sessions":[]}""")
        rename.cancelAndJoin()
      }
    }

  @Test
  fun dissolveSessionGroupClearsCategoriesBestEffort() =
    runTest {
      var patchCount = 0
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list") { paramsJson ->
            if (paramsJson.orEmpty().contains("\"archived\":true")) {
              """{"sessions":[{"key":"agent:main:archived","category":"Work"}]}"""
            } else {
              """{"sessions":[{"key":"agent:main:a","category":"Work"},{"key":"agent:main:b","category":"Work"}]}"""
            }
          }
          respond("sessions.patch") { paramsJson ->
            patchCount += 1
            if (patchCount == 1) throw RuntimeException("offline") else "{}"
          }
        }

      controller.dissolveSessionGroup("Work", expectedGatewayId = "gateway-test")

      // One failed member patch must not abandon the remaining members.
      val patches = requests.filter { it.first == "sessions.patch" }.map { it.second.orEmpty() }
      assertEquals(3, patches.size)
      assertTrue(patches.all { it.contains("\"category\":null") })
      assertEquals("offline", controller.errorText.value)
    }

  @Test
  fun forkSessionReturnsCreatedKeyAndRefreshesActiveSessions() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create", """{"session":{"key":"agent:main:forked"}}""")
          respond("sessions.list", """{"sessions":[]}""")
        }

      val key = controller.forkSession("main")

      assertEquals("agent:main:forked", key)
      val create = requests.first { it.first == "sessions.create" }.second.orEmpty()
      assertTrue(create.contains("\"parentSessionKey\":\"main\""))
      assertTrue(create.contains("\"fork\":true"))
      assertFalse(create.contains("\"forkFrom\""))
      // The active unqualified parent keeps the captured default-agent owner.
      assertTrue(create.contains("\"agentId\":\"main\""))

      // Agent-qualified parents keep the fork under the parent's agent.
      controller.forkSession("agent:ops:dashboard:abc")
      val scopedCreate = requests.last { it.first == "sessions.create" }.second.orEmpty()
      assertTrue(scopedCreate.contains("\"parentSessionKey\":\"agent:ops:dashboard:abc\""))
      assertTrue(scopedCreate.contains("\"agentId\":\"ops\""))

      // Unqualified list rows carry their captured owner through a later default-agent change.
      controller.forkSession("custom", ownerAgentId = "owner-a")
      val capturedOwnerCreate = requests.last { it.first == "sessions.create" }.second.orEmpty()
      assertTrue(capturedOwnerCreate.contains("\"parentSessionKey\":\"custom\""))
      assertTrue(capturedOwnerCreate.contains("\"agentId\":\"owner-a\""))

      controller.forkSession("main", fromLastCompleted = true)
      val activeCreate = requests.last { it.first == "sessions.create" }.second.orEmpty()
      assertTrue(activeCreate.contains("\"forkFrom\":\"last-completed\""))
      assertTrue(requests.any { it.first == "sessions.list" })
      assertEquals(
        false,
        requests
          .last { it.first == "sessions.list" }
          .second
          .orEmpty()
          .contains("\"archived\""),
      )
    }

  @Test
  fun archivedSessionListAndOpenUnreadSessionUsePatchContracts() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond(
            "sessions.list",
            """{"sessions":[{"key":"main","sessionId":"session-main","unread":true}]}""",
          )
        }

      controller.refreshSessions(archived = true)
      advanceUntilIdle()
      assertTrue(
        requests
          .first { it.first == "sessions.list" }
          .second
          .orEmpty()
          .contains("\"archived\":true"),
      )
      assertEquals(
        "session-main",
        controller.sessions.value
          .single()
          .sessionId,
      )

      controller.switchSession("main")
      advanceUntilIdle()
      controller.switchSession("main")
      advanceUntilIdle()

      val patch = requests.single { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(patch.contains("\"key\":\"main\""))
      assertTrue(patch.contains("\"unread\":false"))
    }

  @Test
  fun sessionEventsApplyExplicitMetadataClears() =
    runTest {
      val controller =
        createScriptedChatController {
          respond(
            "sessions.list",
            """{"sessions":[{"key":"main","label":"Named","autoLabel":"Device fallback","displayName":"Generated title","category":"Work","color":" BLUE "}]}""",
          )
        }

      controller.refreshSessions()
      advanceUntilIdle()
      val initialSession = controller.sessions.value.single()
      assertEquals("Device fallback", initialSession.autoLabel)
      assertEquals("Generated title", initialSession.displayName)
      assertEquals(
        "Work",
        controller.sessions.value
          .single()
          .category,
      )

      assertEquals(
        "blue",
        controller.sessions.value
          .single()
          .color,
      )

      // Another client cleared the metadata; the gateway sends explicit nulls.
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","label":null,"autoLabel":null,"displayName":null,"category":null,"color":null}}""",
      )
      advanceUntilIdle()
      val merged = controller.sessions.value.single()
      assertEquals(null, merged.label)
      assertEquals(null, merged.autoLabel)
      assertEquals(null, merged.displayName)
      assertEquals(null, merged.category)
      assertEquals(null, merged.color)
    }

  @Test
  fun sessionEventsMoveAndClearSidebarPlacement() =
    runTest {
      val (controller) =
        chatControllerTestSetup {
          respond("sessions.list", """{"sessions":[{"key":"main","category":"Work","sidebarRoot":false}]}""")
        }
      controller.refreshSessions(limit = 50)
      advanceUntilIdle()

      fun placement() =
        controller.sessions.value
          .single()
          .let { listOf(it.category, it.sidebarParentKey, it.sidebarRoot) }

      fun event(
        placement: String,
        row: String,
      ) {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"main",$placement"session":{"key":"main","agentId":"main"$row}}""",
        )
        advanceUntilIdle()
      }

      assertEquals(listOf("Work", null, false), placement())
      event("", "")
      assertEquals(listOf("Work", null, false), placement())
      event(""""category":null,"sidebarParentKey":null,""", ""","sidebarRoot":false""")
      assertEquals(listOf(null, null, false), placement())
      event(""""category":null,"sidebarParentKey":"agent:main:project",""", ""","sidebarRoot":false,"sidebarParentKey":"agent:main:project"""")
      assertEquals(listOf(null, "agent:main:project", false), placement())
      event("", "")
      assertEquals(listOf(null, "agent:main:project", false), placement())
      event(""""category":null,"sidebarParentKey":"agent:main:other",""", ""","sidebarRoot":false,"sidebarParentKey":"agent:main:other"""")
      assertEquals(listOf(null, "agent:main:other", false), placement())
      // History rows have no envelope that clears the old parent or group.
      event("", ""","category":"Home","sidebarRoot":false,"sidebarParentKey":"agent:main:other"""")
      event("", "")
      assertEquals(listOf("Home", "agent:main:other", false), placement())
      event("", ""","sidebarRoot":true""")
      assertEquals(listOf(null, null, true), placement())
      event("", ""","sidebarRoot":false,"sidebarParentKey":"agent:main:other"""")
      assertEquals(listOf(null, "agent:main:other", false), placement())
      event(""""category":null,"sidebarParentKey":null,""", ""","sidebarRoot":false,"sidebarParentHidden":true""")
      assertEquals(listOf(null, null, true), placement())
      assertEquals(
        true,
        controller.sessions.value
          .single()
          .sidebarParentHidden,
      )
      event(""""category":null,"sidebarParentKey":null,""", ""","sidebarRoot":false""")
      assertEquals(listOf(null, null, false), placement())
      assertEquals(
        false,
        controller.sessions.value
          .single()
          .sidebarParentHidden,
      )
      event(""""category":null,"sidebarParentKey":null,""", ""","sidebarRoot":true""")
      assertEquals(listOf(null, null, true), placement())
    }

  @Test
  fun historyAndLiveEventsKeepTheNewerPlacement() =
    runTest {
      val parent = """"sidebarParentKey":"agent:main:parent","sidebarRoot":false"""
      val work = """"category":"Work","sidebarRoot":true"""
      val home = """"sidebarRoot":true"""
      var offline = false
      var history = ""
      var release = CompletableDeferred(Unit)

      fun row(
        placement: String,
        at: Int?,
      ) = """{"key":"main","agentId":"main","sessionId":"session-main",${at?.let { "\"snapshotAt\":$it," }.orEmpty()}$placement}"""
      val (controller) =
        chatControllerTestSetup {
          respond("sessions.list") {
            check(!offline) { "offline" }
            """{"sessions":[${row(parent, 1)}]}"""
          }
          respond("health", "{}")
          respond("chat.history") {
            release.await()
            """{"sessionId":"session-main","messages":[],"sessionInfo":$history}"""
          }
        }

      fun placement(): Triple<String?, String?, Boolean?> {
        val session = controller.sessions.value.single()
        return Triple(session.category, session.sidebarParentKey, session.sidebarRoot)
      }

      suspend fun eventDuringHistory(
        event: String,
        answer: String,
      ) {
        release = CompletableDeferred()
        history = answer
        controller.refresh()
        runCurrent()
        controller.handleGatewayEvent("sessions.changed", """{"reason":"patch","sessionKey":"main","agentId":"main","session":$event}""")
        runCurrent()
        release.complete(Unit)
        advanceUntilIdle()
      }
      history = row(parent, 1)
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      controller.refreshSessions(limit = 50)
      advanceUntilIdle()
      val filed = Triple(null, "agent:main:parent", false)
      assertEquals(filed, placement())
      offline = true

      eventDuringHistory(event = row(work, 3), answer = row(parent, 2))
      assertEquals(Triple("Work", null, true), placement())
      eventDuringHistory(event = row(parent, 5), answer = row(work, 4))
      assertEquals(filed, placement())
      eventDuringHistory(event = row(work, 6), answer = row(parent, 5))
      assertEquals(Triple("Work", null, true), placement())

      eventDuringHistory(event = row(work, 7), answer = row(home, 8))
      assertEquals(Triple(null, null, true), placement())
      eventDuringHistory(event = row(home, 9), answer = row(parent, 10))
      assertEquals(filed, placement())

      eventDuringHistory(event = row(work, null), answer = row(parent, null))
      assertEquals(Triple("Work", null, true), placement())
    }

  @Test
  fun rosterAndLiveEventsKeepTheNewerPlacement() =
    runTest {
      val kitchen = """"sidebarParentKey":"agent:main:kitchen","sidebarRoot":false"""
      val garden = """"sidebarParentKey":"agent:main:garden","sidebarRoot":false"""
      val work = """"category":"Work","sidebarRoot":true"""
      var roster = ""
      var history = "null"
      var offline = false
      var release = CompletableDeferred(Unit)

      fun row(
        key: String,
        placement: String,
        at: Int?,
      ) = """{"key":"$key","agentId":"main","sessionId":"session-$key",${at?.let { "\"snapshotAt\":$it," }.orEmpty()}$placement}"""
      val (controller) =
        chatControllerTestSetup {
          respond("sessions.list") {
            check(!offline) { "offline" }
            val answer = roster
            release.await()
            """{"sessions":[$answer]}"""
          }
          respond("health", "{}")
          respond("chat.history") { """{"sessionId":"session-main","messages":[],"sessionInfo":$history}""" }
        }

      fun placement(key: String): Triple<String?, String?, Boolean?> {
        val session = controller.sessions.value.single { it.key == key }
        return Triple(session.category, session.sidebarParentKey, session.sidebarRoot)
      }
      roster = listOf("main", "agent:main:tiles").joinToString { row(it, kitchen, 1) }
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      controller.refreshSessions(limit = 50)
      advanceUntilIdle()

      for (key in listOf("main", "agent:main:tiles")) {
        val other = if (key == "main") "agent:main:tiles" else "main"

        suspend fun eventDuringRoster(
          event: String,
          eventAt: Int?,
          answer: String,
          answerAt: Int?,
        ): Triple<String?, String?, Boolean?> {
          release = CompletableDeferred()
          roster = listOf(row(key, answer, answerAt), row(other, kitchen, answerAt)).joinToString()
          controller.refreshSessions(limit = 50)
          runCurrent()
          controller.handleGatewayEvent(
            "sessions.changed",
            """{"reason":"patch","sessionKey":"$key","agentId":"main","session":${row(key, event, eventAt)}}""",
          )
          runCurrent()
          release.complete(Unit)
          advanceUntilIdle()
          assertEquals(Triple(null, "agent:main:kitchen", false), placement(other))
          return placement(key)
        }

        assertEquals(Triple(null, "agent:main:garden", false), eventDuringRoster(garden, 3, kitchen, 2))
        assertEquals(Triple("Work", null, true), eventDuringRoster(work, 5, garden, 4))
        assertEquals(Triple(null, "agent:main:kitchen", false), eventDuringRoster(work, 6, kitchen, 7))
        assertEquals(Triple(null, "agent:main:garden", false), eventDuringRoster(garden, null, kitchen, null))
      }

      release = CompletableDeferred()
      roster = listOf(row("main", kitchen, 12), row("agent:main:tiles", kitchen, 12)).joinToString()
      history = row("main", work, 13)
      controller.refreshSessions(limit = 50)
      runCurrent()
      offline = true
      controller.handleGatewayEvent("sessions.changed", """{"reason":"compact","compacted":true,"sessionKey":"main","agentId":"main"}""")
      runCurrent()
      assertEquals(Triple("Work", null, true), placement("main"))
      controller.handleGatewayEvent("sessions.changed", """{"reason":"patch","sessionKey":"main","agentId":"main","session":${row("main", garden, 15)}}""")
      runCurrent()
      release.complete(Unit)
      advanceUntilIdle()
      assertEquals(Triple(null, "agent:main:kitchen", false), placement("agent:main:tiles"))
      assertEquals(Triple(null, "agent:main:garden", false), placement("main"))
    }

  @Test
  fun lateRosterKeepsTheGuardOfAHiddenParent() =
    runTest {
      fun tiles(
        placement: String,
        at: Int,
      ) = """{"key":"agent:main:tiles","agentId":"main","sessionId":"session-tiles","snapshotAt":$at,"updatedAt":$at,$placement,"sidebarRoot":false}"""
      var release = CompletableDeferred(Unit)
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list") {
            release.await()
            """{"sessions":[${tiles(""""sidebarParentKey":"agent:main:kitchen"""", 100)}]}"""
          }
          respond("sessions.patch", "{}")
          respond("health", "{}")
          respond("chat.history", """{"sessionId":"session-main","messages":[]}""")
        }
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      controller.refreshSessions(limit = 50)
      advanceUntilIdle()

      release = CompletableDeferred()
      controller.refreshSessions(limit = 50)
      runCurrent()
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","sessionKey":"agent:main:tiles","agentId":"main","session":${tiles(""""sidebarParentHidden":true""", 200)}}""",
      )
      runCurrent()
      release.complete(Unit)
      advanceUntilIdle()

      val filed = controller.sessions.value.single { it.key == "agent:main:tiles" }
      assertEquals(true, filed.sidebarParentHidden)
      controller.patchSession(filed.folderPatch("Work", filed.placement()))
      advanceUntilIdle()
      val patch = json.parseToJsonElement(requests.single { it.first == "sessions.patch" }.second.orEmpty()).jsonObject
      assertEquals("""{"hiddenAt":200}""", patch["expectedSidebarParentKey"].toString())
    }

  @Test
  fun aPinnedChatFiledInTheWebLeavesThePinsBeforeAndAfterAHeldRoster() =
    runTest {
      fun tiles(
        placement: String,
        at: Int,
      ) = """{"key":"agent:main:tiles","agentId":"main","sessionId":"session-tiles","snapshotAt":$at,"updatedAt":$at,$placement}"""
      val root = """"sidebarRoot":true"""
      for (filed in listOf(""""sidebarRoot":false,"sidebarParentKey":"agent:main:kitchen"""", """"sidebarRoot":false,"sidebarParentHidden":true""")) {
        var release = CompletableDeferred(Unit)
        var roster = tiles("""$root,"pinned":true""", 100)
        val (controller, _) =
          chatControllerTestSetup {
            respond("sessions.list") {
              val response = """{"sessions":[$roster]}"""
              release.await()
              response
            }
            respond("health", "{}")
            respond("chat.history", """{"sessionId":"session-main","messages":[]}""")
          }

        fun chat() = controller.sessions.value.single { it.key == "agent:main:tiles" }

        // The Gateway leaves personal pins out of its events.
        fun changed(row: String) {
          controller.handleGatewayEvent("sessions.changed", """{"reason":"patch","sessionKey":"agent:main:tiles","agentId":"main","session":$row}""")
        }
        controller.handleGatewayEvent("health", null)
        controller.load("main")
        controller.refreshSessions(limit = 50)
        advanceUntilIdle()
        assertEquals(true, chat().pinned)

        changed(tiles("""$root,"category":"Work"""", 150))
        runCurrent()
        assertEquals(true, chat().pinned)

        release = CompletableDeferred()
        controller.refreshSessions(limit = 50)
        runCurrent()
        changed(tiles(filed, 200))
        runCurrent()
        assertEquals(false, chat().pinned)

        roster = tiles("""$filed,"pinned":false""", 300)
        release.complete(Unit)
        release = CompletableDeferred()
        runCurrent()
        assertEquals(false, chat().pinned)
        assertTrue(chat().sidebarParentKey != null || chat().sidebarParentHidden == true)

        release.complete(Unit)
        advanceUntilIdle()
        assertEquals(false, chat().pinned)
      }
    }

  @Test
  fun thePinReturnsWithTheRosterAfterTheMoveBackToTheTopLevel() =
    runTest {
      val tiles = "agent:main:tiles"

      fun row(
        placement: String,
        at: Int,
      ) = """{"key":"$tiles","agentId":"main","sessionId":"session-tiles","snapshotAt":$at,"updatedAt":$at,$placement}"""
      val root = """"sidebarRoot":true,"sidebarParentKey":null"""
      for (filed in listOf(""""sidebarRoot":false,"sidebarParentKey":"agent:main:kitchen"""", """"sidebarRoot":false,"sidebarParentHidden":true""")) {
        for (pinnedInRoster in listOf(true, false)) {
          var release = CompletableDeferred(Unit)
          var roster = row("""$filed,"pinned":false""", 100)
          val (controller, _) =
            chatControllerTestSetup {
              gatewayAdvertisesCapability = { it == PERSONAL_SESSION_PINS_CAPABILITY }
              respond("sessions.list") {
                val response = """{"sessions":[$roster]}"""
                release.await()
                response
              }
              respond("health", "{}")
              respond("chat.history", """{"sessionId":"session-main","messages":[]}""")
            }

          fun chat() = controller.sessions.value.single { it.key == tiles }

          controller.handleGatewayEvent("health", null)
          controller.load("main")
          controller.refreshSessions(limit = 50)
          advanceUntilIdle()
          assertEquals(false, chat().pinned)

          val held = CompletableDeferred<Unit>()
          release = held
          controller.refreshSessions(limit = 50)
          runCurrent()
          roster = """{"key":"agent:main:garden","agentId":"main","updatedAt":1,"pinned":true},""" + row("""$root,"pinned":$pinnedInRoster""", 300)
          controller.handleGatewayEvent("sessions.changed", """{"reason":"patch","sessionKey":"$tiles","agentId":"main","session":${row(root, 200)}}""")
          runCurrent()
          assertEquals(null, chat().sidebarParentKey)
          assertEquals(false, chat().pinned)

          release = CompletableDeferred()
          held.complete(Unit)
          runCurrent()
          assertEquals(null, chat().sidebarParentKey)
          assertEquals(false, chat().pinned)

          // The move itself asks for the next roster, which has the current pin and the saved order.
          release.complete(Unit)
          advanceUntilIdle()
          assertEquals(pinnedInRoster, chat().pinned)
          val pins = controller.sessions.value.filter { it.pinned == true }
          assertEquals(listOfNotNull("agent:main:garden", tiles.takeIf { pinnedInRoster }), pins.map { it.key })
        }
      }
    }

  @Test
  fun aRosterHeldSinceBeforeAStayInAParentDoesNotRestoreARemovedPin() =
    runTest {
      val tiles = "agent:main:tiles"

      fun row(
        placement: String,
        at: Int,
      ) = """{"key":"$tiles","agentId":"main","sessionId":"session-tiles","snapshotAt":$at,"updatedAt":$at,$placement}"""
      val root = """"sidebarRoot":true,"sidebarParentKey":null"""
      for (filed in listOf(""""sidebarRoot":false,"sidebarParentKey":"agent:main:kitchen"""", """"sidebarRoot":false,"sidebarParentHidden":true""")) {
        for (stillPinned in listOf(false, true)) {
          var release = CompletableDeferred(Unit)
          var roster = row("""$root,"pinned":true""", 100)
          val (controller, _) =
            chatControllerTestSetup {
              gatewayAdvertisesCapability = { it == PERSONAL_SESSION_PINS_CAPABILITY }
              respond("sessions.list") {
                val response = """{"sessions":[$roster]}"""
                release.await()
                response
              }
              respond("health", "{}")
              respond("chat.history", """{"sessionId":"session-main","messages":[]}""")
            }

          fun chat() = controller.sessions.value.single { it.key == tiles }

          fun changed(row: String) {
            controller.handleGatewayEvent("sessions.changed", """{"reason":"patch","sessionKey":"$tiles","agentId":"main","session":$row}""")
          }
          controller.handleGatewayEvent("health", null)
          controller.load("main")
          controller.refreshSessions(limit = 50)
          advanceUntilIdle()
          assertEquals(true, chat().pinned)

          val held = CompletableDeferred<Unit>()
          release = held
          controller.refreshSessions(limit = 50)
          runCurrent()
          changed(row(filed, 200))
          runCurrent()
          changed(row(root, 300))
          runCurrent()
          assertEquals(false, chat().pinned)

          roster = row("""$root,"pinned":$stillPinned""", 400)
          release = CompletableDeferred()
          held.complete(Unit)
          runCurrent()
          assertEquals(false, chat().pinned)

          release.complete(Unit)
          advanceUntilIdle()
          assertEquals(stillPinned, chat().pinned)
        }
      }
    }

  @Test
  fun heldRosterIsReadAgainAfterSwitchingAgentsAndBack() =
    runTest {
      fun tiles(
        parent: String,
        at: Int,
      ) = """{"key":"agent:main:tiles","agentId":"main","sessionId":"session-tiles","snapshotAt":$at,"sidebarParentKey":"agent:main:$parent","sidebarRoot":false}"""
      var roster = tiles("kitchen", 1)
      val release = CompletableDeferred<Unit>()
      val (controller) =
        chatControllerTestSetup {
          respond("sessions.list") {
            val answer = roster
            release.await()
            """{"sessions":[$answer]}"""
          }
          respond("health", "{}")
          respond("chat.history", """{"sessionId":"session-main","messages":[]}""")
        }
      controller.handleGatewayEvent("health", null)
      controller.load("agent:main:main")
      controller.refreshSessions(limit = 50)
      runCurrent()
      val parents = mutableListOf<String?>()
      backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        controller.sessions.collect { sessions -> sessions.find { it.key == "agent:main:tiles" }?.let { parents += it.sidebarParentKey } }
      }

      controller.switchSession("agent:garden:main")
      runCurrent()
      roster = tiles("paint", 2)
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","sessionKey":"agent:main:tiles","agentId":"main","session":$roster}""",
      )
      controller.switchSession("agent:main:main")
      runCurrent()
      release.complete(Unit)
      advanceUntilIdle()

      assertEquals(listOf<String?>("agent:main:paint"), parents.distinct())
    }

  @Test
  fun historyClearsAGroupAfterAMissedEvent() =
    runTest {
      var placement = """"category":"Work","sidebarRoot":false"""
      val (controller) =
        chatControllerTestSetup {
          respond("sessions.list") {
            check("category" in placement) { "offline" }
            """{"sessions":[{"key":"main","agentId":"main","sessionId":"session-main",$placement}]}"""
          }
          respond("health", "{}")
          respond("chat.history") {
            """{"sessionId":"session-main","messages":[],"sessionInfo":{"key":"main","agentId":"main","sessionId":"session-main",$placement}}"""
          }
        }
      controller.handleGatewayEvent("health", null)
      controller.load("main")
      controller.refreshSessions(limit = 50)
      advanceUntilIdle()
      assertEquals(
        "Work",
        controller.sessions.value
          .single()
          .category,
      )

      placement = """"sidebarRoot":false"""
      controller.refresh()
      advanceUntilIdle()
      assertEquals(
        null,
        controller.sessions.value
          .single()
          .category,
      )
    }

  @Test
  fun failedReadAcknowledgementUnlatchesForRetry() =
    runTest {
      var failPatches = true
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.patch") { paramsJson ->
            if (failPatches) throw RuntimeException("offline") else "{}"
          }
          respond("sessions.list", """{"sessions":[{"key":"main","unread":true}]}""")
        }

      controller.refreshSessions()
      advanceUntilIdle()
      controller.switchSession("main")
      advanceUntilIdle()
      assertEquals(1, requests.count { it.first == "sessions.patch" })

      // The failed acknowledgement unlatched; the next unread snapshot retries.
      failPatches = false
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true}}""",
      )
      advanceUntilIdle()
      assertEquals(2, requests.count { it.first == "sessions.patch" })
    }

  @Test
  fun explicitMarkReadUsesLegacyCompatiblePayloadOnCurrentGateway() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          gatewayAdvertisesCapability = { it == SESSION_UNREAD_ACK_CAPABILITY }
        }

      assertTrue(controller.patchSession(ChatSessionPatch(key = "main", unread = false)))
      advanceUntilIdle()

      val patch = requests.single { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(patch.contains("\"unread\":false"))
      assertFalse(patch.contains("readIntent"))
      assertFalse(patch.contains("expectedMarkedUnreadAt"))
    }

  @Test
  fun archivingOrDeletingTheOpenSessionFallsBackToMain() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.history", """{"sessionId":"session-side","messages":[]}""")
          respond("sessions.list", """{"sessions":[{"key":"agent:main:side","sessionId":"session-side"}]}""")
          respond("sessions.delete", """{"deleted":true}""")
        }

      controller.switchSession("agent:main:side")
      advanceUntilIdle()
      assertEquals("agent:main:side", controller.sessionKey.value)

      controller.patchSession(
        ChatSessionPatch(
          key = "agent:main:side",
          expectedSessionId = "session-side",
          archived = true,
        ),
      )
      advanceUntilIdle()
      assertEquals("main", controller.sessionKey.value)

      controller.switchSession("agent:main:side")
      advanceUntilIdle()
      controller.deleteSession("agent:main:side")
      advanceUntilIdle()
      assertEquals("main", controller.sessionKey.value)
    }

  @Test
  fun openingChatSavesItsFirstReadOnlyWithoutTimestamps() =
    runTest {
      val cases =
        listOf(
          Triple("", "operator.write", 1),
          Triple(""","createdAt":1""", "operator.write", 0),
          Triple(""","lastReadAt":1""", "operator.write", 0),
          Triple("", "operator.read", 0),
          Triple(""","sharingRole":"viewer"""", "operator.write", 0),
        )
      for ((fields, scope, expected) in cases) {
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.list", """{"sessions":[{"key":"main","unread":false,"lastActivityAt":20$fields}]}""")
          }
        controller.setReactionAccess(ChatReactionAccess(role = "operator", scopes = setOf(scope)))

        controller.refreshSessions()
        advanceUntilIdle()
        controller.switchSession("main")
        advanceUntilIdle()
        controller.refreshSessions()
        advanceUntilIdle()

        assertEquals("$fields $scope", expected, requests.count { it.first == "sessions.patch" })
      }
    }

  @Test
  fun openSessionReacknowledgesUnreadOncePerEpisode() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list", """{"sessions":[{"key":"main","unread":false}]}""")
        }

      controller.refreshSessions()
      advanceUntilIdle()
      controller.switchSession("main")
      advanceUntilIdle()
      assertEquals(0, requests.count { it.first == "sessions.patch" })

      // A run completes while the session stays open: the gateway flags it unread again.
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true}}""",
      )
      advanceUntilIdle()
      assertEquals(1, requests.count { it.first == "sessions.patch" })
      assertFalse(
        requests
          .single { it.first == "sessions.patch" }
          .second
          .orEmpty()
          .contains("expectedMarkedUnreadAt"),
      )

      // Server-confirmed read resets the episode; a stale duplicate must not re-patch.
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":false}}""",
      )
      advanceUntilIdle()
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true}}""",
      )
      advanceUntilIdle()
      assertEquals(2, requests.count { it.first == "sessions.patch" })
    }

  @Test
  fun onlyPeopleWhoCanSendChangeTheChatReadState() =
    runTest {
      val sharedViewer = """"sharingRole":"viewer","visibility":"shared""""
      for ((access, sessionCap, patches) in listOf(
        Triple(""""sharingRole":"member","invitedAccess":"send"""", null, 0),
        Triple(""""sharingRole":"viewer","visibility":"suggest"""", null, 0),
        Triple(sharedViewer, "view", 0),
        Triple(sharedViewer, "suggest", 0),
        Triple(sharedViewer, null, 1),
      )) {
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.list", """{"sessions":[{"key":"main",$access,"unread":true}]}""")
          }
        controller.setReactionAccess(ChatReactionAccess(sessionCap = sessionCap))
        controller.refreshSessions()
        advanceUntilIdle()
        controller.switchSession("main")
        advanceUntilIdle()
        assertEquals("$access $sessionCap", patches, requests.count { it.first == "sessions.patch" })
      }
    }

  @Test
  fun manualUnreadOnOpenSessionSurvivesRunUpdatesUntilReactivation() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          gatewayAdvertisesCapability = { it == SESSION_UNREAD_ACK_CAPABILITY }
          respond(
            "sessions.list",
            """{"sessions":[{"key":"main","unread":false},{"key":"other","unread":false}]}""",
          )
        }

      controller.refreshSessions()
      advanceUntilIdle()
      controller.switchSession("main")
      advanceUntilIdle()

      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true,"markedUnreadAt":100}}""",
      )
      advanceUntilIdle()
      assertEquals(0, requests.count { it.first == "sessions.patch" })
      val retained = controller.sessions.value.first { it.key == "main" }
      assertEquals(true, retained.unread)
      assertEquals(100L, retained.markedUnreadAt)

      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true,"markedUnreadAt":100,"hasActiveRun":true,"status":"running"}}""",
      )
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"main","session":{"key":"main","agentId":"main","unread":true,"markedUnreadAt":100,"hasActiveRun":false,"status":"done"}}""",
      )
      advanceUntilIdle()
      assertEquals(0, requests.count { it.first == "sessions.patch" })

      controller.switchSession("other")
      advanceUntilIdle()
      controller.switchSession("main")
      advanceUntilIdle()

      val patch = requests.single { it.first == "sessions.patch" }.second.orEmpty()
      assertTrue(patch.contains("\"unread\":false"))
      assertTrue(patch.contains("\"expectedMarkedUnreadAt\":100"))
      assertFalse(patch.contains("readIntent"))
    }

  @Test
  fun startNewChatWithoutLoadedParentCreatesFirstSession() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:first"}""")
          respond("chat.history", """{"sessionId":"first-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }
      controller.handleGatewayEvent("health", null)

      assertTrue(controller.startNewChatAwait())

      val create = requests.first { it.first == "sessions.create" }
      assertTrue(create.second.orEmpty().contains("\"agentId\":\"main\""))
      assertEquals(false, create.second.orEmpty().contains("\"parentSessionKey\""))
      assertEquals(false, create.second.orEmpty().contains("\"emitCommandHooks\""))
      assertFalse(create.second.orEmpty().contains("sidebarRoot"))
      assertEquals("agent:main:dashboard:first", controller.sessionKey.value)
    }

  @Test
  fun startNewChatScopesCreateToActiveAgentSession() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create", """{"ok":true,"key":"agent:ops:dashboard:fresh"}""")
          respond("chat.history", """{"sessionId":"ops-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }

      controller.switchSession("agent:ops:dashboard:parent")
      advanceUntilIdle()

      assertTrue(controller.startNewChatAwait())

      val create = requests.first { it.first == "sessions.create" }
      assertTrue(create.second.orEmpty().contains("\"agentId\":\"ops\""))
      assertTrue(create.second.orEmpty().contains("\"parentSessionKey\":\"agent:ops:dashboard:parent\""))
      assertEquals("agent:ops:dashboard:fresh", controller.sessionKey.value)
    }

  @Test
  fun bareNewSlashCommandUsesGatewayChatCommandPath() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.send", """{"runId":"run-new"}""")
          respond("health", "{}")
        }
      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("/new", "off", emptyList()))

      val send = requests.single { it.first == "chat.send" }
      assertTrue(send.second.orEmpty().contains("\"message\":\"/new\""))
      assertTrue(requests.none { it.first == "sessions.create" })
    }

  @Test
  fun startNewChatSucceedsWhileRunPending() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.send", """{"runId":"run-1"}""")
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
          respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }
      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("hello", "off", emptyList()))
      assertEquals(1, controller.pendingRunCount.value)
      assertTrue(controller.startNewChatAwait())

      val create = requests.first { it.first == "sessions.create" }.second.orEmpty()
      assertTrue(create.contains("\"parentSessionKey\":\"main\""))
      assertTrue(create.contains("\"emitCommandHooks\":true"))
      assertTrue(create.contains("\"succeedsParent\":false"))
      assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
      assertEquals(0, controller.pendingRunCount.value)
      assertTrue(requests.none { it.first == "chat.abort" || it.first == "chat.stop" })
      assertNull(controller.errorText.value)
    }

  @Test
  fun newChatNeverPublishesThePreviousChatsToolActivity() =
    runTest {
      val (controller, _) =
        chatControllerTestSetup {
          respond("chat.send", """{"runId":"run-1"}""")
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
          respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }

      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("hello", "off", emptyList()))

      controller.handleGatewayEvent(
        "agent",
        """
        {
          "sessionKey": "main",
          "runId": "run-1",
          "stream": "tool",
          "data": {
            "phase": "start",
            "name": "exec",
            "toolCallId": "old-exec"
          }
        }
        """.trimIndent(),
      )

      assertEquals(
        listOf("old-exec"),
        controller.toolActivities.value.calls
          .map { it.toolCallId },
      )

      var capturedTools: List<String>? = null

      backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        controller.sessionKey.collect { key ->
          if (key == "agent:main:dashboard:fresh") {
            capturedTools =
              controller.toolActivities.value.calls
                .map { it.toolCallId }
          }
        }
      }

      assertTrue(controller.startNewChatAwait())
      assertEquals(emptyList<String>(), capturedTools)
    }

  @Test
  fun originalRunTerminalRetiresItsFirstToolAcrossDefaultChange() =
    runTest {
      var agent = "main"
      var switching = false
      val controller =
        createChatController(
          currentDefaultAgentId = {
            agent.also { if (switching) agent = "ops" }
          },
        ) { method, _ ->
          if (method == "chat.send") """{"runId":"run-1"}""" else emptyChatGatewayResponse(method)
        }

      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("hello", "off", emptyList()))

      switching = true
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"run-1","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"old-exec"}}""",
      )

      assertEquals("ops", agent)
      assertEquals(
        "old-exec",
        controller.pendingToolCalls.value
          .single()
          .toolCallId,
      )

      controller.handleGatewayEvent(
        "chat",
        """{"sessionKey":"main","runId":"run-1","state":"aborted"}""",
      )

      assertEquals(0, controller.pendingRunCount.value)
      assertEquals(emptyList<String>(), controller.pendingToolCalls.value.map { it.toolCallId })
    }

  @Test
  fun assistantFrameRetainsOriginalOwnerAcrossDefaultChange() =
    runTest {
      var agent = "main"
      var switching = false
      val controller =
        createChatController(
          currentDefaultAgentId = {
            agent.also { if (switching) agent = "ops" }
          },
        ) { method, _ ->
          if (method == "chat.send") """{"runId":"run-1"}""" else emptyChatGatewayResponse(method)
        }

      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("hello", "off", emptyList()))

      switching = true
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"main","runId":"run-1","stream":"assistant","data":{"text":"hello"}}""",
      )

      assertEquals("ops", agent)
      assertEquals("hello", controller.streamingAssistant.value?.text)
      assertEquals(
        "main",
        controller.streamingAssistant.value
          ?.owner
          ?.owner
          ?.agentId,
      )
    }

  @Test
  fun startNewWorktreeStillWaitsWhileRunPending() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.send", """{"runId":"run-1"}""")
          respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
          respond("health", "{}")
        }
      controller.load("main")
      runCurrent()

      assertTrue(controller.sendMessageAwaitAcceptance("hello", "off", emptyList()))
      assertEquals(false, controller.startNewChatAwait(worktree = true))
      assertTrue(requests.none { it.first == "sessions.create" })
      assertEquals(1, controller.pendingRunCount.value)
    }

  @Test
  fun startNewChatRejectsDuplicateCreateWhileFirstRequestIsPending() =
    runTest {
      val createEntered = CompletableDeferred<Unit>()
      val releaseCreate = CompletableDeferred<Unit>()
      var createCount = 0
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.create") { paramsJson ->
            createCount += 1
            createEntered.complete(Unit)
            releaseCreate.await()
            """{"ok":true,"key":"agent:main:dashboard:fresh"}"""
          }
          respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
          respond("health", "{}")
          respond("sessions.list", """{"sessions":[]}""")
        }
      controller.handleGatewayEvent("health", null)

      val first = async { controller.startNewChatAwait() }
      createEntered.await()

      val second = async { controller.startNewChatAwait() }
      advanceUntilIdle()
      controller.cancelNewChatFocus()
      releaseCreate.complete(Unit)

      assertTrue(first.await())
      assertFalse(controller.takeNewChatFocus(controller.selectionGeneration.value))
      assertEquals(false, second.await())
      assertEquals(1, createCount)
      assertEquals(1, requests.count { it.first == "sessions.create" })
    }

  @Test
  fun newChatOwnsProgressWhilePreviousSessionListFinishes() =
    runTest {
      val key = "agent:main:dashboard:fresh"
      val sessionsEntered = CompletableDeferred<Unit>()
      val releaseSessions = CompletableDeferred<Unit>()
      val createEntered = CompletableDeferred<Unit>()
      val releaseCreate = CompletableDeferred<Unit>()
      val gateway = ScriptedGateway(json)
      var sessionsRequests = 0
      gateway.respond("sessions.list") {
        if (sessionsRequests++ == 0) {
          sessionsEntered.complete(Unit)
          releaseSessions.await()
        }
        """{"sessions":[]}"""
      }
      gateway.respond("sessions.create") {
        createEntered.complete(Unit)
        releaseCreate.await()
        """{"ok":true,"key":"$key"}"""
      }
      gateway.respond("chat.history") { params ->
        historyResponse(if (gateway.sessionKeyOf(params) == key) "fresh-session" else "parent-session", emptyList())
      }
      gateway.respondWith("sessions.branches.list", """{"branches":[]}""")
      val controller = createChatController(cacheScope = { ChatCacheScope("gateway-a", 1) }, requestGateway = gateway::request)
      controller.load("main")
      sessionsEntered.await()

      val create = async { controller.startNewChatAwait() }
      try {
        createEntered.await()
        assertEquals("parent-session", controller.sessionId.value)
        assertTrue(controller.healthOk.value)
        assertFalse("Session creation must not claim transcript loading", controller.historyLoading.value)
        assertTrue(controller.isCreatingSession.value)
        releaseSessions.complete(Unit)
        runCurrent()

        assertTrue("A completed history tail must not clear New's progress", controller.isCreatingSession.value)
        assertFalse(controller.historyLoading.value)
        releaseCreate.complete(Unit)
        assertTrue(create.await())
        assertEquals(key, controller.sessionKey.value)
        assertEquals("fresh-session", controller.sessionId.value)
        assertFalse(controller.isCreatingSession.value)
        assertFalse(controller.historyLoading.value)
      } finally {
        releaseSessions.complete(Unit)
        releaseCreate.complete(Unit)
        create.cancelAndJoin()
      }
    }

  @Test
  fun startNewChatSelectsCreatedSessionAfterConcurrentSameSessionHistoryLoad() =
    runTest {
      for (refreshLoadedParent in listOf(false, true)) {
        val createEntered = CompletableDeferred<Unit>()
        val releaseCreate = CompletableDeferred<Unit>()
        val (controller, requests) =
          chatControllerTestSetup {
            respond("sessions.create") {
              createEntered.complete(Unit)
              releaseCreate.await()
              """{"ok":true,"key":"agent:main:dashboard:fresh"}"""
            }
            respond("chat.history") { paramsJson ->
              val sessionId =
                if (paramsJson.orEmpty().contains("agent:main:dashboard:fresh")) "fresh-session" else "parent-session"
              historyResponse(sessionId, emptyList())
            }
            respond("health", "{}")
            respond("sessions.list", """{"sessions":[]}""")
          }
        controller.handleGatewayEvent("health", null)
        if (refreshLoadedParent) {
          controller.load("main")
          advanceUntilIdle()
          assertEquals("parent-session", controller.sessionId.value)
        }

        val historyRequests = requests.count { it.first == "chat.history" }
        val create = async { controller.startNewChatAwait() }
        createEntered.await()
        try {
          if (refreshLoadedParent) controller.refresh() else controller.load("main")
          advanceUntilIdle()
          assertEquals(historyRequests + 1, requests.count { it.first == "chat.history" })
          assertEquals("main", controller.sessionKey.value)
          assertEquals("parent-session", controller.sessionId.value)
          assertFalse(controller.historyLoading.value)
          assertTrue("New stays pending through same-session history; refreshLoadedParent=$refreshLoadedParent", controller.isCreatingSession.value)
        } finally {
          releaseCreate.complete(Unit)
        }

        assertTrue("New must survive same-session history; refreshLoadedParent=$refreshLoadedParent", create.await())
        assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
        assertEquals("fresh-session", controller.sessionId.value)
        assertFalse(controller.isCreatingSession.value)
        assertEquals(1, requests.count { it.first == "sessions.create" })
      }
    }

  @Test
  fun startNewChatIgnoresStaleCreateResponseAfterOwnershipChanges() =
    runTest {
      for (change in listOf("navigation", "navigation-away-back", "canonical-parent", "default-owner-away-back", "gateway", "connection")) {
        val createEntered = CompletableDeferred<Unit>()
        val createResponse = CompletableDeferred<String>()
        val gateway = ScriptedGateway(json)
        var gatewayScope = ChatCacheScope("gateway-a", 1)
        var defaultAgentId = "main"
        var defaultAgentRevision = 0L
        var parentSessionId = "session-a"
        var leaseCurrent = true
        gateway.respond("sessions.create") {
          createEntered.complete(Unit)
          createResponse.await()
        }
        gateway.respond("chat.history") { paramsJson ->
          val params = json.parseToJsonElement(paramsJson!!).jsonObject
          val key = params.getValue("sessionKey").jsonPrimitive.content
          val owner = params.getValue("agentId").jsonPrimitive.content
          historyResponse(if (key == "main") "$owner-$parentSessionId" else "$key-session", emptyList())
        }
        gateway.respondWith("sessions.branches.list", """{"branches":[]}""")
        val controller =
          createChatController(
            cacheScope = { gatewayScope },
            currentDefaultAgentId = { defaultAgentId },
            currentDefaultAgentRevision = { defaultAgentRevision },
            captureRequestLease = { capturedScope ->
              GatewaySession.RequestLease(
                endpointStableId = capturedScope?.gatewayId.orEmpty(),
                isCurrentImpl = { leaseCurrent },
              ) { method, paramsJson, _, withEnqueue ->
                withEnqueue {}
                gateway.request(method, paramsJson)
              }
            },
            requestGateway = gateway::request,
          )
        controller.load("main")
        runCurrent()
        assertEquals("main-session-a", controller.sessionId.value)

        val create = async { controller.startNewChatAwait() }
        try {
          createEntered.await()
          when (change) {
            "navigation" -> {
              controller.switchSession("other")
            }

            "navigation-away-back" -> {
              controller.switchSession("other")
              runCurrent()
              controller.switchSession("main")
            }

            "canonical-parent" -> {
              parentSessionId = "session-b"
              controller.refresh()
            }

            "default-owner-away-back" -> {
              for (owner in listOf("ops", "main")) {
                defaultAgentId = owner
                defaultAgentRevision += 1
                controller.onDefaultAgentChanged(owner)
                runCurrent()
              }
            }

            "gateway" -> {
              gatewayScope = ChatCacheScope("gateway-b", 2)
              controller.onGatewayScopeChanging()
              controller.load("main")
            }

            "connection" -> {
              // Socket retirement precedes delivery of the controller's disconnect callback.
              leaseCurrent = false
            }
          }
          runCurrent()
          val selectedKey = controller.sessionKey.value
          val selectedOwner = controller.sessionOwnerAgentId.value
          val selectedSessionId = controller.sessionId.value
          val historyRequests = gateway.callCount("chat.history")
          createResponse.complete("""{"ok":true,"key":"agent:main:dashboard:fresh"}""")

          assertFalse("A stale create must not select its result after $change", create.await())
          runCurrent()
          assertFalse(controller.isCreatingSession.value)
          assertEquals(selectedKey, controller.sessionKey.value)
          assertEquals(selectedOwner, controller.sessionOwnerAgentId.value)
          assertEquals(selectedSessionId, controller.sessionId.value)
          assertNull(controller.errorText.value)
          assertEquals(historyRequests, gateway.callCount("chat.history"))
          assertEquals(1, gateway.callCount("sessions.create"))
        } finally {
          createResponse.complete("""{"ok":true,"key":"agent:main:dashboard:fresh"}""")
        }
      }
    }

  @Test
  fun startNewChatLateFailurePreservesNewerSessionHistoryLoad() =
    runTest {
      val createEntered = CompletableDeferred<Unit>()
      val createResponse = CompletableDeferred<String>()
      val historyEntered = CompletableDeferred<Unit>()
      val historyResponse = CompletableDeferred<String>()
      val controller =
        createScriptedChatController {
          respond("sessions.create") {
            createEntered.complete(Unit)
            createResponse.await()
          }
          respond("chat.history") {
            historyEntered.complete(Unit)
            historyResponse.await()
          }
        }
      val create = async { controller.startNewChatAwait() }
      try {
        createEntered.await()
        controller.switchSession("other")
        historyEntered.await()
        assertTrue(controller.historyLoading.value)

        createResponse.completeExceptionally(IllegalStateException("old create failed"))
        assertFalse(create.await())
        assertEquals("other", controller.sessionKey.value)
        assertFalse(controller.isCreatingSession.value)
        assertTrue(controller.historyLoading.value)
        assertNull(controller.errorText.value)

        historyResponse.complete("""{"sessionId":"other-session","messages":[]}""")
      } finally {
        createResponse.complete("{}")
        historyResponse.complete("""{"sessionId":"other-session","messages":[]}""")
      }
      advanceUntilIdle()
      assertEquals("other-session", controller.sessionId.value)
      assertFalse(controller.historyLoading.value)
      assertNull(controller.errorText.value)
    }

  @Test
  fun startNewChatPropagatesCancellationAndAllowsAnotherCreate() =
    runTest {
      val cancellation = CancellationException("create cancelled")
      var cancelCreate = true
      val controller =
        createScriptedChatController {
          respond("sessions.create") {
            if (cancelCreate) throw cancellation
            """{"ok":true,"key":"agent:main:dashboard:fresh"}"""
          }
          respond("chat.history", """{"sessionId":"fresh-session","messages":[]}""")
        }

      assertSame(cancellation, runCatching { controller.startNewChatAwait() }.exceptionOrNull())
      assertNull(controller.errorText.value)
      cancelCreate = false

      assertTrue(controller.startNewChatAwait())
      assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
    }

  @Test
  fun startNewChatCancellationClearsCreationAfterRefreshFinishesBeforeAdmission() =
    runTest {
      val gatewayScope = ChatCacheScope("gateway-a", 1)
      val gateway = ScriptedGateway(json)
      val cancellation = CancellationException("create cancelled")
      var refreshBeforeAdmission = false
      lateinit var controller: ChatController
      gateway.respondWith("chat.history", historyResponse("parent-session", emptyList()))
      gateway.respondWith("sessions.branches.list", """{"branches":[]}""")
      gateway.respond("sessions.create") { throw cancellation }
      controller =
        createChatController(
          cacheScope = { gatewayScope },
          captureRequestLease = {
            GatewaySession.RequestLease(
              endpointStableId = gatewayScope.gatewayId,
              commitIfCurrentImpl = { block ->
                if (refreshBeforeAdmission) {
                  refreshBeforeAdmission = false
                  controller.refresh()
                  runCurrent()
                  assertEquals("parent-session", controller.sessionId.value)
                  assertFalse(controller.historyLoading.value)
                }
                block()
                true
              },
            ) { method, paramsJson, _, withEnqueue ->
              withEnqueue {}
              gateway.request(method, paramsJson)
            }
          },
          requestGateway = gateway::request,
        )
      controller.load("main")
      runCurrent()
      assertEquals("parent-session", controller.sessionId.value)
      refreshBeforeAdmission = true

      assertSame(cancellation, runCatching { controller.startNewChatAwait() }.exceptionOrNull())

      assertEquals("main", controller.sessionKey.value)
      assertEquals(2, gateway.callCount("chat.history"))
      assertEquals(1, gateway.callCount("sessions.create"))
      assertNull(controller.errorText.value)
      assertFalse(controller.isCreatingSession.value)
      assertFalse(controller.historyLoading.value)
    }

  @Test
  fun startNewChatCancellationKeepsSelectedHydrationAlive() =
    runTest {
      for (refreshBeforeCancellation in listOf(false, true)) {
        val firstHistoryEntered = CompletableDeferred<Unit>()
        val refreshedHistoryEntered = CompletableDeferred<Unit>()
        val releaseHistory = CompletableDeferred<Unit>()
        var historyRequests = 0
        val controller =
          createScriptedChatController {
            respond("sessions.create", """{"ok":true,"key":"agent:main:dashboard:fresh"}""")
            respond("chat.history") {
              historyRequests += 1
              if (historyRequests == 1) firstHistoryEntered.complete(Unit) else refreshedHistoryEntered.complete(Unit)
              releaseHistory.await()
              """{"sessionId":"fresh-session","messages":[]}"""
            }
          }
        val create = async { controller.startNewChatAwait() }
        try {
          firstHistoryEntered.await()
          assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
          assertTrue(controller.isCreatingSession.value)
          assertTrue(controller.historyLoading.value)
          if (refreshBeforeCancellation) {
            controller.refresh()
            refreshedHistoryEntered.await()
          }

          create.cancelAndJoin()

          assertTrue(create.isCancelled)
          assertEquals("agent:main:dashboard:fresh", controller.sessionKey.value)
          assertFalse(controller.isCreatingSession.value)
          assertTrue("Selected history stays loading until its controller-owned request finishes", controller.historyLoading.value)
          assertNull(controller.errorText.value)

          releaseHistory.complete(Unit)
          advanceUntilIdle()
          assertEquals("fresh-session", controller.sessionId.value)
          assertFalse(controller.historyLoading.value)
          assertTrue(controller.healthOk.value)
        } finally {
          releaseHistory.complete(Unit)
          create.cancelAndJoin()
        }
      }
    }

  private fun commandResponse(
    name: String,
    description: String? = null,
    acceptsArgs: Boolean = false,
  ): String {
    val descriptionJson = description?.let { ""","description":"$it"""" }.orEmpty()
    return """{"commands":[{"name":"$name"$descriptionJson,"textAliases":["/$name"],"acceptsArgs":$acceptsArgs}]}"""
  }
}
