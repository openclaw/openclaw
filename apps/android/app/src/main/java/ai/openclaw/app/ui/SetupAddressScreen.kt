package ai.openclaw.app.ui

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Security
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun ManualGatewaySetupScreen(
  manualHost: String,
  manualTls: Boolean,
  token: String,
  password: String,
  error: String?,
  mascotMood: MascotMood,
  onBack: () -> Unit,
  onManualHostChange: (String) -> Unit,
  onManualTlsChange: (Boolean) -> Unit,
  onTokenChange: (String) -> Unit,
  onPasswordChange: (String) -> Unit,
  onPair: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val transport =
    remember(manualHost, manualTls) {
      gatewayManualTransportPresentation(
        hostInput = manualHost,
        requestedTls = manualTls,
      )
    }
  val fontScale = LocalDensity.current.fontScale
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize().imePadding(), verticalArrangement = Arrangement.SpaceBetween) {
      LazyColumn(
        modifier = Modifier.weight(1f),
        contentPadding = PaddingValues(bottom = 18.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
      ) {
        item {
          OnboardingHeader(title = nativeText("Manual setup"), onBack = onBack)
        }
        item {
          LabeledField(label = nativeString("Gateway URL")) {
            ClawTextField(value = manualHost, onValueChange = onManualHostChange, placeholder = nativeString("https://gateway.example.test"), modifier = Modifier.fillMaxWidth())
            Text(
              text = nativeString("Use the Gateway computer's LAN address or secure remote hostname."),
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
        item {
          LabeledField(label = nativeString("Token")) {
            ClawTextField(value = token, onValueChange = onTokenChange, placeholder = nativeString("Paste token"), secret = true)
            Text(
              text = nativeString("Paste a shared Gateway token or operator-issued token."),
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
        item {
          LabeledField(label = nativeString("Password")) {
            ClawTextField(value = password, onValueChange = onPasswordChange, placeholder = nativeString("Password optional"), secret = true)
          }
        }
        if (!manualHost.contains("://")) {
          item {
            LabeledField(label = nativeString("Connection security")) {
              BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val stacked = onboardingFormUsesStackedLayout(maxWidth.value, fontScale)
                if (stacked) {
                  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(9.dp)) {
                    GatewayTransportChoices(transport, onManualTlsChange, Modifier.fillMaxWidth())
                  }
                } else {
                  Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                    GatewayTransportChoices(transport, onManualTlsChange)
                  }
                }
              }
              transport.helperText?.let { helperText ->
                Text(
                  text = helperText,
                  style = ClawTheme.type.caption,
                  color = ClawTheme.colors.textMuted,
                )
              }
            }
          }
        }
        error?.let { message ->
          item {
            Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
              WelcomeLogo(mood = mascotMood)
            }
          }
          item {
            InlineError(title = nativeString("Could not test connection"), body = message)
          }
        }
      }
      OnboardingActions {
        ClawPrimaryButton(text = nativeString("Test connection"), icon = Icons.Default.Security, onClick = onPair, modifier = Modifier.onboardingActionButton())
      }
    }
  }
}

@Composable
internal fun LabeledField(
  label: String,
  content: @Composable ColumnScope.() -> Unit,
) {
  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(7.dp)) {
    Text(text = label, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    content()
  }
}

@Composable
private fun GatewayTransportChoices(
  transport: GatewayManualTransportPresentation,
  onTlsChange: (Boolean) -> Unit,
  modifier: Modifier = Modifier,
) {
  listOf(false, true).forEach { tls ->
    TogglePill(
      text = if (tls) nativeString("Secure (TLS)") else nativeString("Unencrypted"),
      selected = transport.effectiveTls == tls,
      enabled = tls || !transport.requiresTls,
      onClick = { onTlsChange(tls) },
      modifier = modifier,
    )
  }
}

@Composable
private fun TogglePill(
  text: String,
  selected: Boolean,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  onClick: () -> Unit,
) {
  Surface(
    selected = selected,
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.heightIn(min = 34.dp).semantics { role = Role.Button },
    shape = RoundedCornerShape(ClawTheme.radii.pill),
    color = if (selected) ClawTheme.colors.primary else ClawTheme.colors.surfaceRaised,
    contentColor = if (selected) ClawTheme.colors.primaryText else ClawTheme.colors.textMuted,
    border = BorderStroke(1.dp, if (selected) ClawTheme.colors.primary else ClawTheme.colors.border),
  ) {
    Box(modifier = Modifier.fillMaxHeight().padding(horizontal = 12.dp), contentAlignment = Alignment.Center) {
      Text(text = text, style = ClawTheme.type.label)
    }
  }
}
