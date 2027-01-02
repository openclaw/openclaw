package ai.openclaw.app.ui

import ai.openclaw.app.GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GATEWAY_TLS_FINGERPRINT_MISMATCH
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource

/** What has to change before trying again. Each cause has one owner, so each has one first step. */
internal enum class GatewayIssueCause {
  GatewayLogin,
  LoginNotConfigured,
  ProxyLogin,
  Unreachable,
  UpdateGateway,
  UpdateApp,
  UpdateBoth,
  Certificate,
  Unknown,
}

internal fun gatewayIssueCause(problem: GatewayConnectionProblem?): GatewayIssueCause {
  val code = problem?.code.orEmpty()
  return when {
    problem == null -> GatewayIssueCause.Unknown
    problem.requiresVerifiedSignIn || code.startsWith("PROXY_AUTH_") -> GatewayIssueCause.ProxyLogin
    problem.isNetworkFailure -> GatewayIssueCause.Unreachable
    code == GATEWAY_TLS_FINGERPRINT_MISMATCH -> GatewayIssueCause.Certificate
    code == "PROTOCOL_MISMATCH" -> outdatedSide(problem)
    code == "AUTH_TOKEN_NOT_CONFIGURED" || code == "AUTH_PASSWORD_NOT_CONFIGURED" -> GatewayIssueCause.LoginNotConfigured
    code.startsWith("AUTH_") || code.endsWith("DEVICE_IDENTITY_REQUIRED") -> GatewayIssueCause.GatewayLogin
    else -> GatewayIssueCause.Unknown
  }
}

/** Without both versions there is no honest way to blame one side. */
private fun outdatedSide(problem: GatewayConnectionProblem): GatewayIssueCause {
  val expected = problem.expectedProtocol ?: return GatewayIssueCause.UpdateBoth
  val clientMin = problem.clientMinProtocol
  val clientMax = problem.clientMaxProtocol
  return when {
    clientMin != null && clientMin > expected -> GatewayIssueCause.UpdateGateway
    clientMax != null && clientMax < expected -> GatewayIssueCause.UpdateApp
    else -> GatewayIssueCause.UpdateBoth
  }
}

@Composable
internal fun GatewayConnectionIssueScreen(
  gatewayName: String,
  endpoint: GatewayEndpoint?,
  problem: GatewayConnectionProblem?,
  report: String,
  onBack: () -> Unit,
  onRetry: () -> Unit,
  onReviewAddress: () -> Unit,
  onReviewProxyLogin: () -> Unit,
  onNewSetupCode: () -> Unit,
  onEnterFingerprint: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val uriHandler = LocalUriHandler.current
  val cause = gatewayIssueCause(problem)
  val host = endpoint?.let { gatewayDisplayAddress(it).substringAfter("://") }
  ConnectPage(
    title = nativeString("Connection issue"),
    onBack = onBack,
    modifier = modifier,
    primary = {
      when (cause) {
        GatewayIssueCause.GatewayLogin -> ClawPrimaryButton(text = nativeString("Review Gateway login"), onClick = onReviewAddress, modifier = it)
        GatewayIssueCause.ProxyLogin -> ClawPrimaryButton(text = nativeString("Review proxy login"), onClick = onReviewProxyLogin, modifier = it)
        GatewayIssueCause.UpdateGateway, GatewayIssueCause.UpdateApp, GatewayIssueCause.UpdateBoth -> ClawPrimaryButton(text = nativeString("Retry after update"), onClick = onRetry, modifier = it)
        GatewayIssueCause.Certificate -> ClawPrimaryButton(text = nativeString("Use a new setup code"), onClick = onNewSetupCode, modifier = it)
        else -> ClawPrimaryButton(text = nativeString("Retry connection"), onClick = onRetry, modifier = it)
      }
    },
  ) {
    ConnectHeading(ImageVector.vectorResource(gatewayIssueIcon(cause)), gatewayIssueTitle(cause, gatewayName), gatewayIssueBody(cause, gatewayName, problem))
    if (cause == GatewayIssueCause.GatewayLogin || cause == GatewayIssueCause.ProxyLogin) {
      ClawRow(nativeString("Use a new setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard), onClick = onNewSetupCode)
    }
    if (cause == GatewayIssueCause.GatewayLogin && endpoint?.tlsEnabled == true) {
      ClawRow(nativeString("Review proxy login"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_vpn_key), onClick = onReviewProxyLogin)
    }
    if (cause == GatewayIssueCause.Certificate) {
      ClawRow(nativeString("Retry connection"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh), onClick = onRetry)
    }
    if (cause == GatewayIssueCause.Unreachable || cause == GatewayIssueCause.Certificate || cause == GatewayIssueCause.Unknown) {
      ClawRow(nativeString("Review address"), detail = host, icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit), onClick = onReviewAddress)
    }
    if (problem?.reason == GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON) {
      ClawRow(nativeString("Enter fingerprint manually"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_verified_user), onClick = onEnterFingerprint)
    }
    gatewayNetworkRecoveryHelpUrl(problem)?.let { url ->
      ClawRow(nativeString("Set up Tailscale"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new), onClick = { uriHandler.openUri(url) })
    }
    ConnectDetails(summary = listOfNotNull(host, gatewayIssueSummary(cause)).joinToString(" · "), report = report)
  }
}

internal fun gatewayIssueIcon(cause: GatewayIssueCause): Int =
  when (cause) {
    GatewayIssueCause.GatewayLogin, GatewayIssueCause.LoginNotConfigured, GatewayIssueCause.ProxyLogin -> R.drawable.ic_symbol_key
    GatewayIssueCause.Unreachable -> R.drawable.ic_symbol_wifi_off
    GatewayIssueCause.UpdateGateway, GatewayIssueCause.UpdateApp, GatewayIssueCause.UpdateBoth -> R.drawable.ic_symbol_system_update
    GatewayIssueCause.Certificate -> R.drawable.ic_symbol_warning
    GatewayIssueCause.Unknown -> R.drawable.ic_symbol_error
  }

internal fun gatewayIssueTitle(
  cause: GatewayIssueCause,
  gatewayName: String,
): String =
  when (cause) {
    GatewayIssueCause.GatewayLogin, GatewayIssueCause.ProxyLogin -> nativeString("Sign-in failed")
    GatewayIssueCause.LoginNotConfigured -> nativeString("Finish setup on your computer")
    GatewayIssueCause.Unreachable -> nativeString("Can’t reach \$gatewayName", gatewayName)
    GatewayIssueCause.UpdateGateway -> nativeString("Update on your computer")
    GatewayIssueCause.UpdateApp -> nativeString("Update this app")
    GatewayIssueCause.UpdateBoth -> nativeString("Update OpenClaw")
    GatewayIssueCause.Certificate -> nativeString("Certificate doesn’t match")
    GatewayIssueCause.Unknown -> nativeString("Couldn’t connect to \$gatewayName", gatewayName)
  }

internal fun gatewayIssueBody(
  cause: GatewayIssueCause,
  gatewayName: String,
  problem: GatewayConnectionProblem?,
): String =
  when (cause) {
    GatewayIssueCause.GatewayLogin -> {
      nativeString("\$gatewayName didn’t accept the Gateway token or password.", gatewayName)
    }

    GatewayIssueCause.LoginNotConfigured -> {
      nativeString("Set a Gateway token or password on the computer running \$gatewayName, then retry.", gatewayName)
    }

    GatewayIssueCause.ProxyLogin, GatewayIssueCause.Certificate -> {
      problem?.let(::recoveryGatewayAuthDetail) ?: nativeString("Check the Gateway connection.")
    }

    GatewayIssueCause.Unreachable -> {
      if (problem?.reason == "transport-cleanup" || problem?.reason == GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON) {
        recoveryGatewayAuthDetail(problem)
      } else {
        nativeString("Check that the Gateway is running and your phone can reach it. If you use Tailscale, check its connection.")
      }
    }

    GatewayIssueCause.UpdateGateway -> {
      nativeString("Update OpenClaw on the computer running \$gatewayName before reconnecting this phone.", gatewayName)
    }

    GatewayIssueCause.UpdateApp -> {
      nativeString("\$gatewayName needs a newer version of OpenClaw on this phone.", gatewayName)
    }

    GatewayIssueCause.UpdateBoth -> {
      nativeString("Update OpenClaw on this phone and on the computer running \$gatewayName before reconnecting.", gatewayName)
    }

    GatewayIssueCause.Unknown -> {
      problem?.message?.takeIf { it.isNotBlank() } ?: nativeString("Check the Gateway connection.")
    }
  }

private fun gatewayIssueSummary(cause: GatewayIssueCause): String =
  when (cause) {
    GatewayIssueCause.GatewayLogin -> nativeString("Authentication rejected")
    GatewayIssueCause.LoginNotConfigured -> nativeString("Gateway login not configured")
    GatewayIssueCause.ProxyLogin -> nativeString("Proxy sign-in required")
    GatewayIssueCause.Unreachable -> nativeString("No response")
    GatewayIssueCause.UpdateGateway -> nativeString("Incompatible Gateway version")
    GatewayIssueCause.UpdateApp -> nativeString("Incompatible app version")
    GatewayIssueCause.UpdateBoth -> nativeString("Incompatible versions")
    GatewayIssueCause.Certificate -> nativeString("Certificate mismatch")
    GatewayIssueCause.Unknown -> nativeString("Connection failed")
  }
