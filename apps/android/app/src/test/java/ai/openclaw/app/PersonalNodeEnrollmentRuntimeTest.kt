package ai.openclaw.app

import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.RpcResult
import ai.openclaw.app.ui.OnboardingStep
import ai.openclaw.app.ui.canFinishOnboarding
import ai.openclaw.app.ui.continueOnboardingFromPermissions
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PersonalNodeEnrollmentRuntimeTest {
  @Test
  fun enrollsWhenAgentDiscoveryRespondsBeforeNodeRejection() = verifyEnrollment()

  @Test
  fun enrollsWhenAgentDiscoveryWaitsForNodeRejection() = verifyEnrollment(delayAgentDiscovery = true)

  @Test
  fun olderGatewayKeepsManualPairingWithoutCallingUnknownMethod() = verifyEnrollment(advertised = false)

  @Test
  fun rejectedEnrollmentDoesNotReconnectOrGrantNodeAccess() = verifyEnrollment(accepted = false)

  @Test
  fun dropsPersonalFlagOnDisconnectAndReconnectWithoutHelloFact() = verifyEnrollment(reconnectAsShared = true)

  @Test
  fun personalPermissionsRecoverWhileOnlyOperatorReconnects() = verifyEnrollment(reconnectOperator = true)

  @Test
  fun permissionsRecoverAfterBothConnectionsDropAndPersonalFlagClears() = verifyEnrollment(disconnectBoth = true)

  @Test
  fun reconcilesCommittedApprovalAfterLostReply() = verifyEnrollment(approvalReply = ApprovalReply.Disconnect)

  @Test
  fun reconcilesCommittedApprovalAfterReplyTimeout() = verifyEnrollment(approvalReply = ApprovalReply.Timeout)

  @Test
  fun waitsForOperatorAdmissionBeforeInitialNodeRequest() = verifyEnrollment(delayOperatorAdmission = true)

  @Test
  fun acknowledgedApprovalReconcilesAfterItsOperatorSocketCloses() = verifyEnrollment(approvalReply = ApprovalReply.AckThenClose)

  @Test
  fun queuedAcknowledgmentCannotReconcileADifferentPendingRequest() = verifyEnrollment(approvalReply = ApprovalReply.AckThenRequestChanges)

  @Test
  fun freshOperatorLeaseRecoversStillPendingRequestAfterUncommittedDisconnect() = verifyEnrollment(approvalReply = ApprovalReply.DisconnectBeforeCommit)

  @Test
  fun savedNodeAuthenticatesIndependentlyOfRejectedOperatorToken() = verifyIndependentNodeAuth()

  @Test
  fun freshBootstrapStillUsesItsOwnHandoffWhenSavedOperatorIsRejected() = verifyIndependentNodeAuth(bootstrap = "fresh-bootstrap")

  @Test
  fun savedNodeKeepsTrustedDeviceRetryAfterSharedTokenRejection() = verifyIndependentNodeAuth(sharedToken = "old-shared")

  private fun verifyIndependentNodeAuth(
    bootstrap: String? = null,
    sharedToken: String? = null,
  ) = runBlocking {
    val app = RuntimeEnvironment.getApplication()
    app
      .getSharedPreferences("openclaw.node", 0)
      .edit()
      .clear()
      .commit()
    val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("paired-node-${UUID.randomUUID()}", 0))
    prefs.setManualTls(false)
    val runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
    val nodeRequest = CompletableDeferred<GatewayWireRequest>()
    val mismatch =
      ErrorShape(
        "INVALID_REQUEST",
        "Shared token mismatch",
        details = GatewayErrorDetails(code = "AUTH_TOKEN_MISMATCH", canRetryWithDeviceToken = true, recommendedNextStep = "retry_with_device_token"),
      )
    val expectedOperatorCode = if (sharedToken == null) "AUTH_DEVICE_TOKEN_STALE" else "AUTH_TOKEN_MISMATCH"
    val wire =
      GatewayWireTestServer { request ->
        suspend {
          when {
            request.method != "connect" -> {
              request.reply("{}")
            }

            request.params
              .getValue("role")
              .jsonPrimitive.content == "operator" -> {
              val auth = request.params.getValue("auth").jsonObject
              assertEquals(sharedToken ?: "saved-operator", auth.getValue("token").jsonPrimitive.content)
              if (sharedToken == null) {
                request.reject(ErrorShape("INVALID_REQUEST", "Operator token is stale", details = GatewayErrorDetails(code = expectedOperatorCode, canRetryWithDeviceToken = false, recommendedNextStep = null)))
              } else {
                request.reject(mismatch)
              }
            }

            sharedToken != null && request.params.getValue("auth").jsonObject["deviceToken"] == null -> {
              assertEquals(
                sharedToken,
                request.params
                  .getValue("auth")
                  .jsonObject
                  .getValue("token")
                  .jsonPrimitive.content,
              )
              request.reject(mismatch)
            }

            else -> {
              nodeRequest.complete(request)
            }
          }
        }
      }
    try {
      val identity = DeviceIdentityStore.withPrefs(app, prefs).loadOrCreate()
      val store = DeviceAuthStore(prefs)
      if (sharedToken == null) {
        assertTrue(store.saveToken(wire.endpoint.stableId, identity.deviceId, "operator", "saved-operator"))
      }
      assertTrue(store.saveToken(wire.endpoint.stableId, identity.deviceId, "node", "saved-node"))
      runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(sharedToken, bootstrap, null))
      await {
        runtime.gatewayConnectionDisplay.value.problem
          ?.code == expectedOperatorCode
      }
      val node = withTimeoutOrNull(5_000) { nodeRequest.await() }
      checkNotNull(node) { "Saved node never sent its own connect after terminal operator rejection" }
      assertEquals(
        "node",
        node.params
          .getValue("role")
          .jsonPrimitive.content,
      )
      val auth = node.params.getValue("auth").jsonObject
      val expectedAuth =
        when {
          sharedToken != null -> mapOf("token" to sharedToken, "deviceToken" to "saved-node")
          bootstrap != null -> mapOf("bootstrapToken" to bootstrap)
          else -> mapOf("token" to "saved-node")
        }
      assertEquals(expectedAuth, auth.mapValues { it.value.jsonPrimitive.content })
      assertEquals(
        identity.deviceId,
        node.params
          .getValue("device")
          .jsonObject
          .getValue("id")
          .jsonPrimitive.content,
      )
      assertFalse(runtime.nodeConnected.value)
      assertTrue(node.reply("""{"auth":{"role":"node","scopes":[]},"server":{"host":"Shared node"}}"""))
      await { runtime.nodeConnected.value }
      assertFalse(runtime.nodeIsPersonal.value)
      assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
      assertTrue(
        runtime.gatewayConnectionDisplay.value.problem
          ?.pauseReconnect == true,
      )
    } finally {
      closeNodeRuntimeTestFixture(runtime)
      wire.close()
    }
  }

  @Test
  fun manualOperatorPairingStillAdmitsAnExistingSharedNode() = verifySharedNodeAfterOperatorRefusal()

  @Test
  fun sharedNodeWaitsThroughRetryableOperatorDenialButConnectsAfterTerminalDenial() = verifySharedNodeAfterOperatorRefusal(sharedLogin = true)

  private fun verifySharedNodeAfterOperatorRefusal(sharedLogin: Boolean = false) =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      app
        .getSharedPreferences("openclaw.node", 0)
        .edit()
        .clear()
        .commit()
      val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("shared-node-${UUID.randomUUID()}", 0))
      prefs.setManualTls(false)
      val runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
      val sharedToken = if (sharedLogin) "shared-test-token" else null
      val terminalAttempt = CompletableDeferred<GatewayWireRequest>()
      val denied = ErrorShape("FORBIDDEN", "Operator access denied", GatewayErrorDetails("OPERATOR_ACCESS_DENIED", false, null))
      val requests = CopyOnWriteArrayList<GatewayWireRequest>()
      val wire =
        GatewayWireTestServer { request ->
          requests += request
          suspend {
            if (request.method == "connect" && request.params["role"]?.jsonPrimitive?.content == "operator") {
              when {
                !sharedLogin -> request.reject(ErrorShape("INVALID_REQUEST", "Pairing approval required", details = GatewayErrorDetails(code = "PAIRING_REQUIRED", canRetryWithDeviceToken = false, recommendedNextStep = null, pauseReconnect = true, requestId = "manual-operator", reason = "not-paired")))
                request.connection == 1 -> request.reject(denied.copy(retryable = true))
                else -> terminalAttempt.complete(request)
              }
            } else if (request.method == "connect") {
              request.reply("""{"server":{"host":"Shared node"},"auth":{"role":"node","scopes":[]}}""")
            } else {
              request.reply("{}")
            }
          }
        }
      try {
        runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(sharedToken, null, null))
        if (sharedLogin) {
          val refusal = withTimeout(10_000) { terminalAttempt.await() }
          assertEquals(2, refusal.connection)
          assertEquals(2, wire.lastConnection)
          assertFalse(runtime.nodeConnected.value)
          assertTrue(refusal.reject(denied))
        }
        await { runtime.nodeConnected.value }
        assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
        assertFalse(runtime.nodeIsPersonal.value)
        val connects = requests.filter { it.method == "connect" }
        if (sharedToken == null) {
          assertEquals(listOf("operator", "node"), connects.map { it.params["role"]?.jsonPrimitive?.content })
        } else {
          val node = connects.single { it.params["role"]?.jsonPrimitive?.content == "node" }
          val login = node.params.getValue("auth").jsonObject
          assertEquals(mapOf("token" to sharedToken), login.mapValues { it.value.jsonPrimitive.content })
        }
        assertFalse(requests.any { it.method == "device.pair.approvePersonal" })
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        wire.close()
      }
    }

  @Test
  fun replacingAWaitingGatewayRetiresItsNodeAdmission() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      app
        .getSharedPreferences("openclaw.node", 0)
        .edit()
        .clear()
        .commit()
      val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("waiting-node-${UUID.randomUUID()}", 0))
      prefs.setManualTls(false)
      val runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
      val heldOperator = CompletableDeferred<GatewayWireRequest>()
      val firstRequests = CopyOnWriteArrayList<GatewayWireRequest>()
      val secondRequests = CopyOnWriteArrayList<GatewayWireRequest>()
      val first =
        GatewayWireTestServer { request ->
          firstRequests += request
          if (request.method == "connect" && request.params["role"]?.jsonPrimitive?.content == "operator") heldOperator.complete(request)
          suspend { }
        }
      val second =
        GatewayWireTestServer { request ->
          secondRequests += request
          suspend {
            when (request.method) {
              "connect" -> {
                val role =
                  request.params
                    .getValue("role")
                    .jsonPrimitive.content
                val scopes = if (role == "operator") "[\"operator.read\",\"operator.write\"]" else "[]"
                request.reply("""{"server":{"host":"Replacement Gateway"},"auth":{"role":"$role","scopes":$scopes}}""")
              }

              "agents.list" -> {
                request.reply("""{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}""")
              }

              "node.list" -> {
                request.reply("""{"nodes":[]}""")
              }

              else -> {
                request.reply("{}")
              }
            }
          }
        }
      try {
        runtime.connect(first.endpoint, NodeRuntime.GatewayConnectAuth(null, null, null))
        val obsolete = withTimeout(10_000) { heldOperator.await() }
        runtime.connect(second.endpoint, NodeRuntime.GatewayConnectAuth(null, null, null))
        await { runtime.nodeConnected.value && runtime.gatewayConnectionDisplay.value.isConnected }
        obsolete.reply("""{"server":{"host":"Old Gateway"},"auth":{"role":"operator","scopes":["operator.read","operator.write"]}}""")
        delay(100)
        assertFalse(firstRequests.any { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" })
        assertEquals(1, secondRequests.count { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" })
      } finally {
        closeNodeRuntimeTestFixture(runtime)
        first.close()
        second.close()
      }
    }

  private enum class ApprovalReply { Normal, Disconnect, Timeout, AckThenClose, AckThenRequestChanges, DisconnectBeforeCommit }

  private suspend fun acknowledgeThenCloseBeforeReconciliation(
    runtime: NodeRuntime,
    request: GatewayWireRequest,
    payload: String,
    whileHeld: suspend () -> Unit = {},
  ) {
    ReflectionHelpers.getField<Mutex>(runtime, "gatewaySwitchMutex").withLock {
      val operator = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
      val lease = checkNotNull(operator.captureRequestLease(request.gatewayId))
      val socket = ReflectionHelpers.getField<Any>(operator, "currentConnection")
      val pending = ReflectionHelpers.getField<Map<String, CompletableDeferred<RpcResult>>>(socket, "pending")
      val id = ReflectionHelpers.getField<JsonElement>(request, "id").jsonPrimitive.content
      val waiter = pending.getValue(id)
      assertTrue(request.reply(payload))
      val receipt = withTimeout(3_000) { waiter.await() }
      assertTrue(receipt.ok)
      assertEquals(payload, receipt.payloadJson)
      assertTrue(request.socket.close(1000, "after correlated ACK"))
      await { !lease.isCurrent() }
      whileHeld()
    }
  }

  private fun verifyEnrollment(
    delayAgentDiscovery: Boolean = false,
    advertised: Boolean = true,
    accepted: Boolean = true,
    reconnectAsShared: Boolean = false,
    reconnectOperator: Boolean = false,
    disconnectBoth: Boolean = false,
    approvalReply: ApprovalReply = ApprovalReply.Normal,
    delayOperatorAdmission: Boolean = false,
  ) = runBlocking {
    val app = RuntimeEnvironment.getApplication()
    app
      .getSharedPreferences("openclaw.node", 0)
      .edit()
      .clear()
      .commit()
    val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("personal-node-${UUID.randomUUID()}", 0))
    prefs.setManualTls(false)
    val runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
    val approved = AtomicBoolean()
    val nodeAccepted = AtomicBoolean()
    val personalHello = AtomicBoolean(true)
    val holdOperatorHello = AtomicBoolean(false)
    val releaseOperatorHello = CompletableDeferred<Unit>()
    val holdNodeHello = AtomicBoolean(false)
    val releaseNodeHello = CompletableDeferred<Unit>()
    val requests = CopyOnWriteArrayList<GatewayWireRequest>()
    val agentDiscoveryReplied = CompletableDeferred<Unit>()
    val firstNodeRequest = CompletableDeferred<Unit>()
    val operatorAdmitted = AtomicBoolean(false)
    val nodeBeforeOperatorAdmission = AtomicBoolean(false)
    val nodeRejected = CompletableDeferred<Unit>()
    val approvalSeen = CompletableDeferred<Unit>()
    val interruptedWrite = AtomicBoolean()
    val stillPending = "Same request still pending after the uncommitted write"
    val requestId = "personal-request"
    val replacementId = "replacement-request"
    val requestChanged = AtomicBoolean()
    val replacementRejected = AtomicBoolean()
    val staleProbe = CompletableDeferred<Unit>()

    fun pendingId(): String = if (requestChanged.get()) replacementId else requestId
    val wire =
      GatewayWireTestServer { request ->
        requests += request
        suspend {
          when (request.method) {
            "connect" -> {
              val role =
                request.params
                  .getValue("role")
                  .jsonPrimitive.content
              if (role == "node") {
                if (!operatorAdmitted.get()) nodeBeforeOperatorAdmission.set(true)
                firstNodeRequest.complete(Unit)
              }
              if (role == "operator") {
                if (delayOperatorAdmission && !operatorAdmitted.get()) {
                  withTimeoutOrNull(500) { firstNodeRequest.await() }
                }
                if (approvalReply == ApprovalReply.DisconnectBeforeCommit && interruptedWrite.get()) {
                  val node = ReflectionHelpers.getField<GatewaySession>(runtime, "nodeSession")
                  await {
                    ReflectionHelpers.getField<GatewayConnectionProblem?>(runtime, "nodeConnectionProblem")?.message == stillPending &&
                      ReflectionHelpers.getField<Any?>(node, "currentConnection") == null
                  }
                }
                if (holdOperatorHello.get()) releaseOperatorHello.await()
                operatorAdmitted.set(true)
                val methods = if (advertised) "\"agents.list\",\"device.pair.approvePersonal\"" else "\"agents.list\""
                request.reply("""{"server":{"host":"Personal node proof"},"features":{"methods":[$methods]},"auth":{"role":"operator","scopes":["operator.read","operator.write"]}}""")
              } else if (approved.get()) {
                if (holdNodeHello.get()) releaseNodeHello.await()
                nodeAccepted.set(true)
                val personal = if (personalHello.get()) ",\"personalNode\":true" else ""
                request.reply("""{"server":{"host":"Personal node proof"},"auth":{"role":"node","scopes":[]$personal}}""")
              } else {
                if (!delayAgentDiscovery) agentDiscoveryReplied.await()
                if (requestChanged.get() && replacementRejected.getAndSet(true)) staleProbe.complete(Unit)
                request.reject(
                  ErrorShape(
                    "INVALID_REQUEST",
                    if (interruptedWrite.get()) stillPending else "Pairing approval required",
                    details = GatewayErrorDetails(code = "PAIRING_REQUIRED", canRetryWithDeviceToken = false, recommendedNextStep = "wait_then_retry", requestId = pendingId(), reason = "role-upgrade", pauseReconnect = true),
                  ),
                )
                nodeRejected.complete(Unit)
              }
            }

            "agents.list" -> {
              if (delayAgentDiscovery) {
                nodeRejected.await()
                await { ReflectionHelpers.getField<GatewayConnectionProblem?>(runtime, "nodeConnectionProblem")?.requestId == requestId }
              }
              request.reply("""{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}""")
              agentDiscoveryReplied.complete(Unit)
            }

            "node.list" -> {
              val device =
                requests
                  .firstOrNull { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" }
                  ?.params
                  ?.get("device")
                  ?.jsonObject
                  ?.get("id")
                  ?.jsonPrimitive
                  ?.content
              request.reply(if (approved.get() && device != null) """{"nodes":[{"nodeId":"$device","paired":true,"connected":${nodeAccepted.get()},"approvalState":"pending-approval","pendingRequestId":"capabilities"}]}""" else """{"nodes":[]}""")
            }

            "device.pair.approvePersonal" -> {
              assertEquals(
                pendingId(),
                request.params
                  .getValue("requestId")
                  .jsonPrimitive.content,
              )
              assertEquals(setOf("requestId"), request.params.keys)
              if (accepted) {
                if (approvalReply == ApprovalReply.DisconnectBeforeCommit && interruptedWrite.compareAndSet(false, true)) {
                  assertTrue(request.socket.close(1000, "write not committed"))
                } else if (approved.getAndSet(true)) {
                  request.reject(ErrorShape("INVALID_REQUEST", "unknown requestId"))
                } else {
                  when (approvalReply) {
                    ApprovalReply.Normal, ApprovalReply.DisconnectBeforeCommit -> {
                      request.reply("""{"requestId":"$requestId","device":{"deviceId":"own-device"}}""")
                    }

                    ApprovalReply.Disconnect -> {
                      request.socket.close(1000, "approval reply lost fixture")
                    }

                    ApprovalReply.Timeout -> {}

                    ApprovalReply.AckThenClose, ApprovalReply.AckThenRequestChanges -> {
                      if (requestChanged.get()) {
                        request.reply("""{"requestId":"$replacementId"}""")
                      } else {
                        holdOperatorHello.set(true)
                        acknowledgeThenCloseBeforeReconciliation(runtime, request, """{"requestId":"$requestId"}""") {
                          if (approvalReply == ApprovalReply.AckThenRequestChanges) {
                            approved.set(false)
                            requestChanged.set(true)
                            ReflectionHelpers.getField<GatewaySession>(runtime, "nodeSession").reconnect()
                            await { ReflectionHelpers.getField<GatewayConnectionProblem?>(runtime, "nodeConnectionProblem")?.requestId == replacementId }
                          }
                        }
                      }
                    }
                  }
                }
              } else {
                request.reject(ErrorShape("FORBIDDEN", "Personal enrollment denied"))
              }
              approvalSeen.complete(Unit)
            }

            else -> {
              request.reply("{}")
            }
          }
        }
      }
    try {
      runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(token = null, bootstrapToken = null, password = null))
      withTimeout(10_000) { nodeRejected.await() }
      if (advertised) {
        withTimeout(10_000) { approvalSeen.await() }
        if (approvalReply == ApprovalReply.AckThenClose) {
          assertTrue("No node handshake after the correlated approval ACK and operator close", withTimeoutOrNull(5_000) { runtime.nodeConnected.first { it } } == true)
          releaseOperatorHello.complete(Unit)
        }
        if (approvalReply == ApprovalReply.AckThenRequestChanges) {
          assertFalse(
            "Retired ACK probed the replacement request",
            withTimeoutOrNull(750) {
              staleProbe.await()
              true
            } == true,
          )
          releaseOperatorHello.complete(Unit)
        }
        if (accepted) await { runtime.nodeConnected.value && runtime.nodeIsPersonal.value && runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval }
      } else {
        await {
          runtime.gatewayConnectionDisplay.value.problem
            ?.isPairingRequired == true
        }
      }
      if (delayOperatorAdmission) {
        assertFalse("Node upgrade arrived before the operator was admitted", nodeBeforeOperatorAdmission.get())
      }
      val approvals = requests.filter { it.method == "device.pair.approvePersonal" }
      if (approvalReply == ApprovalReply.Normal) {
        assertEquals(if (advertised) 1 else 0, approvals.size)
      } else if (approvalReply == ApprovalReply.AckThenRequestChanges) {
        assertEquals(
          listOf(requestId, replacementId),
          approvals.map {
            it.params
              .getValue("requestId")
              .jsonPrimitive.content
          },
        )
        assertFalse(staleProbe.isCompleted)
      } else if (approvalReply == ApprovalReply.DisconnectBeforeCommit) {
        assertEquals(2, approvals.size)
        assertEquals(2, approvals.map { it.connection }.distinct().size)
      } else {
        assertTrue(approvals.size in 1..2)
      }
      val connects = requests.filter { it.method == "connect" }
      if (approvalReply == ApprovalReply.AckThenRequestChanges) {
        assertEquals(3, connects.count { it.params["role"]?.jsonPrimitive?.content == "node" })
      }
      val deviceIds =
        connects
          .map {
            it.params
              .getValue("device")
              .jsonObject
              .getValue("id")
              .jsonPrimitive.content
          }.toSet()
      assertEquals(1, deviceIds.size)
      assertFalse(requests.any { it.method == "device.pair.approve" || it.method == "node.pair.approve" })
      assertEquals(advertised && accepted, runtime.nodeConnected.value)
      assertEquals(advertised && accepted, runtime.nodeIsPersonal.value)
      if (advertised && accepted) {
        assertTrue(runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval)
        assertTrue(
          canFinishOnboarding(
            isConnected = runtime.gatewayConnectionDisplay.value.isConnected,
            isNodeConnected = runtime.nodeConnected.value,
            nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
            isPersonalNode = runtime.nodeIsPersonal.value,
          ),
        )
      }
      if (advertised && accepted) {
        assertTrue(connects.count { it.params["role"]?.jsonPrimitive?.content == "node" } >= 2)
      } else {
        assertEquals(1, connects.count { it.params["role"]?.jsonPrimitive?.content == "node" })
      }
      if (reconnectOperator || disconnectBoth) {
        val nodeConnects = requests.count { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" }
        holdOperatorHello.set(true)
        holdNodeHello.set(disconnectBoth)
        requests.last { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "operator" }.socket.close(1000, "operator reconnect fixture")
        if (disconnectBoth) {
          requests.last { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" }.socket.close(1000, "node reconnect fixture")
        }
        await {
          !runtime.gatewayConnectionDisplay.value.isConnected &&
            runtime.nodeConnected.value == !disconnectBoth && runtime.nodeIsPersonal.value == !disconnectBoth
        }
        var refreshes = 0

        fun continuePermissions(): OnboardingStep? =
          continueOnboardingFromPermissions(
            transportReady = runtime.gatewayConnectionDisplay.value.isConnected && runtime.nodeConnected.value,
            ready =
              canFinishOnboarding(
                isConnected = runtime.gatewayConnectionDisplay.value.isConnected,
                isNodeConnected = runtime.nodeConnected.value,
                nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
                isPersonalNode = runtime.nodeIsPersonal.value,
              ),
            requiresNodeApprovalAfterApply = false,
            nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
            isPersonalNode = runtime.nodeIsPersonal.value,
            refreshNodeApproval = { runtime.refreshNodesDevices() },
            refreshGatewayConnection = {
              refreshes += 1
              runtime.refreshGatewayConnection()
            },
            completeOnboarding = { prefs.setOnboardingCompleted(true) },
          )
        assertEquals(OnboardingStep.Recovery, continuePermissions())
        assertFalse(prefs.onboardingCompleted.value)
        assertFalse(app.getSharedPreferences("openclaw.node", 0).getBoolean("onboarding.completed", false))
        assertEquals(0, refreshes)
        releaseOperatorHello.complete(Unit)
        releaseNodeHello.complete(Unit)
        await { runtime.gatewayConnectionDisplay.value.isConnected && runtime.nodeConnected.value && runtime.nodeIsPersonal.value }
        assertEquals(null, continuePermissions())
        assertTrue(prefs.onboardingCompleted.value)
        assertTrue(app.getSharedPreferences("openclaw.node", 0).getBoolean("onboarding.completed", false))
        assertEquals(0, refreshes)
        assertEquals(nodeConnects + if (disconnectBoth) 1 else 0, requests.count { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" })
      }
      if (reconnectAsShared) {
        runtime.disconnect()
        await { !runtime.nodeConnected.value }
        assertFalse(runtime.nodeIsPersonal.value)
        personalHello.set(false)
        nodeAccepted.set(false)
        runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(token = null, bootstrapToken = null, password = null))
        await { runtime.nodeConnected.value && runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval }
        assertFalse(runtime.nodeIsPersonal.value)
        assertFalse(
          canFinishOnboarding(
            isConnected = runtime.gatewayConnectionDisplay.value.isConnected,
            isNodeConnected = runtime.nodeConnected.value,
            nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
            isPersonalNode = runtime.nodeIsPersonal.value,
          ),
        )
      }
    } finally {
      releaseNodeHello.complete(Unit)
      releaseOperatorHello.complete(Unit)
      agentDiscoveryReplied.complete(Unit)
      nodeRejected.complete(Unit)
      closeNodeRuntimeTestFixture(runtime)
      wire.close()
    }
  }

  private suspend fun await(condition: () -> Boolean) {
    withTimeout(10_000) {
      while (!condition()) delay(1)
    }
  }
}
