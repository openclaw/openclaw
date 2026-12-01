package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import androidx.room3.Room
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.nio.file.Files

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatControllerReceiptUpgradeTest {
  @Test
  fun diskReopenParksRotatedAcceptedInputButPreservesSameSessionCustody() =
    runTest {
      for (rotated in listOf(true, false)) {
        val dbDir = Files.createTempDirectory("outbox-rotation-proof")
        val dbPath = dbDir.resolve("client-state.db").toFile().absolutePath
        val queryContext = coroutineContext.minusKey(Job)

        fun openDb() =
          Room
            .databaseBuilder(RuntimeEnvironment.getApplication(), ClientStateDatabase::class.java, dbPath)
            .setQueryCoroutineContext(queryContext)
            .build()
        val requests = mutableListOf<Pair<String, JsonObject>>()
        var historyGate: CompletableDeferred<Unit>? = null
        var response = """{"sessionId":"physical-1","messages":[],"inputReceipts":[{"runId":"original","state":"pending","queued":true}]}"""

        fun controller(
          outbox: ChatCommandOutbox,
          scope: CoroutineScope,
        ) = ChatController(
          scope = scope,
          json = chatControllerTestJson,
          commandOutbox = outbox,
          cacheScope = { ChatCacheScope("gateway-test", 1L) },
          gatewayAdvertisesCapability = { it == "chat-input-custody-v1" },
          requestGateway = { method, params ->
            val input = params?.let { chatControllerTestJson.parseToJsonElement(it) as JsonObject } ?: JsonObject(emptyMap())
            requests += method to input
            when (method) {
              "chat.history" -> {
                historyGate?.await()
                response
              }

              "chat.send" -> {
                """{"runId":"execution-alias","status":"started"}"""
              }

              else -> {
                emptyChatGatewayResponse(method)
              }
            }
          },
        )
        val firstScope = CoroutineScope(backgroundScope.coroutineContext + Job(backgroundScope.coroutineContext[Job]))
        val firstDb = openDb()
        try {
          val firstOutbox = RoomChatCommandOutbox(firstDb)
          val first = controller(firstOutbox, firstScope)
          first.load("agent:main:queue")
          runCurrent()
          // Kill after saving the ACK, before the next history response can reconcile it.
          historyGate = CompletableDeferred()
          assertTrue(first.sendMessageAwaitAcceptance("original text", "off", emptyList(), idempotencyKey = "original"))
          runCurrent()
          assertEquals(ChatOutboxStatus.Accepted, firstOutbox.load("gateway-test").single().status)
          firstOutbox.enqueue("gateway-test", "agent:main:queue", "later text", "off", System.currentTimeMillis(), ownerAgentId = "main", idempotencyKey = "successor")
        } finally {
          firstScope.cancel()
          runCurrent()
          firstDb.close()
        }
        historyGate = null
        if (rotated) response = """{"sessionId":"physical-2","messages":[],"inputReceipts":[]}"""
        val reopenedDb = openDb()
        val reopenedScope = CoroutineScope(backgroundScope.coroutineContext + Job(backgroundScope.coroutineContext[Job]))
        try {
          val reopenedOutbox = RoomChatCommandOutbox(reopenedDb)
          val reopened = controller(reopenedOutbox, reopenedScope)
          reopened.load("agent:main:queue")
          runCurrent()
          advanceTimeBy(751)
          runCurrent()
          val head = reopenedOutbox.load("gateway-test").single { it.id == "original" }
          assertEquals(if (rotated) ChatOutboxStatus.Failed else ChatOutboxStatus.Accepted, head.status)
          val sends = requests.filter { it.first == "chat.send" }.map { (_, p) -> (p.getValue("idempotencyKey") as JsonPrimitive).content }
          assertEquals(if (rotated) listOf("original", "successor") else listOf("original"), sends)
          assertEquals(if (rotated) OUTBOX_DELIVERY_UNCONFIRMED_ERROR else null, chatOutboxDisplayError(head.lastError))
        } finally {
          reopenedScope.cancel()
          runCurrent()
          reopenedDb.close()
          dbDir.toFile().deleteRecursively()
        }
      }
    }

  @Test
  fun preUpgradeDiskOutboxDatabaseLoadsAndReconcilesOriginalIdsAfterUpgrade() =
    runTest {
      val dbDir = Files.createTempDirectory("outbox-upgrade-proof")
      val dbPath = dbDir.resolve("client-state.db").toFile().absolutePath
      val queryContext = coroutineContext.minusKey(Job)
      val now = System.currentTimeMillis()
      val preUpgradeDb =
        Room
          .databaseBuilder(RuntimeEnvironment.getApplication(), ClientStateDatabase::class.java, dbPath)
          .setQueryCoroutineContext(queryContext)
          .build()
      try {
        val legacyOutbox = RoomChatCommandOutbox(preUpgradeDb)
        val accepted =
          (
            legacyOutbox.enqueue(
              gatewayId = "gateway-test",
              sessionKey = "agent:main:queue",
              text = "legacy accepted",
              thinkingLevel = "off",
              nowMs = now - 3_000,
              ownerAgentId = "main",
              idempotencyKey = "pre-accepted",
            ) as ChatOutboxEnqueueResult.Queued
          ).item
        legacyOutbox.updateStatusIfAttempt(accepted.id, accepted.attemptVersion, ChatOutboxStatus.Accepted, 0, null)
        val failed =
          (
            legacyOutbox.enqueue(
              gatewayId = "gateway-test",
              sessionKey = "agent:main:queue",
              text = "legacy uncertain",
              thinkingLevel = "off",
              nowMs = now - 2_000,
              ownerAgentId = "main",
              idempotencyKey = "pre-failed",
            ) as ChatOutboxEnqueueResult.Queued
          ).item
        legacyOutbox.updateStatusIfAttempt(failed.id, failed.attemptVersion, ChatOutboxStatus.Failed, 0, OUTBOX_DELIVERY_UNCONFIRMED_ERROR)
      } finally {
        preUpgradeDb.close()
      }

      val upgradedDb =
        Room
          .databaseBuilder(RuntimeEnvironment.getApplication(), ClientStateDatabase::class.java, dbPath)
          .setQueryCoroutineContext(queryContext)
          .build()
      try {
        val requests = mutableListOf<Pair<String, JsonObject>>()
        var failSend: Throwable? = GatewayRequestOutcomeUnknown("socket closed before ACK")
        val controller =
          ChatController(
            scope = backgroundScope,
            json = chatControllerTestJson,
            commandOutbox = RoomChatCommandOutbox(upgradedDb),
            cacheScope = { ChatCacheScope("gateway-test", 1L) },
            gatewayAdvertisesCapability = { it == "chat-input-custody-v1" },
            requestGateway = { method, params ->
              val input = params?.let { chatControllerTestJson.parseToJsonElement(it) as JsonObject } ?: JsonObject(emptyMap())
              requests += method to input
              when (method) {
                "chat.history" -> {
                  """{"sessionId":"physical-1","messages":[],"inputReceipts":[{"runId":"pre-accepted","state":"consumed","consumedByEventId":"evt-legacy-1"}]}"""
                }

                "chat.send" -> {
                  failSend?.let { throw it }
                  """{"runId":"alias-1","status":"started"}"""
                }

                else -> {
                  emptyChatGatewayResponse(method)
                }
              }
            },
          )
        controller.load("agent:main:queue")
        runCurrent()
        val queriedIds =
          requests.filter { it.first == "chat.history" }.flatMap { (_, params) ->
            (params["inputRunIds"] as? JsonArray).orEmpty().map { (it as JsonPrimitive).content }
          }
        assertTrue("Expected chat.history inputRunIds to query stored pre-upgrade IDs, got $queriedIds", queriedIds.containsAll(listOf("pre-accepted", "pre-failed")))
        assertEquals(
          listOf("pre-failed"),
          controller.outboxItems.value
            .map { it.id },
        )
        assertEquals(0, requests.count { it.first == "chat.send" })
      } finally {
        upgradedDb.close()
        dbDir.toFile().deleteRecursively()
      }
    }
}
