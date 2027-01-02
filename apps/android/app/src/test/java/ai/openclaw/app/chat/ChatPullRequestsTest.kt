package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatPullRequestsTest {
  private val key = "agent:main:launch"

  private fun pullRequest(
    number: Int,
    state: String,
  ) = """{"number":$number,"owner":"openclaw","repo":"demo","title":"Demo $number","url":"https://github.com/openclaw/demo/pull/$number","state":"$state"}"""

  @Test
  fun openedPullRequestsStayLinkedUntilTheReaderChanges() =
    runTest {
      val feed = ChatPullRequests(this, Json { ignoreUnknownKeys = true })
      feed.connect(GatewaySession.RequestLease("gateway", advertisedMethods = setOf("controlUi.sessionPullRequests.subscribe")) { _, _, _, _ -> "{}" }, null)
      feed.show(ChatComposerOwner("gateway", "main", key))

      fun linked() =
        feed.state.value.items
          .map { it.number to it.state }

      fun receive(snapshot: String) = feed.handleEvent("controlUi.sessionPullRequests.changed", """{"sessions":{"$key":$snapshot}}""")
      val receipt = """{"number":2,"owner":"openclaw","repo":"demo","branch":"fix","url":"https://github.com/openclaw/demo/pull/2"}"""

      receive("""{"status":"ready","pullRequests":[${pullRequest(1, "merged")}],"taskPullRequests":[$receipt]}""")
      assertEquals(listOf(2 to "", 1 to "merged"), linked())
      receive("""{"status":"ready","pullRequests":[],"taskPullRequests":[${receipt.dropLast(1)},"pullRequest":${pullRequest(2, "open")}}]}""")
      assertEquals(listOf(2 to "open"), linked())
      receive("""{"status":"ready","branchRead":false,"pullRequests":[],"taskPullRequests":[$receipt]}""")
      assertEquals(listOf(2 to "open"), linked())
      feed.handleEvent("sessions.changed", """{"reason":"profile-identity"}""")
      assertEquals(emptyList<Pair<Int, String>>(), linked())
    }
}
