package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.commandApprovalDirectory
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewayExecApprovalRuntimeTest {
  private val gateways = mutableListOf<NodeRuntimeGatewayTestFixture>()

  @After
  fun closeRuntimes() {
    runBlocking { gateways.forEach { it.close() } }
  }

  @Before
  fun clearPlainPrefs() {
    RuntimeEnvironment
      .getApplication()
      .getSharedPreferences("openclaw.node", android.content.Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
  }

  @Test
  fun globalApprovalKindsKeepSessionAttributionAcrossDetailRefreshAndResolve() =
    runBlocking {
      val gateway = createGateway(unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"))
      val runtime = gateway.runtime
      val pluginReads = AtomicInteger()

      fun payload(
        kind: GatewayApprovalKind,
        terminal: Boolean = false,
        title: String = "Review ${kind.wireValue}",
      ): String {
        val base = Json.parseToJsonElement(approval(if (terminal) "denied" else "pending", if (terminal) "deny" else null, kind.wireValue)).jsonObject
        val presentation =
          if (kind == GatewayApprovalKind.Exec) {
            base.getValue("presentation")
          } else {
            buildJsonObject {
              put("kind", kind.wireValue)
              put("title", title)
              put("description", "Prepared action")
              put("allowedDecisions", Json.parseToJsonElement("""["allow-once","deny"]"""))
              if (kind == GatewayApprovalKind.Plugin) put("severity", "info") else put("proposalHash", "a".repeat(64))
            }
          }
        return JsonObject(base + ("presentation" to presentation)).toString()
      }
      gateway.respond = { request ->
        val method = request.method
        when {
          method.endsWith(".approval.list") -> {
            val kind = GatewayApprovalKind.entries.first { method == "${it.eventPrefix}.approval.list" }
            """[{"id":"${kind.wireValue}","createdAtMs":100,"expiresAtMs":4000000000000,"request":{"sessionKey":"agent:main:inactive","command":"private runtime input","cwd":"/workspace/launch-notes"}}]"""
          }

          method == "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            val kind = GatewayApprovalKind.entries.first { it.wireValue == id }
            val title = if (kind == GatewayApprovalKind.Plugin && pluginReads.incrementAndGet() > 1) "Refreshed plugin review" else "Review ${kind.wireValue}"
            """{"approval":${payload(kind, title = title)}}"""
          }

          method == "approval.resolve" -> {
            """{"applied":true,"approval":${payload(GatewayApprovalKind.Plugin, terminal = true)}}"""
          }

          else -> {
            null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 3 }
      assertEquals(
        GatewayApprovalKind.entries.toSet(),
        runtime.execApprovalInbox.value.approvals
          .map { it.kind }
          .toSet(),
      )
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .all { it.sessionKey == "agent:main:inactive" },
      )
      invokeApprovalEvent(runtime, "plugin.approval.requested", """{"id":"plugin"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .firstOrNull { it.kind == GatewayApprovalKind.Plugin }
          ?.title == "Refreshed plugin review"
      }
      assertEquals(
        "agent:main:inactive",
        runtime.execApprovalInbox.value.approvals
          .first { it.kind == GatewayApprovalKind.Plugin }
          .sessionKey,
      )
      runtime.resolveExecApproval("plugin", "deny")
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 2 }
      assertEquals(
        "plugin",
        gateway.requests
          .single { it.method == "approval.resolve" }
          .params
          .getValue("kind")
          .jsonPrimitive.content,
      )
      invokeClearOperatorState(runtime, retirePendingRuns = true)
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
    }

  @Test
  fun approvalListFailuresPreserveFailedFamiliesWhileExecRefreshes() =
    runBlocking {
      for (failedKinds in listOf(setOf(GatewayApprovalKind.Plugin), setOf(GatewayApprovalKind.SystemAgent), setOf(GatewayApprovalKind.Plugin, GatewayApprovalKind.SystemAgent))) {
        val retained =
          GatewayApprovalKind.entries.map { kind ->
            approvalSummary(id = "${kind.wireValue}-old").copy(kind = kind, sessionKey = "agent:main:inactive")
          }
        val gateway =
          createGateway(
            unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"),
            retained + retained.map { it.copy(id = "${it.id}-expired", expiresAtMs = 1) },
          )
        val runtime = gateway.runtime
        gateway.respond = { request ->
          val method = request.method
          when {
            method.endsWith(".approval.list") -> {
              val kind = GatewayApprovalKind.entries.first { method == "${it.eventPrefix}.approval.list" }
              if (kind in failedKinds) throw rejected("UNAVAILABLE", "$method unavailable")
              if (kind == GatewayApprovalKind.Exec) {
                """[{"id":"exec-new","createdAtMs":200,"expiresAtMs":4000000000000}]"""
              } else {
                "[]"
              }
            }

            method == "approval.get" -> {
              val id =
                request.params
                  .getValue("id")
                  .jsonPrimitive.content
              unifiedGet("pending", null, id)
            }

            else -> {
              null
            }
          }
        }

        runtime.refreshExecApprovals()
        waitUntil { runtime.execApprovalInbox.value.errorText != null && !runtime.execApprovalInbox.value.refreshing }

        val approvals = runtime.execApprovalInbox.value.approvals
        assertEquals(
          "Successful exec discovery must publish despite failures in $failedKinds",
          setOf("exec-new") + failedKinds.map { "${it.wireValue}-old" },
          approvals.map { it.id }.toSet(),
        )
        assertEquals(retained.filter { it.kind in failedKinds }, approvals.filter { it.kind in failedKinds })
        assertEquals(
          listOf("exec-new"),
          gateway.requests.filter { it.method == "approval.get" }.map {
            it.params
              .getValue("id")
              .jsonPrimitive.content
          },
        )
        assertEquals(GatewayApprovalKind.entries.map { "${it.eventPrefix}.approval.list" }, gateway.requests.filter { it.method.endsWith(".approval.list") }.map { it.method })
        invokeClearOperatorState(runtime, retirePendingRuns = true)
      }
    }

  @Test
  fun bulkRefreshExpiresEveryPendingDeadlineWithoutAnotherGatewayEvent() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val now = System.currentTimeMillis()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":${now + 500}},{"id":"approval-2","createdAtMs":101,"expiresAtMs":${now + 1500}}]"""
          }

          "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            unifiedGet("pending", null, id).replace("4000000000000", (now + if (id == "approval-1") 500 else 1500).toString())
          }

          else -> {
            null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 2 }
      delay(2000)
      assertTrue(
        "Every pending approval deadline must retire without a refresh",
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
    }

  @Test
  fun loginNoticeFollowsTheLocalCardAndSheetChoices() {
    val warning = LOGIN_REVIEW_WARNING + "\nExtra warning"
    val offer =
      approvalSummary().copy(
        host = "gateway",
        allowedDecisions = listOf("allow-once", "allow-always", "deny"),
        warningText = warning,
        cwd = "/work/dev",
      )
    val once = LOGIN_REVIEW_WARNING.substringBefore("\n\n") + "\nExtra warning"
    assertEquals(once, offer.displayWarning(offersAlways = false))
    assertEquals(warning, offer.displayWarning(offersAlways = "allow-always" in offer.localDecisions))
    val restricted = offer.copy(externalResolutionDecisions = listOf("allow-always"))
    assertEquals(once, restricted.displayWarning(offersAlways = "allow-always" in restricted.localDecisions))
    assertEquals(once, offer.displayWarning(offersAlways = false))
    assertEquals(warning, offer.warningText)
    assertFalse(offer.copy(warningText = once).reviewsLogin())
    val incomplete = offer.copy(warningText = warning + "…[truncated]")
    assertEquals(once + "…[truncated]", incomplete.displayWarning(offersAlways = false))
    assertFalse(incomplete.reviewsLogin())
  }

  @Test
  fun idOnlyUnifiedGatewayReadsPendingAndReconcilesAnUncertainDecision() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods)
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      var resolved = false
      gateway.respond = { request ->
        when (request.method) {
          "approval.get" -> {
            if (request.params.keys != setOf("id")) {
              throw rejected("INVALID_REQUEST", "invalid approval.get params")
            }
            if (resolved) unifiedGet("denied", "deny") else unifiedGet("pending", null)
          }

          "approval.resolve" -> {
            resolved = true
            awaitCancellation()
          }

          else -> {
            null
          }
        }
      }
      invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":"approval-1"}""")
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isNotEmpty()
      }
      val offer =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertEquals(verbatimText("echo ok"), offer.commandText)
      assertTrue("allow-once" in offer.localDecisions)
      runtime.resolveExecApproval(offer.id, "deny")
      gateway.request("approval.resolve")
      gateway.clock.advanceTimeBy(15_000)
      gateway.await { runtime.execApprovalInbox.value.notice != null }
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
      assertEquals(
        listOf("approval.get", "approval.get", "approval.resolve", "approval.get", "approval.get"),
        approvalRequests(gateway).map { it.method },
      )
    }

  @Test
  fun reviewsLoginFromTheCanonicalResponseWithoutALegacyLookup() =
    runBlocking {
      val gateway = createGateway(unifiedMethods)
      val runtime = gateway.runtime
      val warning = JsonPrimitive("$LOGIN_REVIEW_WARNING\nThis command runs in a writable terminal. The agent can send input while it runs.")
      val paths = mapOf("approval-1" to "/work/report  dev ", "approval-2" to "/work/prod")
      gateway.respond = { request ->
        when (request.method) {
          "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            unifiedGet("pending", null, id)
              .replace("\"warningText\":null", "\"warningText\":$warning")
              .replaceFirst("{", """{"loginInput":"terminal","reviewEvidence":"${paths.getValue(id)}",""")
          }

          "approval.resolve" -> {
            unifiedResolve(applied = true, status = "allowed", decision = "allow-once")
          }

          else -> {
            null
          }
        }
      }
      for (id in paths.keys) {
        invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":"$id"}""")
        waitUntil {
          runtime.execApprovalInbox.value.approvals
            .any { it.id == id }
        }
      }
      val offers = runtime.execApprovalInbox.value.approvals
      assertEquals(paths, offers.associate { it.id to it.cwd })
      assertTrue(approvalRequests(gateway).all { it.params["includeReviewEvidence"].toString() == "true" })
      val offer = offers.single { it.id == "approval-1" }
      assertTrue("allow-once" in offer.localDecisions)
      runtime.resolveExecApproval(offer.id, "allow-once", offer)
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 1 }
      assertEquals(
        "/work/prod",
        runtime.execApprovalInbox.value.approvals
          .single()
          .cwd,
      )
      assertEquals(listOf("approval.get", "approval.get", "approval.resolve"), approvalRequests(gateway).map { it.method })
      val params = gateway.request("approval.resolve").params
      assertEquals(offer.id, params.getValue("id").jsonPrimitive.content)
      assertEquals("terminal", params["loginGrant"]?.jsonPrimitive?.content)
    }

  @Test
  fun missingCanonicalLoginEvidenceNeverSwitchesMethods() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods)
      val runtime = gateway.runtime
      val warning = JsonPrimitive(LOGIN_REVIEW_WARNING)
      val pending = unifiedGet("pending", null).replace("\"warningText\":null", "\"warningText\":$warning")
      val replies =
        listOf(
          pending,
          pending.replaceFirst("{", """{"reviewEvidence":"  ","""),
          pending.replaceFirst("{", """{"reviewEvidence":"/work/…[truncated]","""),
          pending.replaceFirst("{", """{"canDecide":false,"reviewEvidence":"/work/private","""),
        )
      for (reply in replies) {
        gateway.respond = { request -> if (request.method == "approval.get") reply else null }
        seedApprovals(runtime, emptyList())
        invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":"approval-1"}""")
        waitUntil {
          runtime.execApprovalInbox.value.approvals
            .isNotEmpty()
        }
        val offer =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertNull(offer.cwd)
        assertEquals(listOf("deny"), offer.localDecisions)
      }
      assertEquals(List(replies.size) { "approval.get" }, approvalRequests(gateway).map { it.method })
    }

  @Test
  fun legacyOnlyLoginUsesTheVerifiedDirectoryFromItsOwnRequest() =
    runBlocking {
      val gateway = createGateway(legacyMethods)
      val runtime = gateway.runtime
      val warning = JsonPrimitive(LOGIN_REVIEW_WARNING)
      val automation = "Nightly \$DATE"
      val scope = """{"kind":"standing-grant","automation":"$automation","command":"echo ok","expiresInDays":7}"""
      val details =
        legacyGet().replace(
          "\"id\":\"approval-1\",",
          """"id":"approval-1","warningText":$warning,"loginOperation":"${"a".repeat(64)}","cwd":"/work/report dev ","scope":$scope,""",
        )
      gateway.respond = { request ->
        when (request.method) {
          "exec.approval.list" -> """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          "exec.approval.get" -> details
          "exec.approval.resolve" -> """{"ok":true}"""
          else -> null
        }
      }
      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isNotEmpty()
      }
      val offer =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertEquals("/work/report dev ", offer.cwd)
      assertEquals("\"/work/report dev \"", commandApprovalDirectory(offer))
      assertEquals("Job “$automation” · Standing grant term: 7 days (revocable)", offer.scope?.jobSummary?.resolveNativeText())
      assertEquals("Always allow runs this exact command for \"$automation\" without asking, for 7 days (revocable)", offer.scope?.summary?.resolveNativeText())
      assertNull(parseLegacyGatewayExecApprovalGetPayload(details.replace(automation, " "), Json, offer.id, 100))
      val unlimited = parseLegacyGatewayExecApprovalGetPayload(details.replace(",\"expiresInDays\":7", ""), Json, offer.id, 100)
      assertEquals(
        "Job “$automation” · Standing grant term: until revoked",
        unlimited
          ?.summary
          ?.scope
          ?.jobSummary
          ?.resolveNativeText(),
      )
      runtime.resolveExecApproval(offer.id, "allow-once", offer)
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertEquals(listOf("exec.approval.list", "exec.approval.get", "exec.approval.resolve"), approvalRequests(gateway).map { it.method })
      assertFalse(gateway.request("exec.approval.resolve").params.containsKey("loginGrant"))
    }

  @Test
  fun onlyTheCurrentDisclosedLoginOfferCanBeAcknowledged() =
    runBlocking {
      val login = approvalSummary().copy(host = "node", nodeId = "node-lab-east", warningText = LOGIN_REVIEW_WARNING, cwd = "/work/dev")
      assertEquals(listOf("deny"), login.copy(nodeId = null).localDecisions)
      assertEquals(listOf("deny"), login.copy(cwd = null).localDecisions)
      assertEquals(listOf("deny"), login.copy(host = null).localDecisions)
      assertEquals(login.allowedDecisions, login.copy(host = "gateway", nodeId = null).localDecisions)
      assertEquals(login.allowedDecisions, login.copy(nodeId = null, warningText = null).localDecisions)
      val gateway = createGateway(approvals = listOf(login))
      val runtime = gateway.runtime
      val offer =
        runtime.execApprovalInbox.value.approvals
          .single()
      gateway.respond = { request ->
        if (request.method == "approval.resolve") unifiedResolve(applied = true, status = "allowed", decision = "allow-once") else null
      }
      runtime.resolveExecApproval(offer.id, "allow-once")
      runtime.resolveExecApproval(offer.id, "allow-once", offer.copy(nodeId = "node-lab-west"))
      runtime.resolveExecApproval(offer.id, "allow-once", offer.copy(cwd = "/work/prod"))
      runtime.resolveExecApproval(offer.id, "allow-once", offer.copy(warningText = "A separate warning"))
      runtime.resolveExecApproval(offer.id, "allow-once", offer)
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val response = approvalRequests(gateway).single()
      assertFalse(response.params.containsKey("loginGrant"))
      val saved = buildGatewayExecApprovalResolveParams(offer.id, "allow-always", reviewed = offer)
      assertEquals("startup", saved["loginGrant"]?.jsonPrimitive?.content)
      assertFalse(offer.copy(warningText = "Review the whole login operation.").reviewsLogin())
      assertFalse(offer.copy(warningText = LOGIN_REVIEW_WARNING.substringBeforeLast("\n\n")).reviewsLogin())
      assertFalse(offer.copy(warningText = LOGIN_REVIEW_WARNING.dropLast(1)).reviewsLogin())
      assertFalse(offer.copy(warningText = LOGIN_REVIEW_WARNING + "\n…[truncated]\nMore").reviewsLogin())
      assertFalse(offer.copy(warningText = LOGIN_REVIEW_WARNING + "...").reviewsLogin())
      assertFalse(offer.copy(warningText = LOGIN_REVIEW_WARNING + "\nMore…[truncated]").reviewsLogin())
      assertTrue(offer.copy(warningText = LOGIN_REVIEW_WARNING + "\nMore").reviewsLogin())
      assertFalse(buildGatewayExecApprovalResolveParams(offer.id, "deny", reviewed = offer).containsKey("loginGrant"))
      assertFalse(buildGatewayExecApprovalResolveParams(offer.id, "allow-once").containsKey("loginGrant"))
    }

  @Test
  fun anotherSurfaceWinnerClosesLocalCardFromCanonicalResolveResult() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = { request ->
        val method = request.method
        if (method == "approval.resolve") unifiedResolve(applied = false, status = "denied", decision = "deny") else null
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      val requests = approvalRequests(gateway)
      assertEquals(listOf("approval.resolve"), requests.map { it.method })
      assertEquals(
        """{"id":"approval-1","kind":"exec","decision":"allow-once"}""",
        requests.single().params.toString(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun exactApprovalIdsCannotCrossTargetThroughKotlinWhitespaceNormalization() =
    runBlocking {
      val controlPrefixedId = "\u001Capproval-1"
      val gateway =
        createGateway(
          approvals =
            listOf(
              approvalSummary(id = controlPrefixedId, commandText = "echo selected"),
              approvalSummary(id = "approval-1", commandText = "echo other"),
            ),
        )
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        val method = request.method
        if (method == "approval.resolve") {
          unifiedResolve(
            applied = true,
            status = "denied",
            decision = "deny",
            id = controlPrefixedId,
          )
        } else {
          null
        }
      }

      runtime.resolveExecApproval(".", "deny")
      gateway.clock.runCurrent()
      gateway.awaitWire()
      assertFalse(gateway.requests.any { it.method == "approval.resolve" })

      runtime.resolveExecApproval(controlPrefixedId, "deny")
      val params = gateway.request("approval.resolve").params
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-1")
      }

      assertEquals(1, gateway.requests.count { it.method == "approval.resolve" })
      assertEquals(controlPrefixedId, params["id"]?.jsonPrimitive?.content)
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.approvals
          .single()
          .id,
      )
    }

  @Test
  fun approvalEventsPreserveExactStringIdsAndRejectNonStrings() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val controlPrefixedId = "\u001Capproval-1"
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.get" -> {
            unifiedGet(status = "pending", decision = null, id = controlPrefixedId)
          }

          "exec.approval.list" -> {
            "[]"
          }

          else -> {
            null
          }
        }
      }

      invokeApprovalEvent(
        runtime,
        "exec.approval.requested",
        """{"id":${JsonPrimitive(controlPrefixedId)}}""",
      )
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.id == controlPrefixedId
      }
      invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":123}""")
      gateway.request("exec.approval.list")

      assertEquals(
        listOf(controlPrefixedId),
        gateway.requests.filter { it.method == "approval.get" }.map {
          it.params
            .getValue("id")
            .jsonPrimitive.content
        },
      )
    }

  @Test
  fun malformedOrMismatchedWriteResultFreezesThenUsesCanonicalReadback() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          // `applied=true` cannot claim a different decision than this phone sent.
          "approval.resolve" -> unifiedResolve(applied = true, status = "allowed", decision = "allow-always")

          "approval.get" -> unifiedGet(status = "allowed", decision = "allow-always")

          else -> null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(listOf("approval.resolve", "approval.get"), approvalRequests(gateway).map { it.method })
      assertEquals(
        "A prior response already allowed this command and saved the choice.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun unknownWriteOutcomeStaysFrozenAndReconcilesAfterReconnect() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve", "approval.get" -> awaitCancellation()
          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      val write = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "deny") }
      gateway.request("approval.resolve")
      gateway.clock.advanceTimeBy(15_000)
      gateway.request("approval.get")
      gateway.clock.advanceTimeBy(15_000)
      gateway.await { write.isCompleted }
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }
      val frozen =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertEquals("deny", frozen.resolvingDecision)

      val reconnectStart = gateway.requests.size
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.list" -> "[]"
          "approval.get" -> unifiedGet(status = "denied", decision = "deny")
          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      reconnectGateway(gateway)
      gateway.await { gateway.requests.drop(reconnectStart).any { it.method == "approval.get" } && runtime.execApprovalInbox.value.notice != null }

      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun cancelledApprovalRefreshPreservesOwnerStateWithoutPublishingFailure() =
    runBlocking {
      for (cancelledKind in GatewayApprovalKind.entries) {
        val gateway = createGateway(unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"), listOf(approvalSummary()))
        val runtime = gateway.runtime
        gateway.controlRuntimeTime()
        gateway.respond = { request ->
          if (request.method.endsWith(".approval.list")) {
            if (request.method == "${cancelledKind.eventPrefix}.approval.list") awaitCancellation()
            """[{"id":"replacement","createdAtMs":200,"expiresAtMs":4000000000000}]"""
          } else {
            null
          }
        }

        val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
        gateway.request("${cancelledKind.eventPrefix}.approval.list")
        refresh.cancel()
        gateway.await { refresh.isCompleted }
        assertFalse(runtime.execApprovalInbox.value.refreshing)

        val retainedApproval =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertNull(runtime.execApprovalInbox.value.errorText)
        assertEquals("approval-1", retainedApproval.id)
        assertNull(retainedApproval.errorText)
        invokeClearOperatorState(runtime, retirePendingRuns = true)
      }
    }

  @Test
  fun reconnectListHydrationPublishesTerminalForRetainedUnknownWrite() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve", "approval.get" -> awaitCancellation()
          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      val write = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "deny") }
      gateway.request("approval.resolve")
      gateway.clock.advanceTimeBy(15_000)
      gateway.request("approval.get")
      gateway.clock.advanceTimeBy(15_000)
      gateway.await { write.isCompleted }
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }

      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            unifiedGet(status = "denied", decision = "deny")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      reconnectGateway(gateway)
      gateway.await { runtime.execApprovalInbox.value.notice != null }

      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun reconnectKeepsInFlightWriteDisabledBeforeRetiredWaiterFails() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val writeClock = TestCoroutineScheduler()
      val writeScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(writeClock))
      val releaseWinnerRead = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      gateway.respond = { request ->
        when (request.method) {
          "approval.resolve" -> {
            awaitCancellation()
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            if (approvalReads.incrementAndGet() == 1) {
              unifiedGet(status = "pending", decision = null)
            } else {
              releaseWinnerRead.await()
              unifiedGet(status = "denied", decision = "deny")
            }
          }

          else -> {
            if (isApprovalMethod(request.method)) error("unexpected method ${request.method}") else null
          }
        }
      }
      try {
        val write = startWrite(runtime, writeScope)
        awaitWrite(gateway, writeClock) { gateway.requests.any { it.method == "approval.resolve" } }
        gateway.request("approval.resolve")
        reconnectGateway(gateway)
        gateway.request("approval.get")
        gateway.await { !runtime.execApprovalInbox.value.refreshing && runtime.execApprovalInbox.value.approvals.size == 1 }

        val reconnected =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertEquals("deny", reconnected.resolvingDecision)
        assertTrue(reconnected.errorText?.startsWith("Resolution outcome unknown") == true)
        assertTrue("The retired waiter's client continuation must remain paused", write.isActive)
        assertEquals(1, approvalReads.get())

        awaitWrite(gateway, writeClock) { approvalReads.get() == 2 }
        gateway.request("approval.get")
        releaseWinnerRead.complete(Unit)
        awaitWrite(gateway, writeClock) { write.isCompleted }
        assertTrue(
          runtime.execApprovalInbox.value.approvals
            .isEmpty(),
        )
        assertEquals(
          "A prior response already denied this approval.",
          runtime.execApprovalInbox.value.notice
            ?.message,
        )
      } finally {
        releaseWinnerRead.complete(Unit)
        writeScope.coroutineContext.job.cancel()
        awaitWrite(gateway, writeClock) { writeScope.coroutineContext.job.isCompleted }
      }
    }

  @Test
  fun fullRefreshCannotUnlockApprovalWhileResolveRequestIsInFlight() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve" -> {
            releaseResolve.await()
            unifiedResolve(applied = true, status = "denied", decision = "deny")
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            approvalReads.incrementAndGet()
            unifiedGet(status = "pending", decision = null)
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "deny") }
      gateway.request("approval.resolve")
      val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
      gateway.await { refresh.isCompleted }

      val inFlight =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertTrue("The held resolve must still be active", resolve.isActive)
      assertEquals("deny", inFlight.resolvingDecision)
      assertNull(inFlight.errorText)
      assertEquals(1, approvalReads.get())

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertEquals(
        "Approval denied.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun unknownWriteInvalidatesRefreshSnapshotBuiltWhileRequestWasInFlight() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo selected"), approvalSummary(id = "approval-2", commandText = "echo retained")))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val writeClock = TestCoroutineScheduler()
      val writeScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(writeClock))
      val releaseRetainedRead = CompletableDeferred<Unit>()
      val selectedReads = AtomicInteger()
      gateway.respond = { request ->
        when (request.method) {
          "approval.resolve" -> {
            awaitCancellation()
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000},{"id":"approval-2","createdAtMs":101,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            if (id == "approval-2") {
              releaseRetainedRead.await()
              unifiedGet(status = "pending", decision = null, id = id)
            } else if (selectedReads.incrementAndGet() == 1) {
              unifiedGet(status = "pending", decision = null, id = id)
            } else {
              awaitCancellation()
            }
          }

          else -> {
            if (isApprovalMethod(request.method)) error("unexpected method ${request.method}") else null
          }
        }
      }
      try {
        val write = startWrite(runtime, writeScope)
        awaitWrite(gateway, writeClock) { gateway.requests.any { it.method == "approval.resolve" } }
        gateway.request("approval.resolve")
        val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
        gateway.request("approval.get")
        val retainedRequest = gateway.request("approval.get")
        assertEquals(
          "approval-2",
          retainedRequest.params
            .getValue("id")
            .jsonPrimitive.content,
        )

        // Only the write/readback clock advances; the held refresh remains within its deadline.
        writeClock.advanceTimeBy(15_000)
        awaitWrite(gateway, writeClock) { selectedReads.get() == 2 }
        writeClock.advanceTimeBy(15_000)
        awaitWrite(gateway, writeClock) { write.isCompleted }
        assertTrue(
          runtime.execApprovalInbox.value.approvals
            .first { it.id == "approval-1" }
            .errorText
            ?.startsWith("Resolution outcome unknown") == true,
        )

        releaseRetainedRead.complete(Unit)
        gateway.await { selectedReads.get() == 3 }
        gateway.clock.advanceTimeBy(15_000)
        gateway.await { refresh.isCompleted }
        val selected =
          runtime.execApprovalInbox.value.approvals
            .first { it.id == "approval-1" }
        assertEquals("deny", selected.resolvingDecision)
        assertTrue(selected.errorText?.startsWith("Resolution outcome unknown") == true)
        assertTrue(
          runtime.execApprovalInbox.value.approvals
            .any { it.id == "approval-2" },
        )
        assertTrue(selectedReads.get() >= 2)
      } finally {
        releaseRetainedRead.complete(Unit)
        writeScope.coroutineContext.job.cancel()
        awaitWrite(gateway, writeClock) { writeScope.coroutineContext.job.isCompleted }
      }
    }

  @Test
  fun canonicalPendingReadbackInvalidatesConcurrentStaleRefresh() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val writeClock = TestCoroutineScheduler()
      val writeScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(writeClock))
      val releasePendingRead = CompletableDeferred<Unit>()
      val releaseStaleRefreshRead = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      gateway.respond = { request ->
        when (request.method) {
          "approval.resolve" -> {
            awaitCancellation()
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            when (approvalReads.incrementAndGet()) {
              1 -> releasePendingRead.await()
              2 -> releaseStaleRefreshRead.await()
              else -> error("unexpected extra approval.get")
            }
            unifiedGet(status = "pending", decision = null)
          }

          else -> {
            if (isApprovalMethod(request.method)) error("unexpected method ${request.method}") else null
          }
        }
      }
      try {
        val write = startWrite(runtime, writeScope)
        awaitWrite(gateway, writeClock) { gateway.requests.any { it.method == "approval.resolve" } }
        gateway.request("approval.resolve")
        writeClock.advanceTimeBy(15_000)
        awaitWrite(gateway, writeClock) { approvalReads.get() == 1 }
        gateway.request("approval.get")
        val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
        gateway.request("approval.get")

        releasePendingRead.complete(Unit)
        awaitWrite(gateway, writeClock) { write.isCompleted }
        val reconciled =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertNull(reconciled.resolvingDecision)
        assertEquals("The Gateway still shows this approval as pending. Review it before trying again.", reconciled.errorText)

        releaseStaleRefreshRead.complete(Unit)
        gateway.await { refresh.isCompleted }
        val finalRow =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertNull(finalRow.resolvingDecision)
        assertEquals("The Gateway still shows this approval as pending. Review it before trying again.", finalRow.errorText)
        assertEquals(2, approvalReads.get())
      } finally {
        releasePendingRead.complete(Unit)
        releaseStaleRefreshRead.complete(Unit)
        writeScope.coroutineContext.job.cancel()
        awaitWrite(gateway, writeClock) { writeScope.coroutineContext.job.isCompleted }
      }
    }

  @Test
  fun legacyUnknownWriteUnlocksAfterReconnectProvesApprovalStillPending() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.resolve" -> {
            awaitCancellation()
          }

          "exec.approval.get" -> {
            awaitCancellation()
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val write = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "deny") }
      gateway.request("exec.approval.resolve")
      gateway.clock.advanceTimeBy(15_000)
      gateway.request("exec.approval.get")
      gateway.clock.advanceTimeBy(15_000)
      gateway.await { write.isCompleted }
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }
      assertEquals(
        "deny",
        runtime.execApprovalInbox.value.approvals
          .single()
          .resolvingDecision,
      )

      val reconnectStart = gateway.requests.size
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          "exec.approval.resolve" -> {
            """{"ok":true}"""
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      reconnectGateway(gateway)
      gateway.await {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.resolvingDecision == null &&
            row.errorText == "The Gateway still shows this approval as pending. Review it before trying again."
        } == true
      }

      runtime.resolveExecApproval("approval-1", "deny")
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        listOf(
          "exec.approval.list",
          "exec.approval.get",
          "exec.approval.get",
          "exec.approval.resolve",
        ),
        gateway.requests
          .drop(reconnectStart)
          .filter { isApprovalMethod(it.method) }
          .map { it.method },
      )
    }

  @Test
  fun legacySuccessUsesNeutralWinnerAttribution() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "exec.approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        """{"ok":true}"""
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        "Gateway recorded approval once.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun resolutionEventWinsRaceAgainstLateLocalResponse() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve" -> {
            releaseResolve.await()
            unifiedResolve(applied = true, status = "allowed", decision = "allow-once")
          }

          "approval.get" -> {
            unifiedGet(status = "denied", decision = "deny")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("approval.resolve")
      invokeApprovalEvent(
        runtime,
        "exec.approval.resolved",
        """{"id":"approval-1","decision":"deny","resolvedBy":"other","ts":150}""",
      )
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun legacyResolutionEventWinsBeforeLateResponseAndListFailure() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary(commandText = "echo selected"), approvalSummary(id = "approval-2", commandText = "echo retained")))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.resolve" -> {
            releaseResolve.await()
            """{"ok":true}"""
          }

          "exec.approval.list", "exec.approval.get" -> {
            throw rejected("UNAVAILABLE", "$method failed")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("exec.approval.resolve")
      invokeApprovalEvent(
        runtime,
        "exec.approval.resolved",
        """{"id":"approval-1","decision":"deny","resolvedBy":"other","ts":150,"request":{}}""",
      )

      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertEquals(listOf("exec.approval.resolve"), approvalRequests(gateway).map { it.method })

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
      gateway.await { refresh.isCompleted }
      assertTrue(runtime.execApprovalInbox.value.errorText != null)

      assertEquals(listOf("exec.approval.resolve", "exec.approval.list"), approvalRequests(gateway).map { it.method })
      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )
    }

  @Test
  fun legacyAlreadyResolvedRejectionRetiresExactCardWithoutEvent() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary(commandText = "echo selected"), approvalSummary(id = "approval-2", commandText = "echo retryable")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "exec.approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        val request = rpc.params
        val id =
          request["id"]
            ?.jsonPrimitive
            ?.content
            ?: error("missing approval id")
        val reason = if (id == "approval-1") "APPROVAL_ALREADY_RESOLVED" else "OTHER_REJECTION"
        throw rejected("INVALID_REQUEST", "approval rejected", reason)
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }

      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already resolved this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertTrue(
        runtime.execApprovalInbox.value.notice
          ?.warning == true,
      )

      runtime.resolveExecApproval("approval-2", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.id == "approval-2" &&
            row.resolvingDecision == null &&
            row.errorText == "Could not resolve approval. Refresh and try again."
        } == true
      }

      assertEquals(
        listOf("approval-1", "approval-2"),
        gateway.requests.filter { it.method == "exec.approval.resolve" }.map {
          it.params
            .getValue("id")
            .jsonPrimitive.content
        },
      )
    }

  @Test
  fun legacyAlreadyResolvedRacingMethodsEpochBumpReconcilesWrite() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.resolve" -> {
            releaseResolve.await()
            throw rejected("INVALID_REQUEST", "approval rejected", "APPROVAL_ALREADY_RESOLVED")
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("exec.approval.resolve")
      // Replacing methods on the same endpoint makes the
      // already-resolved publish a no-op, leaving only the pending-write record.
      invokeReplaceGatewayMethods(runtime, legacyMethods)
      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }

      // The settled rejection must reconcile through current canonical state instead
      // of freezing until a perfectly timed manual refresh.
      gateway.await {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.resolvingDecision == null &&
            row.errorText == "The Gateway still shows this approval as pending. Review it before trying again."
        } == true
      }

      assertEquals(listOf("exec.approval.resolve", "exec.approval.get"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun terminalNoticeSurvivesRefreshUntilUserDismissal() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo losing"), approvalSummary(id = "approval-2", commandText = "echo retained")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        unifiedResolve(applied = false, status = "denied", decision = "deny")
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-2","createdAtMs":101,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            unifiedGet(status = "pending", decision = null, id = "approval-2")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { approvalRequests(gateway).map { it.method }.contains("approval.get") && !runtime.execApprovalInbox.value.refreshing }
      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )

      // A refresh must not wipe an unacknowledged losing outcome; only the user (or a
      // replacement terminal notice) clears the banner.
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )

      runtime.dismissExecApprovalsNotice(requireNotNull(runtime.execApprovalInbox.value.notice))
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun unrelatedApprovalWriteKeepsUnacknowledgedTerminalNotice() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo losing"), approvalSummary(id = "approval-2", commandText = "echo unrelated")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        val request = rpc.params
        when (val id = request["id"]?.jsonPrimitive?.content) {
          "approval-1" -> {
            unifiedResolve(applied = false, status = "denied", decision = "deny")
          }

          "approval-2" -> {
            throw rejected("UNAVAILABLE", "resolve failed")
          }

          else -> {
            error("unexpected approval id $id")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )

      runtime.resolveExecApproval("approval-2", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.id == "approval-2" &&
            row.resolvingDecision == null &&
            row.errorText == "Could not resolve approval. Refresh and try again."
        } == true
      }

      // Starting (and failing) a write for approval-2 must not clear the unacknowledged
      // losing outcome for approval-1; only the user or a replacement terminal clears it.
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun staleDismissLeavesReplacementNoticeVisible() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo first"), approvalSummary(id = "approval-2", commandText = "echo second")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> unifiedResolve(applied = false, status = "denied", decision = "deny")

          // Readback for the approval-2 resolved event: this terminal-notice publisher
          // does not hold execApprovalsStateLock, the exact writer the atomic dismiss
          // must not race.
          "approval.get" -> unifiedGet(status = "denied", decision = "deny", id = "approval-2")

          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      val staleNotice = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals("approval-1", staleNotice.approvalId)

      invokeApprovalEvent(runtime, "exec.approval.resolved", """{"id":"approval-2"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val replacement = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals("approval-2", replacement.approvalId)

      // compareAndSet semantics: a close tap captured for the first notice must leave
      // the replacement untouched; only dismissing the rendered notice clears it.
      runtime.dismissExecApprovalsNotice(staleNotice)
      assertEquals(replacement, runtime.execApprovalInbox.value.notice)

      runtime.dismissExecApprovalsNotice(replacement)
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun staleDismissCannotClearStructurallyEqualReplacementNotice() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> unifiedResolve(applied = false, status = "denied", decision = "deny")
          "approval.get" -> unifiedGet(status = "pending", decision = null)
          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val staleNotice = requireNotNull(runtime.execApprovalInbox.value.notice)

      // The same approval id is re-requested and loses again: the replacement notice
      // carries identical id/message/warning but is a distinct publication.
      invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":"approval-1"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-1")
      }
      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val replacement = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals(staleNotice.approvalId, replacement.approvalId)
      assertEquals(staleNotice.message, replacement.message)
      assertEquals(staleNotice.warning, replacement.warning)
      assertNotEquals(staleNotice, replacement)

      // A close tap captured for the first banner must not clear the equal-looking
      // replacement outcome the user has not acknowledged yet.
      runtime.dismissExecApprovalsNotice(staleNotice)
      assertEquals(replacement, runtime.execApprovalInbox.value.notice)

      runtime.dismissExecApprovalsNotice(replacement)
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun oldGatewayUsesOnlyShippedExecMethods() =
    runBlocking {
      val gateway = createGateway(legacyMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          "exec.approval.resolve" -> {
            """{"ok":true}"""
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.allowedDecisions == listOf("allow-once", "deny")
      }
      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        listOf("exec.approval.list", "exec.approval.get", "exec.approval.resolve"),
        approvalRequests(gateway).map { it.method },
      )
      assertFalse(approvalRequests(gateway).map { it.method }.any { it == "approval.get" || it == "approval.resolve" })
    }

  @Test
  fun partialCanonicalCatalogCannotMixWithLegacyApprovalMethods() =
    runBlocking {
      val mixedMethods = legacyMethods + "approval.get"
      val gateway = createGateway(mixedMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          else -> {
            if (isApprovalMethod(method)) error("an inconsistent hello must not select approval RPC $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText ==
          "Could not load approval details. Refresh and try again."
      }
      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.let { row ->
            row.resolvingDecision == null && row.errorText == "Could not resolve approval. Refresh and try again."
          } == true
      }

      assertEquals(listOf("exec.approval.list"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun canonicalUnknownReadFailsClosedWithoutLegacyDowngrade() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            throw rejected("INVALID_REQUEST", "unknown method: approval.get")
          }

          "exec.approval.get" -> {
            error("canonical hello must never downgrade")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText ==
          "Could not load approval details. Refresh and try again."
      }

      assertEquals(listOf("exec.approval.list", "approval.get"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun canonicalUnknownResolveFailsClosedWithoutLegacyDowngrade() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> {
            throw rejected("INVALID_REQUEST", "unknown method: approval.resolve")
          }

          "exec.approval.resolve" -> {
            error("canonical hello must never downgrade")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.let { row ->
            row.resolvingDecision == null && row.errorText == "Could not resolve approval. Refresh and try again."
          } == true
      }

      assertEquals(listOf("approval.resolve"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun staleCanonicalRejectionFromRetiredSocketCannotAffectReplacementCatalog() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val writeClock = TestCoroutineScheduler()
      val writeScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(writeClock))
      val releaseRejection = CompletableDeferred<Unit>()
      val rejectionSent = CompletableDeferred<Unit>()
      val resolves = AtomicInteger()
      gateway.respond = { request ->
        when (request.method) {
          "approval.resolve" -> {
            if (resolves.incrementAndGet() == 1) {
              releaseRejection.await()
              request.reject(ErrorShape("INVALID_REQUEST", "unknown method: approval.resolve"))
              rejectionSent.complete(Unit)
              awaitCancellation()
            }
            unifiedResolve(applied = true, status = "denied", decision = "deny")
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            unifiedGet(status = "pending", decision = null)
          }

          "exec.approval.resolve" -> {
            error("stale rejection must not trigger legacy fallback")
          }

          else -> {
            if (isApprovalMethod(request.method)) error("unexpected method ${request.method}") else null
          }
        }
      }
      try {
        val write = startWrite(runtime, writeScope)
        awaitWrite(gateway, writeClock) { gateway.requests.any { it.method == "approval.resolve" } }
        gateway.request("approval.resolve")
        releaseRejection.complete(Unit)
        gateway.await { rejectionSent.isCompleted }
        // Receive the rejection on A while its client continuation stays paused.
        gateway.awaitWire()
        reconnectGateway(gateway)
        gateway.request("approval.get")
        gateway.await { !runtime.execApprovalInbox.value.refreshing && runtime.execApprovalInbox.value.approvals.size == 1 }
        assertTrue(write.isActive)
        awaitWrite(gateway, writeClock) { write.isCompleted }

        runtime.resolveExecApproval("approval-1", "deny")
        gateway.await {
          runtime.execApprovalInbox.value.approvals
            .isEmpty()
        }
        val requests = approvalRequests(gateway).filter { it.method.endsWith(".resolve") }
        assertEquals(listOf("approval.resolve", "approval.resolve"), requests.map { it.method })
        assertNotEquals("The second resolve must use the replacement socket", requests[0].connection, requests[1].connection)
      } finally {
        releaseRejection.complete(Unit)
        writeScope.coroutineContext.job.cancel()
        awaitWrite(gateway, writeClock) { writeScope.coroutineContext.job.isCompleted }
      }
    }

  private fun startWrite(
    runtime: NodeRuntime,
    scope: CoroutineScope,
  ): Job {
    val originalScope = readField<CoroutineScope>(runtime, "scope")
    writeField(runtime, "scope", scope)
    try {
      runtime.resolveExecApproval("approval-1", "deny")
      return scope.coroutineContext.job.children
        .single()
    } finally {
      writeField(runtime, "scope", originalScope)
    }
  }

  private suspend fun awaitWrite(
    gateway: NodeRuntimeGatewayTestFixture,
    clock: TestCoroutineScheduler,
    condition: () -> Boolean,
  ) {
    gateway.await {
      clock.runCurrent()
      condition()
    }
  }

  private suspend fun reconnectGateway(gateway: NodeRuntimeGatewayTestFixture) {
    val previousConnections = gateway.requests.count { it.method == "connect" }
    val session = readField<GatewaySession>(gateway.runtime, "operatorSession")
    session.reconnect()
    gateway.await {
      gateway.requests.count { it.method == "connect" } > previousConnections &&
        session.isReady() && readField<Boolean>(gateway.runtime, "operatorConnected")
    }
  }

  private fun isApprovalMethod(method: String): Boolean = method.startsWith("approval.") || ".approval." in method

  private fun approvalRequests(gateway: NodeRuntimeGatewayTestFixture): List<GatewayWireRequest> = gateway.requests.filter { isApprovalMethod(it.method) }

  private suspend fun createGateway(
    methods: Set<String> = unifiedMethods,
    approvals: List<GatewayExecApprovalSummary> = emptyList(),
  ): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs = app.getSharedPreferences("openclaw.node.approval.runtime.test.${UUID.randomUUID()}", android.content.Context.MODE_PRIVATE)
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs))
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    gateways += gateway
    gateway.respond = { request -> if (request.method.endsWith(".approval.list")) "[]" else null }
    gateway.connect(methods = methods + "agents.list")
    gateway.request("exec.approval.list")
    gateway.await { !runtime.execApprovalInbox.value.refreshing }
    gateway.awaitWire()
    gateway.requests.clear()
    seedApprovals(runtime, approvals)
    return gateway
  }

  private fun seedApprovals(
    runtime: NodeRuntime,
    approvals: List<GatewayExecApprovalSummary>,
  ) {
    readField<MutableStateFlow<GatewayExecApprovalInboxState>>(runtime, "mutableExecApprovalInbox").value =
      runtime.execApprovalInbox.value.copy(approvals = approvals)
  }

  private fun approvalSummary(
    id: String = "approval-1",
    commandText: String = "echo ok",
  ): GatewayExecApprovalSummary =
    GatewayExecApprovalSummary(
      id = id,
      commandText = verbatimText(commandText),
      commandPreview = "echo",
      warningText = null,
      allowedDecisions = listOf("allow-once", "allow-always", "deny"),
      host = "gateway",
      nodeId = null,
      agentId = "main",
      createdAtMs = 100,
      expiresAtMs = 4_000_000_000_000,
    )

  private suspend fun waitUntil(condition: () -> Boolean) {
    // Generous ceiling for loaded CI runners; passing tests exit on first poll.
    withTimeout(10_000) {
      while (!condition()) delay(10)
    }
  }

  private fun invokeApprovalEvent(
    runtime: NodeRuntime,
    event: String,
    payloadJson: String,
  ) {
    runtime.javaClass
      .getDeclaredMethod("handleExecApprovalGatewayEvent", String::class.java, String::class.java)
      .apply { isAccessible = true }
      .invoke(runtime, event, payloadJson)
  }

  private fun invokeClearOperatorState(
    runtime: NodeRuntime,
    retirePendingRuns: Boolean,
  ) {
    runtime.javaClass
      .getDeclaredMethod("clearOperatorGatewayState", java.lang.Boolean.TYPE)
      .apply { isAccessible = true }
      .invoke(runtime, retirePendingRuns)
    writeField(runtime, "operatorConnected", false)
  }

  private fun invokeReplaceGatewayMethods(
    runtime: NodeRuntime,
    methods: Set<String>,
  ) {
    runtime.javaClass
      .getDeclaredMethod("replaceGatewayMethods", Set::class.java, java.lang.Boolean.TYPE)
      .apply { isAccessible = true }
      .invoke(runtime, methods, true)
  }

  private fun writeField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    findTestField(target, name).set(target, value)
  }

  private fun <T> readField(
    target: Any,
    name: String,
  ): T {
    @Suppress("UNCHECKED_CAST")
    return findTestField(target, name).get(target) as T
  }

  private fun unifiedResolve(
    applied: Boolean,
    status: String,
    decision: String?,
    id: String = "approval-1",
  ): String = """{"applied":$applied,"approval":${approval(status, decision, id)}}"""

  private fun unifiedGet(
    status: String,
    decision: String?,
    id: String = "approval-1",
  ): String = """{"approval":${approval(status, decision, id)}}"""

  private fun approval(
    status: String,
    decision: String?,
    id: String,
  ): String {
    val terminalFields =
      if (status == "pending") {
        ""
      } else {
        val reason = if (status == "expired") "timeout" else "user"
        val decisionField = decision?.let { ",\"decision\":\"$it\"" }.orEmpty()
        ",\"resolvedAtMs\":150,\"reason\":\"$reason\"$decisionField"
      }
    return """
      {
        "id":${JsonPrimitive(id)},
        "urlPath":"/approve/approval-1",
        "status":"$status",
        "createdAtMs":100,
        "expiresAtMs":4000000000000,
        "presentation":{
          "kind":"exec",
          "commandText":"echo ok",
          "commandPreview":"echo",
          "warningText":null,
          "host":"gateway",
          "nodeId":null,
          "agentId":"main",
          "allowedDecisions":["allow-once","allow-always","deny"]
        }$terminalFields
      }
      """.trimIndent()
  }

  private fun legacyGet(): String =
    """
    {
      "id":"approval-1",
      "commandText":"echo ok",
      "commandPreview":"echo",
      "allowedDecisions":["allow-once","deny"],
      "host":"gateway",
      "nodeId":null,
      "agentId":"main",
      "expiresAtMs":4000000000000
    }
    """.trimIndent()

  private fun gatewayErrorDetails(reason: String): GatewayErrorDetails =
    GatewayErrorDetails(
      code = null,
      canRetryWithDeviceToken = false,
      recommendedNextStep = null,
      reason = reason,
    )

  private fun rejected(
    code: String,
    message: String,
    reason: String? = null,
  ): GatewayRequestRejected = GatewayRequestRejected(ErrorShape(code, message, reason?.let(::gatewayErrorDetails)))

  private val unifiedMethods = setOf("approval.get", "approval.resolve", "exec.approval.list")
  private val legacyMethods = setOf("exec.approval.list", "exec.approval.get", "exec.approval.resolve")
  private val allApprovalMethods = unifiedMethods + legacyMethods
}
