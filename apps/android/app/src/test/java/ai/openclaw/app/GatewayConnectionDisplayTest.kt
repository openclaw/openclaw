package ai.openclaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class GatewayConnectionDisplayTest {
  @Test
  fun networkProblemSurvivesAutomaticRetryAndSuccessClearsTheDisplay() {
    val networkProblem = problem("NETWORK_UNREACHABLE").copy(pauseReconnect = false, retryable = true)
    assertSame(networkProblem, gatewayProblemAfterDisconnect(networkProblem, "Reconnecting…"))
    assertNull(gatewayProblemAfterDisconnect(networkProblem, "Offline"))
    assertNull(gatewayProblemAfterDisconnect(problem("AUTH_TOKEN_MISSING"), "Reconnecting…"))
    val display =
      gatewayConnectionDisplay(
        operatorConnected = true,
        nodeConnected = true,
        operatorStatusText = "Connected",
        nodeStatusText = "Connected",
        operatorProblem = networkProblem,
        nodeProblem = networkProblem,
      )
    assertNull(display.problem)
  }

  @Test
  fun operatorProblemStaysCorrelatedWhenNodeConnects() {
    val operatorProblem = problem("AUTH_TOKEN_MISSING")
    val nodeProblem = problem("DEVICE_IDENTITY_REQUIRED")

    val display =
      gatewayConnectionDisplay(
        operatorConnected = false,
        nodeConnected = true,
        operatorStatusText = "Gateway error: unauthorized",
        nodeStatusText = "Connected",
        operatorProblem = operatorProblem,
        nodeProblem = nodeProblem,
      )

    assertEquals("Connected (operator: Gateway error: unauthorized)", display.statusText)
    assertSame(operatorProblem, display.problem)
  }

  @Test
  fun nodeProblemIsSelectedWhenOperatorHasNoStatus() {
    val operatorProblem = problem("AUTH_TOKEN_MISSING")
    val nodeProblem = problem("DEVICE_IDENTITY_REQUIRED")

    val display =
      gatewayConnectionDisplay(
        operatorConnected = false,
        nodeConnected = false,
        operatorStatusText = "Offline",
        nodeStatusText = "Gateway error: device identity required",
        operatorProblem = operatorProblem,
        nodeProblem = nodeProblem,
      )

    assertEquals("Gateway error: device identity required", display.statusText)
    assertSame(nodeProblem, display.problem)
  }

  @Test
  fun conflictingPairingRequestsLeaveTheManualCommandWithoutAnExactId() {
    val operator = problem("PAIRING_REQUIRED").copy(requestId = "operator-request")
    val node = problem("PAIRING_REQUIRED").copy(requestId = "merged-request", recommendedNextStep = "wait_then_retry")

    fun display(nodeProblem: GatewayConnectionProblem?) = gatewayConnectionDisplay(false, false, "Operator approval required", "Node approval required", operator, nodeProblem)

    assertEquals(operator.copy(requestId = null), display(node).problem)
    assertEquals("merged-request", node.requestId)
    assertSame(operator, display(null).problem)
    assertSame(operator, display(node.copy(requestId = operator.requestId)).problem)
  }

  private fun problem(code: String): GatewayConnectionProblem =
    GatewayConnectionProblem(
      code = code,
      message = code,
      reason = null,
      requestId = null,
      recommendedNextStep = null,
      pauseReconnect = true,
      retryable = false,
    )
}
