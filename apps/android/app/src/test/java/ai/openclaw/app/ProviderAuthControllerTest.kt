package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.verbatimText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL

@OptIn(ExperimentalCoroutinesApi::class)
class ProviderAuthControllerTest {
  @Test
  fun onlyALoopbackRedirectWithAPortIsCaughtByThePhone() {
    fun loopback(
      redirect: String,
      type: String = "text",
      state: String = "&state=made-up",
      authChoice: String = "google/google-ai-ultra",
    ): ProviderLoopbackRedirect? {
      val page = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=$redirect$state"
      val step = """{"id":"paste","type":"$type","executor":"client","externalUrl":"$page"}"""
      return providerLoopbackRedirect(authChoice, Json.parseToJsonElement(step).jsonObject)
    }
    assertEquals(
      ProviderLoopbackRedirect("paste", 8787, "/oauth2callback", "made-up"),
      loopback("http%3A%2F%2F127.0.0.1%3A8787%2Foauth2callback"),
    )
    assertNull(loopback("http%3A%2F%2F127.0.0.1%3A1456%2Foauth-callback", authChoice = "chutes/chutes"))
    assertNull(loopback("http%3A%2F%2F127.0.0.1%3A8787%2Foauth2callback", state = ""))
    assertNull(loopback("http%3A%2F%2F127.0.0.1%2Foauth2callback"))
    assertNull(loopback("https%3A%2F%2Fgateway.example%2Foauth%2Fprovider%2Fcallback"))
    assertNull(loopback("com.googleusercontent.apps.1-x%3A%2Foauth2redirect"))
    assertNull(loopback("http%3A%2F%2F127.0.0.1%3A8787%2Foauth2callback", type = "note"))
  }

  @Test
  fun loopbackOnlyAnswersTheCurrentAttemptEvenWithABrowserPreconnection() =
    runBlocking {
      bindLoopbackRedirect(0)!!.use { server ->
        val port = server.localPort
        val expected = ProviderLoopbackRedirect("paste", port, "/oauth2callback", "s1")
        val answer = async { server.awaitLoopbackRedirect(expected, closeAuthTab = true) }

        suspend fun get(target: String) =
          withContext(Dispatchers.IO) {
            val connection = URL("http://127.0.0.1:$port$target").openConnection() as HttpURLConnection
            try {
              connection.instanceFollowRedirects = false
              connection.readTimeout = 3000
              connection.responseCode to connection.getHeaderField("Location")
            } finally {
              connection.disconnect()
            }
          }

        Socket("127.0.0.1", port).use {
          for (target in listOf("/favicon.ico", "/oauth2callback?code=test", "/oauth2callback?code=test&state=old", "/oauth2callback?state=s1")) {
            assertEquals(404 to null, get(target))
          }
          val current = "/oauth2callback?code=test&state=s1"
          assertEquals(302 to "ai.openclaw.signin://done", get(current))
          assertEquals("http://127.0.0.1:$port$current", answer.await())
          assertTrue(server.isClosed)
        }
      }
    }

  @Test
  fun cancellingAfterBindReleasesThePortBeforeTheCallerResumes() =
    runBlocking {
      val address = InetAddress.getByName("127.0.0.1")
      val port = ServerSocket(0, 1, address).use { it.localPort }
      val io = StandardTestDispatcher()
      val binding =
        launch(start = CoroutineStart.UNDISPATCHED) {
          bindLoopbackRedirect(port, io).use { error("Cancelled bind returned to its caller") }
        }

      io.scheduler.runCurrent()
      Socket(address, port).close()
      binding.cancelAndJoin()
      ServerSocket(port, 1, address).close()
    }

  @Test
  fun googleDenialReturnsToTheAppWithoutAnnouncingSuccess() =
    runBlocking {
      bindLoopbackRedirect(0)!!.use { server ->
        val port = server.localPort
        val page = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A$port%2Foauth2callback&state=current"
        val step = Json.parseToJsonElement("""{"id":"paste","type":"text","executor":"client","externalUrl":"$page"}""").jsonObject
        val expected = requireNotNull(providerLoopbackRedirect("google/google-ai-ultra", step))
        val answer = async { server.awaitLoopbackRedirect(expected, closeAuthTab = false) }
        val denial = "http://127.0.0.1:$port/oauth2callback?error=access_denied&state=current"
        val body =
          withContext(Dispatchers.IO) {
            URL(denial)
              .openConnection()
              .apply { readTimeout = 3000 }
              .getInputStream()
              .bufferedReader()
              .use { it.readText() }
          }
        assertTrue(body.contains("Return to OpenClaw to check your sign-in."))
        assertEquals(denial, answer.await())
      }
    }

  @Test
  fun billingRouteNoticeShowsWithASuccessfulSaveInsteadOfARefreshPrompt() =
    runTest {
      val fixture = Fixture(this)
      val notice = "Billing route changed for fixture/model: subscription -> metered API key."
      fixture.reply = { method, _ ->
        when (method) {
          "models.authStatus" -> {
            """{"ts":1,"providers":[{"provider":"fixture","displayName":"Fixture","status":"static","profiles":[]}],"providerCapabilities":[{"provider":"fixture","apiKeySupported":true,"quickApiKeySetup":true}]}"""
          }

          "models.authSetApiKey" -> {
            """{"provider":"fixture","profileId":"fixture:manual","billingRouteWarnings":["$notice"]}"""
          }

          else -> {
            error("Unexpected method: $method")
          }
        }
      }
      fixture.controller.refresh()
      runCurrent()
      fixture.controller.setApiKey("fixture", "fixture-secret")
      runCurrent()
      assertEquals(
        joinedNativeText("\n", listOf(nativeText("API key saved"), verbatimText(notice))),
        fixture.controller.state.value.noticeText,
      )
      assertNull(fixture.controller.state.value.errorText)
    }

  @Test
  fun removalNamesOnlyTheConfirmedAccountAndChecksRunOnlyOnRequest() =
    runTest {
      val fixture = Fixture(this)
      val calls = mutableListOf<Pair<String, JsonObject>>()
      var probe = """{"provider":"openai","status":"skipped","results":[]}"""
      fixture.reply = { method, params ->
        calls += method to params
        when (method) {
          "models.authLogout" -> """{"provider":"openai","removedProfiles":["one"],"abortedRunIds":[]}"""
          "models.probe" -> probe
          else -> AUTH
        }
      }
      fixture.controller.refresh()
      runCurrent()
      assertEquals(listOf("models.authStatus"), calls.map { it.first })

      fixture.controller.checkConnection("openai")
      runCurrent()
      assertEquals(ProviderProbe("openai", "no_account"), fixture.controller.state.value.probe)
      probe = """{"provider":"openai","status":"timeout","results":[{"label":"Profile one","status":"timeout"}]}"""
      fixture.controller.checkConnection("openai")
      runCurrent()
      assertEquals(ProviderProbe("openai", "timeout"), fixture.controller.state.value.probe)

      fixture.controller.removeSignIn("openai", "two")
      runCurrent()
      assertNull("Another account's removal is not this one's", fixture.controller.state.value.removedProfileId)
      calls.clear()
      fixture.controller.removeSignIn("openai", "one")
      runCurrent()
      assertEquals("one", fixture.controller.state.value.removedProfileId)
      assertEquals(listOf("models.authLogout", "models.authStatus"), calls.map { it.first })
      assertEquals(
        """["one"]""",
        calls
          .first()
          .second
          .getValue("profileIds")
          .toString(),
      )
      assertTrue(fixture.changed)
    }

  @Test
  fun expiredSignInCanStartAgainAndIgnoresTheOldBrowserReturn() =
    runTest {
      val fixture = Fixture(this)
      val answers = mutableListOf<String>()
      var expire = false
      fixture.reply = { method, params ->
        when (method) {
          "models.authLogin" -> {
            STEP
          }

          "wizard.next" -> {
            if (expire) {
              throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "wizard not found", GatewayErrorDetails("WIZARD_NOT_FOUND", false, null)))
            } else {
              answers += params.toString()
              """{"done":true,"status":"cancelled","error":"cancelled"}"""
            }
          }

          else -> {
            AUTH
          }
        }
      }
      fixture.controller.start("plugin/returned-choice")
      runCurrent()
      assertTrue("A restarted attempt reads its choices before asking for one", fixture.controller.state.value.signInActive)
      expire = true
      fixture.controller.answer()
      runCurrent()
      assertTrue(fixture.controller.state.value.expired)
      assertFalse(fixture.controller.state.value.signInComplete)
      assertNull(fixture.controller.state.value.errorText)
      fixture.controller.answerAppRedirect("device", "http://127.0.0.1:1/oauth2callback?code=old")
      runCurrent()
      assertTrue(answers.isEmpty())

      expire = false
      fixture.controller.start("plugin/returned-choice")
      runCurrent()
      assertFalse(fixture.controller.state.value.expired)
      fixture.controller.answer()
      runCurrent()
      assertTrue("A Gateway timeout ends as an unrequested cancellation", fixture.controller.state.value.expired)
    }

  @Test
  fun advertisedApiKeyWriteWaitsForAcknowledgementAndReadsPublishedState() =
    runTest {
      var saved = CompletableDeferred<Unit>()
      val fixture = Fixture(this)
      var written = false
      val applied = CompletableDeferred<Unit>()
      var applyRequests = 0
      fixture.reply = { method, params ->
        when (method) {
          "models.authStatus" -> {
            """{"ts":1,"providers":[{"provider":"fixture","displayName":"Fixture","status":"${if (written) "static" else "missing"}","profiles":[]}],"providerCapabilities":[{"provider":"fixture","apiKeySupported":true,"quickApiKeySetup":true}]}"""
          }

          "models.authSetApiKey" -> {
            assertEquals("fixture", params.getValue("provider").jsonPrimitive.content)
            assertEquals("writer", params.getValue("agentId").jsonPrimitive.content)
            assertEquals("fixture-secret", params.getValue("apiKey").jsonPrimitive.content)
            saved.await()
            written = true
            """{"provider":"fixture","profileId":"fixture:default","warning":"Saved, but runtime auth refresh failed. Restart the Gateway to apply it."}"""
          }

          "models.authRefresh" -> {
            assertEquals("writer", params.getValue("agentId").jsonPrimitive.content)
            assertEquals("update", params.getValue("operation").jsonPrimitive.content)
            applyRequests += 1
            applied.await()
            """{"refreshed":true}"""
          }

          else -> {
            error("Unexpected method: $method")
          }
        }
      }
      fixture.controller.refresh()
      runCurrent()
      fixture.controller.setApiKey(
        fixture.controller.state.value.apiKeyProviders
          .single(),
        "fixture-secret",
      )
      runCurrent()
      assertNull(fixture.controller.state.value.noticeText)
      assertFalse(fixture.changed)
      saved.complete(Unit)
      runCurrent()
      assertNotNull(fixture.controller.state.value.noticeText)
      assertEquals(
        "static",
        fixture.controller.state.value.authStatus!!
          .getValue("providers")
          .jsonArray
          .single()
          .jsonObject
          .getValue("status")
          .jsonPrimitive.content,
      )
      assertTrue(fixture.changed)
      assertNull(fixture.controller.state.value.errorText)
      val savedNotice = fixture.controller.state.value.noticeText
      val savedRevision = fixture.controller.state.value.apiKeySaveRevision
      fixture.controller.refresh()
      runCurrent()
      assertEquals(savedNotice, fixture.controller.state.value.noticeText)
      assertEquals(savedRevision, fixture.controller.state.value.apiKeySaveRevision)
      assertEquals(nativeText("API key saved. Tap Refresh to apply it."), savedNotice)
      fixture.changed = false
      fixture.controller.refresh(refresh = true)
      runCurrent()
      assertEquals(1, applyRequests)
      assertEquals(savedNotice, fixture.controller.state.value.noticeText)
      assertFalse(fixture.changed)
      applied.complete(Unit)
      runCurrent()
      assertEquals(nativeText("Sign-ins refreshed."), fixture.controller.state.value.noticeText)
      assertEquals(savedRevision, fixture.controller.state.value.apiKeySaveRevision)
      assertTrue(fixture.changed)
      saved = CompletableDeferred()
      fixture.controller.setApiKey("fixture", "fixture-secret")
      runCurrent()
      assertNull(fixture.controller.state.value.noticeText)
      assertEquals(savedRevision, fixture.controller.state.value.apiKeySaveRevision)
      saved.complete(Unit)
      runCurrent()
      assertEquals(savedNotice, fixture.controller.state.value.noticeText)
      assertTrue(fixture.controller.state.value.apiKeySaveRevision > savedRevision)
    }

  @Test
  fun returnedChoiceAndDeviceStepRemainPendingUntilGatewayCompletesLogin() =
    runTest {
      val terminal = CompletableDeferred<String>()
      val fixture = Fixture(this)
      var signedIn = false
      fixture.reply = { method, params ->
        when (method) {
          "models.authStatus" -> {
            assertEquals("writer", params.getValue("agentId").jsonPrimitive.content)
            assertFalse(params.containsKey("refresh"))
            if (signedIn) """{"ts":2,"providers":[{"provider":"fixture","displayName":"Fixture","status":"ok","profiles":[]}]}""" else AUTH
          }

          "models.authLogin" -> {
            assertEquals("plugin/returned-choice", params.getValue("authChoice").jsonPrimitive.content)
            assertEquals("writer", params.getValue("agentId").jsonPrimitive.content)
            """{"sessionId":"${params.getValue("sessionId").jsonPrimitive.content}","done":false,"status":"running"}"""
          }

          "wizard.next" -> {
            if (params["answer"] == null) {
              STEP
            } else {
              assertEquals(
                "device",
                params
                  .getValue("answer")
                  .jsonObject
                  .getValue("stepId")
                  .jsonPrimitive.content,
              )
              terminal.await().also { signedIn = true }
            }
          }

          else -> {
            error("Unexpected method: $method")
          }
        }
      }
      fixture.controller.refresh()
      runCurrent()
      fixture.controller.start(
        fixture.controller.state.value.loginOptions
          .single()
          .getValue("id")
          .jsonPrimitive.content,
      )
      runCurrent()
      val step =
        fixture.controller.state.value.wizard!!
          .getValue("step")
          .jsonObject
      assertEquals(
        "ABCD",
        step
          .getValue("deviceCode")
          .jsonObject
          .getValue("code")
          .jsonPrimitive.content,
      )
      assertFalse(fixture.changed)
      fixture.controller.answer(JsonPrimitive(true))
      runCurrent()
      assertFalse(
        fixture.controller.state.value.wizard!!
          .getValue("done")
          .jsonPrimitive.boolean,
      )
      terminal.complete("""{"done":true,"status":"done"}""")
      runCurrent()
      assertEquals(
        "done",
        fixture.controller.state.value.wizard!!
          .getValue("status")
          .jsonPrimitive.content,
      )
      assertTrue(fixture.changed)
      assertEquals(
        "2",
        fixture.controller.state.value.authStatus!!
          .getValue("ts")
          .jsonPrimitive.content,
      )
      assertFalse(fixture.controller.state.value.busy)
      assertNull(fixture.controller.state.value.errorText)
    }

  @Test
  fun retiredLeaseCannotEnqueueOrPublishLateAuthStatus() =
    runTest {
      for ((retireBeforeEnqueue, retireOwner) in listOf(true to false, false to false, true to true, false to true)) {
        val gate = CompletableDeferred<Unit>()
        val fixture = Fixture(this)
        if (retireBeforeEnqueue) fixture.beforeEnqueue = { gate.await() }
        fixture.reply = { _, _ ->
          gate.await()
          AUTH
        }
        fixture.controller.refresh()
        runCurrent()
        val before = fixture.controller.state.value
        if (retireOwner) fixture.ownerCurrent = false else fixture.current = false
        gate.complete(Unit)
        runCurrent()
        assertEquals(before, fixture.controller.state.value)
        assertNull(fixture.controller.state.value.authStatus)
        if (retireBeforeEnqueue) assertFalse(fixture.enqueued)
      }
    }

  @Test
  fun unavailableAuthStatusDoesNotOfferLoginOrClaimReadiness() =
    runTest {
      val fixture = Fixture(this)
      fixture.reply = { method, params ->
        assertEquals("writer", params.getValue("agentId").jsonPrimitive.content)
        when (method) {
          "models.authRefresh" -> {
            """{"refreshed":true}"""
          }

          "models.authStatus" -> {
            assertFalse(params.containsKey("refresh"))
            """{"ts":1,"providers":[],"unavailable":{"code":"PREPARED_MODEL_AUTH_UNAVAILABLE","message":"Preparing"}}"""
          }

          else -> {
            error("Unexpected method: $method")
          }
        }
      }
      fixture.controller.refresh(refresh = true)
      runCurrent()
      val state = fixture.controller.state.value
      assertNotNull(state.authStatus?.get("unavailable"))
      assertTrue(state.loginOptions.isEmpty())
      assertNotNull(state.errorText)
      assertNull(state.wizard)
      assertTrue(fixture.changed)
    }

  @Test
  fun cancellationWaitsForProtectedLoginWorkToSettle() =
    runTest {
      val settled = CompletableDeferred<String>()
      val fixture = Fixture(this)
      fixture.reply = { method, params ->
        when (method) {
          "models.authStatus" -> {
            AUTH
          }

          "models.authLogin" -> {
            """{"sessionId":"${params.getValue("sessionId").jsonPrimitive.content}","done":false,"status":"running"}"""
          }

          "wizard.next" -> {
            STEP
          }

          "wizard.cancel" -> {
            assertTrue(params.getValue("closeInput").jsonPrimitive.boolean)
            settled.await()
          }

          else -> {
            error("Unexpected method: $method")
          }
        }
      }
      fixture.controller.refresh()
      runCurrent()
      fixture.controller.start("plugin/returned-choice")
      runCurrent()
      fixture.controller.cancel()
      runCurrent()
      assertTrue(fixture.controller.state.value.cancelling)
      assertFalse(fixture.changed)
      settled.complete("""{"status":"cancelled"}""")
      runCurrent()
      assertEquals(
        "cancelled",
        fixture.controller.state.value.wizard!!
          .getValue("status")
          .jsonPrimitive.content,
      )
      assertFalse(fixture.controller.state.value.cancelling)
      assertTrue(fixture.changed)
    }

  private class Fixture(
    scope: CoroutineScope,
  ) {
    var current = true
    var ownerCurrent = true
    var changed = false
    var enqueued = false
    var beforeEnqueue: suspend () -> Unit = {}
    var reply: suspend (String, JsonObject) -> String = { _, _ -> AUTH }
    private val lease =
      GatewaySession.RequestLease("gateway", { current }, null) { method, params, _, enqueue ->
        beforeEnqueue()
        enqueue { enqueued = true }
        reply(method, Json.parseToJsonElement(requireNotNull(params)).jsonObject)
      }
    val controller = ProviderAuthController(scope, lease, "writer", Json, { ownerCurrent }) { changed = true }
  }

  companion object {
    private const val AUTH = """{"ts":1,"providers":[],"providerCapabilities":[{"provider":"fixture","apiKeySupported":false,"quickApiKeySetup":false,"loginOptions":[{"id":"plugin/returned-choice","brandId":"fixture","label":"Sign in","kind":"device-code","featured":true}]}]}"""
    private const val STEP = """{"done":false,"status":"running","step":{"id":"device","type":"action","executor":"client","externalUrl":"https://example.com/login","deviceCode":{"code":"ABCD"}}}"""
  }
}
