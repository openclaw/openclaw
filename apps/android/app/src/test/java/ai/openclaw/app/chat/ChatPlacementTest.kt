package ai.openclaw.app.chat

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ChatPlacementTest {
  private fun placement(fields: String) = checkNotNull(parseChatPlacement(chatControllerTestJson.parseToJsonElement("{$fields}")))

  @Test
  fun retryPreparesTheWorkspaceWithoutSendingAndUnlocksOnlyWhenItIsActive() =
    runTest {
      var row = """"state":"failed","generation":3,"profileId":"studio","recoveryError":"No capacity","recoveryAction":"restart""""
      val reply = CompletableDeferred<String>()
      val calls = mutableListOf<String>()
      val controller =
        backgroundScope.createChatController(
          requestGateway = { method, params ->
            calls += method
            when (method) {
              "sessions.list" -> {
                """{"sessions":[{"key":"agent:main:main","sessionId":"s","updatedAt":1,"placement":{$row}}]}"""
              }

              "sessions.dispatch" -> {
                assertTrue(params.orEmpty().contains("\"profileId\":\"studio\""))
                reply.await()
              }

              else -> {
                emptyChatGatewayResponse(method)
              }
            }
          },
        )
      controller.switchSession("agent:main:main", "main")
      controller.refreshSessions()
      runCurrent()

      fun saved() =
        controller.sessions.value
          .single()
          .placement

      fun start() = controller.workspaceStarts.value["s"]
      assertEquals(ChatPlacementNotice.FailedWithRetry, chatPlacementNotice(saved(), start()))
      assertTrue(chatPlacementBlocksSend(saved(), start()))

      controller.restartWorkspace()
      controller.restartWorkspace()
      runCurrent()
      assertEquals(1, calls.count { it == "sessions.dispatch" })
      assertEquals(ChatPlacementNotice.Starting, chatPlacementNotice(saved(), start()))
      assertTrue(chatPlacementBlocksSend(saved(), start()))

      row = """"state":"active","generation":4"""
      reply.complete("{}")
      runCurrent()
      assertEquals(ChatPlacementNotice.Ready, chatPlacementNotice(saved(), start()))
      assertFalse(chatPlacementBlocksSend(saved(), start()))
      assertFalse("chat.send" in calls)
    }

  @Test
  fun finalFailuresOfferNoRetryAndIncompleteReportsStayHidden() {
    val failed = placement(""""state":"failed","generation":1,"recoveryAction":"stop-first"""")
    assertEquals(ChatPlacementNotice.Unavailable, chatPlacementNotice(failed, null))
    assertTrue(chatPlacementBlocksSend(failed, null))
    val recovers = placement(""""state":"failed","generation":1,"retryOnSend":true""")
    assertFalse("The next message is the only way to recover this workspace", chatPlacementBlocksSend(recovers, null))
    assertNull(placement(""""state":"active","diskSpace":{"status":"warning"}""").disk)
    assertNull(placement(""""state":"active","workspaceResultConflict":{"paths":["a",""],"stagedResultRef":"r"}""").conflict)
  }
}
