package ai.openclaw.app

import ai.openclaw.app.ui.chat.ChatOfflineNoticeKind
import ai.openclaw.app.ui.chat.resolveChatOfflineNotice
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
  fun automaticRetriesStayQuietThenShowOneHint() {
    val retry = GatewayConnectionDisplay(false, "Gateway error: 503 Service Unavailable", null)
    val starting = problem("GATEWAY_STARTING").copy(pauseReconnect = false, retryable = true)
    assertEquals(ChatOfflineNoticeKind.None, resolveChatOfflineNotice(retry, 0))
    assertEquals(ChatOfflineNoticeKind.None, resolveChatOfflineNotice(retry.copy(problem = starting), 2_999))
    assertEquals(ChatOfflineNoticeKind.Reconnecting, resolveChatOfflineNotice(retry, 3_000))
    assertEquals(ChatOfflineNoticeKind.Reconnecting, resolveChatOfflineNotice(retry.copy(statusText = "Reconnecting…"), 14_999))
    assertEquals(ChatOfflineNoticeKind.None, resolveChatOfflineNotice(retry.copy(isConnected = true), 30_000))
  }

  @Test
  fun aFirstConnectionOrRequiredActionShowsRecoveryImmediately() {
    val retry = GatewayConnectionDisplay(false, "Connecting…", null)
    val pairing = problem("PAIRING_REQUIRED").copy(pauseReconnect = false)
    assertEquals(ChatOfflineNoticeKind.Panel, resolveChatOfflineNotice(retry, null))
    assertEquals(ChatOfflineNoticeKind.Panel, resolveChatOfflineNotice(retry.copy(statusText = "Reconnecting…"), 15_000))
    assertEquals(ChatOfflineNoticeKind.Panel, resolveChatOfflineNotice(retry.copy(statusText = "Offline"), 0))
    assertEquals(ChatOfflineNoticeKind.Panel, resolveChatOfflineNotice(retry.copy(problem = problem("AUTH_UNAUTHORIZED")), 0))
    assertEquals(ChatOfflineNoticeKind.Panel, resolveChatOfflineNotice(retry.copy(problem = pairing), 0))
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
