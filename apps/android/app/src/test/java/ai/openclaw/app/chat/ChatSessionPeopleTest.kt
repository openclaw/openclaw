package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatSessionPeopleTest {
  private val json = Json { ignoreUnknownKeys = true }
  private val calls = mutableListOf<Pair<String, String?>>()
  private var refuseAccess = false

  private fun lease() =
    GatewaySession.RequestLease(
      endpointStableId = "gateway",
      advertisedMethods = setOf("system-presence", "sessions.viewers.set", "session.members.listEvidence", "session.typing", "session.members.add", "session.members.setAccess"),
    ) { method, params, _, enqueue ->
      enqueue {}
      calls += method to params
      when (method) {
        "system-presence" -> {
          """[${presence("ana", "Ana", "agent:main:launch")},${presence("bo", "Bo", "agent:main:other")},${presence("me", "Me", null)}]"""
        }

        "session.members.listEvidence" -> {
          """{"role":"owner","owner":{"id":"me"},"members":[{"identityId":"bo","access":"suggest"}],"identities":[{"id":"bo","label":"Bo"},{"id":"cy","label":"Cy"}],
          "permissions":[{"identityId":"bo","invitation":"member","level":"suggest","options":["suggest","read"]},{"identityId":"cy","invitation":"available","level":"send","options":["send","read"]}]}"""
        }

        "session.members.add" -> {
          check(!refuseAccess)
          "{}"
        }

        else -> {
          "{}"
        }
      }
    }

  private fun presence(
    id: String,
    name: String,
    session: String?,
  ) = """{"user":{"id":"$id","identity":{"type":"profile","id":"$id"},"name":"$name"},"watchedSessions":[${session?.let { "\"$it\"" }.orEmpty()}]}"""

  private val target = ChatPeopleTarget("agent:main:launch", "main", "session-1")

  private fun viewerNames(people: ChatSessionPeople) = people.state.value.let { state -> state.viewers.map { it.name } }

  @Test
  fun viewingSeparatesPeopleInThisChatFromPeopleWithAccessAndEndsOffline() =
    runTest {
      val people = ChatSessionPeople(this, json) { testScheduler.currentTime }
      people.setViewer("me")
      people.show(target, visible = true)
      people.connect(lease(), routing = null, hasMultiplePeople = true)
      advanceUntilIdle()

      val shown = people.state.value
      assertEquals(listOf("Ana"), shown.viewers.map { it.name })
      assertEquals(listOf("Me" to ChatAccess.Owner, "Ana" to null, "Bo" to ChatAccess.Suggest), shown.people.map { it.name to it.access })
      assertEquals("""{"sessionKeys":["agent:main:launch"]}""", calls.last { it.first == "sessions.viewers.set" }.second)

      people.handleEvent("presence", """{"reset":true,"version":4,"keys":["1"],"presence":[${presence("ana", "Ana", "agent:main:launch")}]}""")
      people.handleEvent(
        "presence",
        """{"base":4,"version":5,"upsert":[{"key":"1","set":{},"unset":["watchedSessions"]},{"key":"2","presence":${presence("bo", "Bo", "agent:main:launch")}}],"remove":[],"order":["1","2"]}""",
      )
      assertEquals(listOf("Bo"), viewerNames(people))
      people.handleEvent("presence", """{"base":8,"version":9,"upsert":[],"remove":["2"],"order":["1"]}""")
      advanceUntilIdle()
      assertEquals(listOf("Ana"), viewerNames(people))

      people.show(target, visible = false)
      advanceUntilIdle()
      assertEquals("""{"sessionKeys":[]}""", calls.last { it.first == "sessions.viewers.set" }.second)
      people.disconnect()
      assertTrue(
        people.state.value.viewers
          .isEmpty(),
      )
    }

  @Test
  fun typingNeverCarriesTheDraftAndExpiresWithoutAStopSignal() =
    runTest {
      val people = ChatSessionPeople(this, json) { testScheduler.currentTime }
      people.setViewer("me")
      people.show(target, visible = true)
      people.connect(lease(), routing = null, hasMultiplePeople = true)
      advanceUntilIdle()

      people.setTyping(true)
      people.setTyping(true)
      runCurrent()
      val sent = calls.filter { it.first == "session.typing" }
      assertEquals(listOf("""{"sessionKey":"agent:main:launch","agentId":"main","sessionId":"session-1","typing":true}"""), sent.map { it.second })

      fun typing(session: String) = """{"sessionKey":"agent:main:launch","sessionId":"$session","agentId":"main","actor":{"id":"ana","label":"Ana"},"typing":true,"ts":1}"""
      people.handleEvent("session.typing", typing("session-0"))
      assertEquals(emptyList<String>(), people.state.value.typing)
      people.handleEvent("session.typing", typing("session-1"))
      assertEquals(listOf("Ana"), people.state.value.typing)
      advanceTimeBy(2_600)
      assertEquals(emptyList<String>(), people.state.value.typing)
    }

  @Test
  fun accessChangesOnlyAfterTheGatewayAcceptsAnAllowedLevel() =
    runTest {
      val people = ChatSessionPeople(this, json) { testScheduler.currentTime }

      fun candidates(state: ChatPeople) = state.candidates.map { it.name }
      people.setViewer("me")
      people.show(target, visible = true)
      people.connect(lease(), routing = null, hasMultiplePeople = true)
      advanceUntilIdle()
      assertEquals(listOf("Cy"), candidates(people.state.value))

      assertFalse(people.setAccess(target, "cy", ChatAccess.Suggest, invite = true))
      refuseAccess = true
      assertFalse(people.setAccess(target, "cy", ChatAccess.Read, invite = true))
      assertEquals(listOf("Cy"), candidates(people.state.value))
      refuseAccess = false
      assertTrue(people.setAccess(target, "cy", ChatAccess.Read, invite = true))
      assertEquals("""{"sessionKey":"agent:main:launch","agentId":"main","identityId":"cy","access":"read"}""", calls.last { it.first == "session.members.add" }.second)
    }

  @Test
  fun participantWaitsWithoutActionsUntilTheApprovalEnds() =
    runTest {
      val people = ChatSessionPeople(this, json) { testScheduler.currentTime }
      people.show(target, visible = true)
      people.connect(lease(), routing = null, hasMultiplePeople = true)
      advanceUntilIdle()

      fun approval(
        status: String,
        updated: Long,
      ) = """{"sessionKey":"agent:main:launch","updatedAtMs":$updated,"phase":"participant","approvalId":"a","runId":"r","participantId":"me","status":"$status","expiresAtMs":60000}"""
      people.handleEvent("session.approval", approval("pending", 1))
      assertTrue(people.state.value.waitingForOwner)
      people.handleEvent("session.approval", approval("terminal", 2))
      assertFalse(people.state.value.waitingForOwner)
      people.handleEvent("session.approval", approval("pending", 3))
      advanceTimeBy(60_001)
      assertFalse(people.state.value.waitingForOwner)
    }
}
