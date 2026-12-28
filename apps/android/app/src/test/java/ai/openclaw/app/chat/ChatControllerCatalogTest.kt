package ai.openclaw.app.chat

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerCatalogTest {
  @Test
  fun healthObservationsDoNotSupersedeInFlightCatalogSuccess() =
    runTest {
      val firstResponse = CompletableDeferred<String>()
      val laterResponse = CompletableDeferred<String>()
      var catalogReads = 0
      val controller =
        createScriptedChatController {
          respond("models.list") {
            if (++catalogReads == 1) firstResponse.await() else laterResponse.await()
          }
        }
      try {
        controller.handleGatewayEvent("health", null)
        runCurrent()
        assertEquals(1, catalogReads)
        repeat(3) {
          controller.handleGatewayEvent("health", null)
          runCurrent()
        }
        firstResponse.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
        runCurrent()

        assertEquals("Health observations cannot retire a successful same-scope read", listOf("current"), controller.modelCatalog.value.map { it.id })
        assertEquals("Health joins the pending read rather than starting duplicate catalogs", 1, catalogReads)
      } finally {
        firstResponse.complete("""{"models":[]}""")
        laterResponse.complete("""{"models":[]}""")
        advanceUntilIdle()
      }
    }

  @Test
  fun catalogStatusSettlementPreservesInFlightSuccessAndCoalescesCatchUp() =
    runTest {
      val firstResponse = CompletableDeferred<String>()
      val catchUpResponse = CompletableDeferred<String>()
      var catalogReads = 0
      val controller =
        createScriptedChatController {
          respond("models.list") {
            if (++catalogReads == 1) firstResponse.await() else catchUpResponse.await()
          }
        }
      try {
        controller.handleGatewayEvent("health", null)
        runCurrent()
        assertEquals(1, catalogReads)
        repeat(3) {
          controller.handleGatewayEvent(
            "chat.metadata.changed",
            """{"agentId":"main","modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}""",
          )
          runCurrent()
        }
        firstResponse.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}],"pendingProviders":["fixture"]}""")
        runCurrent()

        assertEquals("Status-only settlement cannot starve unchanged model choices", listOf("current"), controller.modelCatalog.value.map { it.id })
        assertEquals("Intervening settlement notifications need one catch-up read", 2, catalogReads)
        catchUpResponse.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
        advanceUntilIdle()
        assertEquals(null, controller.errorText.value)
      } finally {
        firstResponse.complete("""{"models":[]}""")
        catchUpResponse.complete("""{"models":[]}""")
        advanceUntilIdle()
      }
    }

  @Test
  fun cleanCatalogResponseAbsorbsStatusSettlementWithoutAnotherRead() =
    runTest {
      val response = CompletableDeferred<String>()
      var catalogReads = 0
      val controller =
        createScriptedChatController {
          respond("models.list") {
            catalogReads += 1
            response.await()
          }
        }
      controller.handleGatewayEvent("health", null)
      runCurrent()
      repeat(3) {
        controller.handleGatewayEvent(
          "chat.metadata.changed",
          """{"modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}""",
        )
        runCurrent()
      }
      response.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
      advanceUntilIdle()
      controller.handleGatewayEvent(
        "chat.metadata.changed",
        """{"modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}""",
      )
      advanceUntilIdle()

      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      assertEquals("A settled catalog must not renew itself on its own status publication", 1, catalogReads)
    }

  @Test
  fun metadataEventsRefreshOnlyTheSelectedAgentsChangedCatalogOrCommands() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.metadata", """{"commands":[]}""")
          respond("models.list", """{"models":[{"id":"chat","name":"Chat","provider":"fixture"}]}""")
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      assertEquals(listOf("chat"), controller.modelCatalog.value.map { it.id })
      requests.clear()

      for (payload in listOf(
        """{"agentId":"main","modelCatalogChanged":false,"authChanged":false,"commandsChanged":false}""",
        """{"agentId":"other","modelCatalogChanged":true,"authChanged":true}""",
        """{"agentId":"other","modelCatalogChanged":false,"authChanged":true,"commandsChanged":false}""",
        """{"agentId":"other","modelCatalogChanged":true,"modelSelectionChanged":true,"commandsChanged":false}""",
        """{"agentId":"main","modelCatalogChanged":false,"modelCatalogStatusChanged":true,"authChanged":false,"commandsChanged":false}""",
      )) {
        controller.handleGatewayEvent("chat.metadata.changed", payload)
        advanceUntilIdle()
      }
      assertFalse(requests.any { it.first == "chat.metadata" || it.first == "models.list" })
      assertEquals(listOf("chat"), controller.modelCatalog.value.map { it.id })

      for (payload in listOf(
        """{"agentId":" MAIN ","modelCatalogChanged":true,"commandsChanged":false}""",
        """{"agentId":"main","modelCatalogChanged":false,"authChanged":true,"commandsChanged":false}""",
        """{"agentId":"main","modelCatalogChanged":false,"commandsChanged":true}""",
        """{"modelSelectionChanged":true,"modelCatalogChanged":false,"commandsChanged":false}""",
        """{"agentId":"other","modelSelectionChanged":true,"modelCatalogChanged":false,"commandsChanged":false}""",
        "{}",
      )) {
        requests.clear()
        controller.handleGatewayEvent("chat.metadata.changed", payload)
        advanceUntilIdle()
        assertEquals(payload, 1, requests.count { it.first == "chat.metadata" })
        assertEquals(payload, 1, requests.count { it.first == "models.list" })
      }
    }

  @Test
  fun catalogNotificationsRejectLateRowsAndAllowRetry() =
    runTest {
      for ((payload, retained) in listOf(
        """{"agentId":" MAIN ","modelCatalogChanged":true,"modelSelectionChanged":true,"commandsChanged":false}""" to emptyList(),
        """{"modelSelectionChanged":true,"commandsChanged":false}""" to emptyList(),
        """{"agentId":"main","modelSelectionChanged":true,"commandsChanged":false}""" to emptyList(),
        """{"agentId":"main","modelSelectionChanged":true,"modelCatalogChanged":false,"commandsChanged":false}""" to emptyList(),
        """{"agentId":"other","modelSelectionChanged":true,"commandsChanged":false}""" to listOf("previous"),
        """{"agentId":"other","modelSelectionChanged":true,"modelCatalogChanged":false,"commandsChanged":false}""" to listOf("previous"),
        """{"agentId":"main","modelCatalogChanged":true,"authChanged":true,"commandsChanged":false}""" to listOf("previous"),
        """{"agentId":"main","modelCatalogChanged":false,"authChanged":true,"commandsChanged":false}""" to listOf("previous"),
      )) {
        val late = CompletableDeferred<String>()
        var reads = 0
        val controller =
          createScriptedChatController {
            respond("models.list") {
              when (++reads) {
                1 -> """{"models":[{"id":"previous","name":"Previous","provider":"fixture"}]}"""
                2 -> late.await()
                3 -> throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "catalog read failed", retryable = true))
                4 -> """{"models":[{"id":"compatible","name":"Compatible","provider":"fixture"}],"refreshFailed":true}"""
                else -> """{"models":[{"id":"current","name":"Current","provider":"fixture"}]}"""
              }
            }
          }
        controller.load("agent:main:work")
        advanceUntilIdle()
        assertEquals(listOf("previous"), controller.modelCatalog.value.map { it.id })
        controller.refreshCommands()
        runCurrent()
        assertEquals(2, reads)
        val lateRows = """{"models":[{"id":"late","name":"Late","provider":"fixture"}]}"""
        if (retained.isNotEmpty()) late.complete(lateRows)
        controller.handleGatewayEvent("chat.metadata.changed", payload)
        assertEquals(payload, retained, controller.modelCatalog.value.map { it.id })
        runCurrent()
        if (!late.isCompleted) late.complete(lateRows)
        advanceUntilIdle()
        assertEquals(3, reads)
        assertEquals("Could not refresh models. Tap Refresh to try again.", controller.errorText.value)
        assertEquals(payload, retained, controller.modelCatalog.value.map { it.id })
        controller.refresh()
        advanceUntilIdle()
        assertEquals(listOf("compatible"), controller.modelCatalog.value.map { it.id })
        assertTrue(controller.errorOffersRefresh.value)
        controller.refresh()
        advanceUntilIdle()
        assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
        assertNull(controller.errorText.value)
      }
    }

  @Test
  fun unrelatedConfigRefreshesHistoryWithoutDiscardingExplicitDiscovery() =
    runTest {
      val discovery = CompletableDeferred<String>()
      var reads = 0
      val (controller, requests) =
        chatControllerTestSetup {
          respond("models.list") {
            when (++reads) {
              1 -> """{"models":[{"id":"previous","name":"Previous","provider":"fixture"}]}"""
              2 -> discovery.await()
              else -> throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "catalog unavailable", retryable = true))
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      controller.refresh()
      advanceUntilIdle()
      val historyReads = requests.count { it.first == "chat.history" }
      assertEquals(listOf(null, JsonPrimitive(true)), catalogRefreshFlags(requests))
      controller.handleGatewayEvent("config.changed", """{"changedPaths":["ui.prefs.chatShowThinking"]}""")
      runCurrent()
      discovery.complete("""{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
      advanceUntilIdle()
      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      assertEquals(historyReads + 1, requests.count { it.first == "chat.history" })
      assertEquals(2, reads)
      assertFalse(controller.modelDiscoveryRetrying.value)
      assertNull(controller.errorText.value)
      controller.handleGatewayEvent("config.changed", """{"changedPaths":["ui.prefs.chatShowThinking","models.providers"]}""")
      advanceUntilIdle()
      assertEquals(3, reads)
      assertTrue(controller.errorOffersRefresh.value)
    }

  @Test
  fun configChangeRefreshesTheWarmCatalogOnceAndRejectsStaleRows() =
    runTest {
      val late = CompletableDeferred<String>()
      var reads = 0
      val (controller, requests) =
        chatControllerTestSetup {
          respond("models.list") {
            when (++reads) {
              1 -> """{"models":[{"id":"previous","name":"Previous","provider":"fixture"}]}"""
              2 -> """{"models":[{"id":"current","name":"Current","provider":"fixture"}]}"""
              3 -> late.await()
              4 -> throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "catalog read failed", retryable = true))
              else -> """{"models":[]}"""
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      assertEquals(listOf("previous"), controller.modelCatalog.value.map { it.id })
      controller.handleGatewayEvent("config.changed", "{}")
      advanceUntilIdle()
      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      assertEquals(2, reads)
      controller.refreshCommands()
      runCurrent()
      assertEquals(3, reads)
      controller.handleGatewayEvent("config.changed", "{}")
      runCurrent()
      assertEquals(4, reads)
      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      late.complete("""{"models":[{"id":"stale","name":"Stale","provider":"fixture"}]}""")
      advanceUntilIdle()
      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      assertTrue(controller.errorOffersRefresh.value)
      controller.handleGatewayEvent("config.changed", "{}")
      advanceUntilIdle()
      assertTrue(controller.modelCatalog.value.isEmpty())
      assertNull(controller.errorText.value)
      assertEquals(5, reads)
      assertEquals(5, requests.count { it.first == "chat.metadata" })
      assertTrue(catalogRefreshFlags(requests).all { it == null })
    }

  @Test
  fun olderGatewayKeepsCommandsAndExplainsMissingCatalogCapability() =
    runTest {
      val (controller, requests) =
        chatControllerTestSetup {
          gatewayAdvertisesCapability = { false }
          respond("chat.metadata", """{"commands":[{"name":"new","textAliases":["/new"]}]}""")
        }
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(listOf("new"), controller.commands.value.map { it.name })
      assertFalse(requests.any { it.first == "models.list" })
      assertEquals("Update your Gateway to use session model choices.", controller.errorText.value)
    }

  @Test
  fun sessionCatalogOwnsChoicesAndEmptySuccessDoesNotRetry() =
    runTest {
      var empty = false
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.history", """{"messages":[],"sessionInfo":{"key":"agent:main:work","modelProvider":"fixture","model":"chat"}}""")
          respond("chat.metadata", """{"commands":[],"models":[{"id":"obsolete","provider":"other"}]}""")
          respond("models.list") {
            if (empty) {
              """{"models":[]}"""
            } else {
              """{"models":[{
          "id":"chat","name":"Chat","provider":"fixture","supportsFastMode":false,
          "thinkingLevels":[{"id":"off","label":"Off"},{"id":"deep","label":"Deep"}],
          "thinkingDefault":"deep","input":["text","image"]
        }]}"""
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()

      assertEquals(listOf("chat"), controller.modelCatalog.value.map { it.id })
      assertEquals(
        listOf("off", "deep"),
        controller.thinkingLevelSelection.value.options
          .map { it.id },
      )
      assertEquals("deep", controller.thinkingLevel.value)
      val params = chatControllerTestJson.parseToJsonElement(requests.single { it.first == "models.list" }.second!!).jsonObject
      assertEquals(JsonPrimitive("agent:main:work"), params["sessionKey"])
      assertEquals(JsonPrimitive("main"), params["agentId"])
      assertEquals(JsonPrimitive("configured"), params["view"])
      assertFalse("authProfileId" in params)

      empty = true
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals(emptyList<String>(), controller.modelCatalog.value.map { it.id })
      val reads = requests.count { it.first == "models.list" }
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      assertEquals(reads, requests.count { it.first == "models.list" })
    }

  @Test
  fun catalogReadPreservesOrderAndEmptyFoldersButRetiresAnOldGatewayResponse() =
    runTest {
      var owner = ChatCacheScope("first", 1)
      val late = CompletableDeferred<String>()
      var delayRead = false
      val (controller, requests) =
        chatControllerTestSetup {
          cacheScope = { owner }
          respond("sessions.groups.list") {
            if (delayRead) {
              late.await()
            } else {
              """{"groups":[{"name":"Empty","position":1},{"name":"Work","position":0}],"sectionOrder":["category:Empty","ungrouped","category:Work"]}"""
            }
          }
        }
      controller.handleGatewayEvent("sessions.changed", """{"reason":"groups"}""")
      advanceUntilIdle()
      assertTrue(requests.any { it.first == "sessions.groups.list" })
      assertEquals(listOf("Work", "Empty"), controller.sessionGroupCatalog.value.names)
      assertEquals(listOf("category:Empty", "ungrouped", "category:Work"), controller.sessionGroupCatalog.value.sectionOrder)
      delayRead = true
      controller.refreshSessionGroups()
      runCurrent()
      controller.onGatewayScopeChanging()
      owner = ChatCacheScope("second", 2)
      late.complete("""{"groups":[{"name":"Stale","position":0}]}""")
      advanceUntilIdle()
      assertEquals(emptyList<String>(), controller.sessionGroupCatalog.value.names)
      assertTrue(requests.all { !it.first.startsWith("sessions.groups.") || it.first == "sessions.groups.list" })
    }

  @Test
  fun rosterPagesAndRefreshRetainMembersBeyondTheFirstWindow() =
    runTest {
      var unavailable = false
      val (controller, requests) =
        chatControllerTestSetup {
          respond("sessions.list") { raw ->
            if (unavailable) error("UNAVAILABLE")
            val params = chatControllerTestJson.parseToJsonElement(raw!!).jsonObject
            val offset = params["offset"]?.toString()?.toInt() ?: 0
            val limit = params["limit"]?.toString()?.toInt() ?: 200
            val end = minOf(offset + limit, 205)
            val rows = (offset until end).joinToString(",") { """{"key":"agent:main:item-$it","category":"Work"}""" }
            """{"sessions":[$rows],"hasMore":${end < 205},"nextOffset":$end,"totalCount":205}"""
          }
        }
      controller.refreshSessions(limit = 200)
      advanceUntilIdle()
      assertEquals(200, controller.sessions.value.size)
      assertTrue(controller.sessionRosterHasMore.value)
      unavailable = true
      assertFalse(controller.loadMoreSessions())
      assertTrue(controller.sessionRosterLoadFailed.value)
      assertFalse(controller.sessionRosterLoadingMore.value)
      assertEquals(200, controller.sessions.value.size)
      assertTrue(controller.sessionRosterHasMore.value)
      unavailable = false
      assertTrue(controller.loadMoreSessions())
      assertFalse(controller.sessionRosterLoadFailed.value)
      assertEquals(205, controller.sessions.value.size)
      assertFalse(controller.sessionRosterHasMore.value)
      controller.refreshSessions(limit = 200)
      advanceUntilIdle()
      assertEquals(205, controller.sessions.value.size)
      val last = requests.last { it.first == "sessions.list" }.second!!
      assertEquals(JsonPrimitive(400), chatControllerTestJson.parseToJsonElement(last).jsonObject["limit"])
    }

  @Test
  fun metadataRejectionNamesMetadataAndKeepsModelChoices() =
    runTest {
      var metadataRejected = false
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.metadata") {
            if (metadataRejected) throw supersededMetadataRead()
            """{"commands":[]}"""
          }
          respond("models.list", """{"models":[{"id":"current","name":"Current","provider":"fixture"}]}""")
        }
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val acceptedChoices = controller.modelCatalog.value
      assertEquals(listOf("current"), acceptedChoices.map { it.id })
      val catalogReads = requests.count { it.first == "models.list" }

      metadataRejected = true
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals("Could not refresh chat metadata. Tap Refresh to try again.", controller.errorText.value)
      assertEquals("A rejected metadata read never reaches the catalog", catalogReads, requests.count { it.first == "models.list" })
      assertEquals(acceptedChoices, controller.modelCatalog.value)

      metadataRejected = false
      controller.refresh()
      advanceUntilIdle()
      assertNull(controller.errorText.value)
      assertEquals(acceptedChoices, controller.modelCatalog.value)
    }

  @Test
  fun catalogFailuresReplaceRecoveredMetadataNotice() =
    runTest {
      var metadataRejected = false
      var catalog = "ok"
      val controller =
        createScriptedChatController {
          respond("chat.metadata") {
            if (metadataRejected) throw supersededMetadataRead()
            """{"commands":[]}"""
          }
          respond("models.list") {
            if (catalog == "throws") error("catalog unavailable")
            """{"refreshFailed":${catalog == "refreshFailed"},"models":[{"id":"current","name":"Current","provider":"fixture"}]}"""
          }
        }
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val acceptedChoices = controller.modelCatalog.value

      metadataRejected = true
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals("Could not refresh chat metadata. Tap Refresh to try again.", controller.errorText.value)

      metadataRejected = false
      catalog = "refreshFailed"
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals(
        "Some models could not be refreshed. Available models can still be selected. Tap Refresh to retry.",
        controller.errorText.value,
      )
      assertEquals(acceptedChoices, controller.modelCatalog.value)

      catalog = "ok"
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertNull(controller.errorText.value)

      catalog = "throws"
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals("Could not refresh models. Tap Refresh to try again.", controller.errorText.value)
      assertEquals(acceptedChoices, controller.modelCatalog.value)
    }

  @Test
  fun catalogDiagnosticsKeepChoicesAndClearOnRecovery() =
    runTest {
      val model = """{"id":"current","name":"Current","provider":"fixture","available":true}"""
      var response = """{"models":[$model]}"""
      val controller = createScriptedChatController { respond("models.list") { response } }
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      val acceptedChoices = controller.modelCatalog.value
      assertEquals(1, acceptedChoices.size)

      for ((diagnostics, warning) in listOf(
        """"refreshFailures":[{"acquisition":"provider","provider":"fixture"}]""" to
          "Some models could not be refreshed (fixture). Available models can still be selected. Tap Refresh to retry.",
        """"refreshFailures":[{"acquisition":"native"}]""" to
          "Native model discovery failed. Available models can still be selected. Tap Refresh to retry.",
        """"refreshFailures":[{"acquisition":"provider"}],"providerOutcomes":[{"provider":"hidden","status":"unavailable"}]""" to
          "Some models could not be refreshed. Available models can still be selected. Tap Refresh to retry.",
        """"providerOutcomes":[{"provider":"fixture","status":"unavailable"}]""" to
          "Some models could not be refreshed (fixture). Available models can still be selected. Tap Refresh to retry.",
        """"providerOutcomes":[{"provider":"sibling","status":"unavailable"}]""" to
          "Some models could not be refreshed. Available models can still be selected. Tap Refresh to retry.",
      )) {
        response = """{"models":[$model],"refreshFailed":true,$diagnostics}"""
        controller.handleGatewayEvent("chat.metadata.changed", "{}")
        advanceUntilIdle()
        assertEquals(warning, controller.errorText.value)
        assertEquals(acceptedChoices, controller.modelCatalog.value)
      }

      response = """{"models":[$model],"providerOutcomes":[{"provider":"fixture","status":"auth-rejected"}]}"""
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertNull(controller.errorText.value)
      assertEquals(acceptedChoices, controller.modelCatalog.value)

      response = """{"models":[],"refreshFailed":true}"""
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      assertEquals("Could not refresh models. Tap Refresh to try again.", controller.errorText.value)
      assertTrue(controller.modelCatalog.value.isEmpty())
    }

  @Test
  fun explicitRefreshRetriesModelDiscovery() =
    runTest {
      var refreshFailed = true
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.history", """{"messages":[],"sessionInfo":{"key":"agent:main:work","modelProvider":"fixture","model":"chat"}}""")
          respond("chat.metadata", """{"commands":[]}""")
          respond("models.list") {
            """{"refreshFailed":$refreshFailed,"models":[{"id":"chat","name":"Chat","provider":"fixture"}]}"""
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      assertEquals(
        "Some models could not be refreshed. Available models can still be selected. Tap Refresh to retry.",
        controller.errorText.value,
      )
      assertTrue(catalogRefreshFlags(requests).all { it == null })

      refreshFailed = false
      controller.refresh()
      advanceUntilIdle()

      assertEquals(JsonPrimitive(true), catalogRefreshFlags(requests).last())
      assertNull(controller.errorText.value)
      assertEquals(listOf("chat"), controller.modelCatalog.value.map { it.id })
    }

  @Test
  fun passiveCatalogReadsDoNotForceModelDiscoveryAndWarningOffersRefresh() =
    runTest {
      var refreshFailed = true
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.history", """{"messages":[],"sessionInfo":{"key":"agent:main:work","modelProvider":"fixture","model":"chat"}}""")
          respond("chat.metadata", """{"commands":[]}""")
          respond("models.list") {
            """{"refreshFailed":$refreshFailed,"models":[{"id":"chat","name":"Chat","provider":"fixture"}]}"""
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      controller.handleGatewayEvent("chat.metadata.changed", "{}")
      advanceUntilIdle()
      controller.handleGatewayEvent("health", null)
      advanceUntilIdle()
      controller.refresh(retryModelDiscovery = false)
      advanceUntilIdle()

      val passiveFlags = catalogRefreshFlags(requests)
      assertTrue(passiveFlags.size >= 3)
      assertTrue(passiveFlags.all { it == null })
      assertTrue(controller.errorOffersRefresh.value)

      refreshFailed = false
      controller.refresh()
      advanceUntilIdle()

      assertNull(controller.errorText.value)
      assertFalse(controller.errorOffersRefresh.value)
    }

  @Test
  fun chatErrorsOfferRefreshOnlyForCatalogNotices() =
    runTest {
      val (controller, _) =
        chatControllerTestSetup {
          gatewayAdvertisesCapability = { false }
          respond("chat.history", """{"messages":[],"sessionInfo":{"key":"agent:main:work","modelProvider":"fixture","model":"chat"}}""")
          respond("chat.metadata", """{"commands":[]}""")
        }
      controller.load("agent:main:work")
      advanceUntilIdle()

      assertEquals("Update your Gateway to use session model choices.", controller.errorText.value)
      assertFalse(controller.errorOffersRefresh.value)
    }

  @Test
  fun explicitRefreshCoalescesUntilDiscoveryAnswers() =
    runTest {
      val retryResponse = CompletableDeferred<String>()
      val warning = """{"refreshFailed":true,"models":[{"id":"chat","name":"Chat","provider":"fixture"}]}"""
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.history", """{"messages":[],"sessionInfo":{"key":"agent:main:work","modelProvider":"fixture","model":"chat"}}""")
          respond("chat.metadata", """{"commands":[]}""")
          respond("models.list") { params ->
            val retry = chatControllerTestJson.parseToJsonElement(params!!).jsonObject["refresh"] == JsonPrimitive(true)
            if (retry) retryResponse.await() else warning
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      controller.refresh(retryModelDiscovery = false)
      advanceUntilIdle()
      assertFalse(controller.modelDiscoveryRetrying.value)

      controller.refresh()
      runCurrent()
      assertTrue(controller.modelDiscoveryRetrying.value)
      controller.refresh()
      runCurrent()
      retryResponse.complete(warning)
      advanceUntilIdle()
      assertEquals(1, catalogRefreshFlags(requests).count { it == JsonPrimitive(true) })
      assertFalse(controller.modelDiscoveryRetrying.value)
      assertTrue(controller.errorOffersRefresh.value)
      assertEquals(listOf("chat"), controller.modelCatalog.value.map { it.id })

      controller.refresh()
      advanceUntilIdle()
      assertEquals(2, catalogRefreshFlags(requests).count { it == JsonPrimitive(true) })
    }

  @Test
  fun metadataChangePreservesAnUnsentDiscoveryRetry() =
    runTest {
      val metadata = CompletableDeferred<String>()
      var holdNext = false
      val (controller, requests) =
        chatControllerTestSetup {
          respond("chat.metadata") {
            if (holdNext) {
              holdNext = false
              metadata.await()
            } else {
              """{"commands":[]}"""
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      holdNext = true
      controller.refresh()
      runCurrent()
      controller.handleGatewayEvent("chat.metadata.changed", """{"commandsChanged":true,"modelCatalogChanged":false}""")
      runCurrent()
      metadata.complete("""{"commands":[]}""")
      advanceUntilIdle()

      assertFalse(holdNext)
      assertEquals(1, catalogRefreshFlags(requests).count { it == JsonPrimitive(true) })
      assertFalse(controller.modelDiscoveryRetrying.value)
    }

  @Test
  fun invalidationAfterDiscoveryDispatchReadsFreshStateWithoutForcingTwice() {
    checkDiscoveryInvalidation("chat.metadata.changed", """{"modelCatalogChanged":true}""")
    checkDiscoveryInvalidation("config.changed", """{"changedPaths":["auth.profiles"]}""")
  }

  private fun checkDiscoveryInvalidation(
    event: String,
    payload: String,
  ) {
    runTest {
      val discovery = CompletableDeferred<String>()
      val fresh = CompletableDeferred<String>()
      var initial = true
      val (controller, requests) =
        chatControllerTestSetup {
          respond("models.list") { params ->
            if (chatControllerTestJson.parseToJsonElement(params!!).jsonObject["refresh"] == JsonPrimitive(true)) {
              discovery.await()
            } else if (initial) {
              """{"models":[{"provider":"fixture","id":"initial","name":"Initial"}]}"""
            } else {
              fresh.await()
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      initial = false
      requests.clear()
      controller.refresh()
      runCurrent()
      controller.handleGatewayEvent(event, payload)
      runCurrent()
      controller.refresh()
      runCurrent()
      discovery.complete("""{"models":[{"provider":"fixture","id":"old","name":"Old"}]}""")
      runCurrent()
      val modelsWhileRefreshing = controller.modelCatalog.value.map { it.id }
      fresh.complete("""{"models":[{"provider":"fixture","id":"current","name":"Current"}]}""")
      advanceUntilIdle()

      assertEquals(listOf("initial"), modelsWhileRefreshing)
      assertEquals(listOf(JsonPrimitive(true), null), catalogRefreshFlags(requests))
      assertEquals(listOf("current"), controller.modelCatalog.value.map { it.id })
      assertFalse(controller.modelDiscoveryRetrying.value)
    }
  }

  @Test
  fun switchingChatsRetiresTheRetryAndDoesNotRejoinItOnReturn() =
    runTest {
      val old = CompletableDeferred<String>()
      val current = CompletableDeferred<String>()
      var attempts = 0
      val (controller, _) =
        chatControllerTestSetup {
          respond("models.list") { params ->
            if (chatControllerTestJson.parseToJsonElement(params!!).jsonObject["refresh"] == JsonPrimitive(true)) {
              if (++attempts == 1) old.await() else current.await()
            } else {
              """{"refreshFailed":true,"models":[]}"""
            }
          }
        }
      controller.load("agent:main:work")
      advanceUntilIdle()
      controller.refresh()
      runCurrent()
      controller.switchSession("agent:main:other")
      runCurrent()
      val busyInOtherChat = controller.modelDiscoveryRetrying.value
      controller.switchSession("agent:main:work")
      runCurrent()
      controller.refresh()
      runCurrent()
      old.complete("""{"models":[{"provider":"fixture","id":"old","name":"Old"}]}""")
      runCurrent()
      val busyAfterOldReply = controller.modelDiscoveryRetrying.value
      current.complete("""{"models":[{"provider":"fixture","id":"new","name":"New"}]}""")
      advanceUntilIdle()

      assertFalse(busyInOtherChat)
      assertEquals(2, attempts)
      assertTrue(busyAfterOldReply)
      assertFalse(controller.modelDiscoveryRetrying.value)
      assertEquals(listOf("new"), controller.modelCatalog.value.map { it.id })
    }

  private fun supersededMetadataRead() =
    GatewayRequestRejected(
      ErrorShape("UNAVAILABLE", "Session changed while preparing its metadata. Retry the request."),
    )

  private fun catalogRefreshFlags(requests: List<Pair<String, String?>>) =
    requests
      .filter { it.first == "models.list" }
      .map { chatControllerTestJson.parseToJsonElement(it.second!!).jsonObject["refresh"] }
}
