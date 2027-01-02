package ai.openclaw.app.ui

import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.R
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.gateway.normalizeGatewayTlsFingerprintInput
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Row
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.vectorResource

/** Decides whether this phone trusts the certificate. A replaced one makes Cancel the prominent choice. */
@Composable
internal fun GatewayTrustDialog(
  prompt: NodeRuntime.GatewayTrustPrompt,
  onAccept: (String?) -> Unit,
  onUseSystemTrust: () -> Unit,
  onDecline: () -> Unit,
) {
  val context = LocalContext.current
  val presented = prompt.fingerprintSha256
  val previous = prompt.previousFingerprintSha256?.takeIf { it.isNotBlank() }
  val systemTrust = prompt.systemTrustAvailable
  val changed = !systemTrust && (previous != null || prompt.systemTrustLost)
  // Android trusting a new certificate is no reason to drop the saved one without being asked.
  val replacesPin = systemTrust && previous != null
  var pinned by rememberSaveable(prompt.endpoint.stableId) { mutableStateOf(if (replacesPin) null else !systemTrust) }
  var typed by rememberSaveable(prompt.endpoint.stableId, prompt.probeFailure) { mutableStateOf("") }
  val entered = normalizeGatewayTlsFingerprintInput(typed)
  val host = formatGatewayAuthority(prompt.endpoint.host, prompt.endpoint.port).removeSuffix(":443") + prompt.endpoint.contextPath
  val accept = { onAccept(if (presented == null) entered else null) }

  ConnectDialog(onDismissRequest = onDecline, title = nativeString("Gateway certificate")) {
    ConnectPage(
      title = nativeString("Gateway certificate"),
      onBack = onDecline,
      primary = { modifier ->
        when {
          changed -> ClawPrimaryButton(text = stringResource(R.string.cancel), onClick = onDecline, modifier = modifier)
          pinned == null -> ClawSecondaryButton(text = nativeString("Connect"), onClick = {}, modifier = modifier, enabled = false)
          systemTrust && pinned == false -> ClawPrimaryButton(text = nativeString("Connect"), onClick = onUseSystemTrust, modifier = modifier)
          presented == null && entered == null -> ClawSecondaryButton(text = nativeString("Trust and connect"), onClick = {}, modifier = modifier, enabled = false)
          else -> ClawPrimaryButton(text = if (systemTrust) nativeString("Connect") else nativeString("Trust and connect"), onClick = accept, modifier = modifier)
        }
      },
      secondary = { modifier ->
        if (changed) {
          ClawTextButton(text = nativeString("Trust new certificate"), onClick = accept, modifier = modifier, enabled = presented != null || entered != null)
        } else {
          ClawTextButton(text = stringResource(R.string.cancel), onClick = onDecline, modifier = modifier)
        }
      },
    ) {
      if (changed) {
        val danger = ClawTheme.colors.danger
        ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_warning), nativeString("Certificate changed"), host, tint = danger, titleColor = danger)
      } else if (replacesPin) {
        ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_warning), nativeString("Certificate changed"), host)
      } else {
        ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_verified_user), nativeString("Trust this Gateway?"), host)
      }
      ConnectNote(
        text =
          when {
            presented == null -> nativeString("OpenClaw couldn’t read the certificate. Get its SHA-256 fingerprint from the Gateway computer.")
            replacesPin -> nativeString("This is not the certificate you saved. Android trusts the new one. Choose how to continue.")
            systemTrust -> nativeString("Android now trusts this certificate.")
            changed -> nativeString("Someone could be intercepting this connection. Cancel unless the new fingerprint matches the one on the Gateway computer.")
            else -> nativeString("Compare this SHA-256 fingerprint with the one on the Gateway computer.")
          },
        color = if (changed) ClawTheme.colors.text else ClawTheme.colors.textMuted,
      )
      if (systemTrust) {
        ConnectLabel(nativeString("Trust method"))
        ConnectChoices(
          listOf(
            ConnectChoice(nativeString("Use Android system trust"), selected = pinned == false) { pinned = false },
            ConnectChoice(nativeString("Trust only this certificate"), selected = pinned == true, detail = nativeString("You’ll need to verify it again if the certificate changes.")) { pinned = true },
          ),
        )
      }
      when {
        presented != null -> {
          ConnectFingerprint(if (changed || replacesPin) nativeString("New SHA-256") else "SHA-256", presented)
        }

        pinned == true -> {
          ConnectField(
            label = nativeString("SHA-256 fingerprint"),
            value = typed,
            onValueChange = { typed = it },
            placeholder = "12:34:56:78:9A:BC:…",
            modifier = Modifier.testTag("gateway-fingerprint"),
          )
          Row {
            ClawTextButton(
              text = nativeString("Paste"),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_paste),
              onClick = { typed = context.clipboardText().orEmpty() },
            )
          }
        }
      }
      if (previous != null) ConnectFingerprint(nativeString("Saved SHA-256"), previous)
    }
  }
}
