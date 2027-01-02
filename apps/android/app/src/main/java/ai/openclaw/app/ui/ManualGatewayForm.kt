package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.gateway.isLocalCleartextGatewayHost
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class GatewayCredentialMethod {
  Token,
  Password,
}

/** A typed address and one credential. Secrets stay in memory, and only the chosen method is ever submitted. */
internal class ManualGatewayFormState(
  address: String = "",
  tlsChoice: Boolean? = null,
  method: GatewayCredentialMethod = GatewayCredentialMethod.Token,
  private val secureByDefault: Boolean = false,
) {
  var address by mutableStateOf(address)
    private set
  private var tlsChoice by mutableStateOf(tlsChoice)
  var method by mutableStateOf(method)
    private set
  var secret by mutableStateOf("")
    private set
  var error by mutableStateOf<String?>(null)

  val token: String get() = if (method == GatewayCredentialMethod.Token) secret else ""
  val password: String get() = if (method == GatewayCredentialMethod.Password) secret else ""

  /** The address decides when it names a scheme. Without one, a remote host is always secure and the switch decides for a private host. */
  val secure: Boolean get() = explicitTls(address) ?: if (address.isBlank()) tlsChoice ?: true else !local || (tlsChoice ?: secureByDefault)
  val local: Boolean get() = isLocalCleartextGatewayHost(manualGatewayHost(address))
  val blocked: Boolean get() = address.isNotBlank() && !secure && !local

  fun editAddress(value: String) {
    address = value
    error = null
  }

  fun editSecret(value: String) {
    secret = value
    error = null
  }

  fun chooseTls(enabled: Boolean) {
    tlsChoice = enabled
    // Naming the scheme lets the form explain why a remote address cannot go without encryption.
    if (explicitTls(address) != null || (!enabled && address.isNotBlank() && !local)) address = (if (enabled) "https://" else "http://") + address.trim().substringAfter("://")
    error = null
  }

  /** A secret typed for one method must not be sent as the other. */
  fun chooseMethod(value: GatewayCredentialMethod) {
    if (value == method) return
    method = value
    secret = ""
    error = null
  }

  fun prefill(
    address: String,
    tls: Boolean,
  ) {
    this.address = address
    tlsChoice = tls
    secret = ""
    error = null
  }

  fun clearSecret() {
    secret = ""
  }

  companion object {
    val Saver =
      listSaver<ManualGatewayFormState, String>(
        save = { listOf(it.address, it.tlsChoice?.toString().orEmpty(), it.method.name, it.secureByDefault.toString()) },
        restore = { ManualGatewayFormState(it[0], it[1].toBooleanStrictOrNull(), GatewayCredentialMethod.valueOf(it[2]), it[3].toBoolean()) },
      )
  }
}

private fun explicitTls(address: String): Boolean? =
  when (address.trim().substringBefore("://", "").lowercase()) {
    "https", "wss" -> true
    "http", "ws" -> false
    else -> null
  }

private fun manualGatewayHost(address: String): String {
  val authority = address.trim().substringAfter("://").substringBefore('/')
  return when {
    authority.startsWith('[') -> authority.substringAfter('[').substringBefore(']')
    authority.count { it == ':' } == 1 -> authority.substringBefore(':')
    else -> authority
  }
}

/** Validates the form without connecting. A null result leaves the reason in [ManualGatewayFormState.error]. */
internal fun ManualGatewayFormState.resolve(connect: () -> GatewayConnectPlan?): GatewayConnectPlan? {
  if (blocked) return null
  if (manualTokenLooksLikeSetupCode(token)) {
    error = nativeString("That looks like a setup code. Choose Use a setup code instead.")
    return null
  }
  return connect() ?: run {
    val problem = composeGatewayManualUrl(address, "", secure)?.let(::parseGatewayEndpointResult)?.error ?: GatewayEndpointValidationError.INVALID_URL
    error = gatewayEndpointValidationMessage(problem, GatewayEndpointInputSource.MANUAL)
    null
  }
}

@Composable
internal fun ManualGatewayScreen(
  form: ManualGatewayFormState,
  onBack: () -> Unit,
  onTest: () -> Unit,
  onUseSetupCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Manual setup"),
    onBack = onBack,
    modifier = modifier,
    primary = { fill ->
      if (form.address.isNotBlank() && !form.blocked) {
        ClawPrimaryButton(text = nativeString("Test connection"), onClick = onTest, modifier = fill)
      } else {
        ClawSecondaryButton(text = nativeString("Test connection"), onClick = {}, modifier = fill, enabled = false)
      }
    },
  ) {
    ConnectField(
      label = nativeString("Gateway URL"),
      value = form.address,
      onValueChange = form::editAddress,
      placeholder = "https://gateway.example.test",
      filled = true,
      keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
      modifier = Modifier.testTag("gateway-address"),
    )
    GatewayTlsRow(form)
    ConnectLabel(nativeString("Authentication"))
    CredentialMethodPicker(form.method, form::chooseMethod)
    ConnectField(
      label = if (form.method == GatewayCredentialMethod.Token) nativeString("Token") else nativeString("Password"),
      value = form.secret,
      onValueChange = form::editSecret,
      secret = true,
      filled = true,
      modifier = Modifier.testTag("gateway-secret"),
    )
    form.error?.let {
      ConnectError(it)
    }
    ClawRow(nativeString("Use a setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_key), onClick = onUseSetupCode)
  }
}

@Composable
private fun GatewayTlsRow(form: ManualGatewayFormState) {
  val colors = ClawTheme.colors
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  val warned = !form.secure
  val tint = if (form.blocked) colors.danger else colors.warning
  Row(
    Modifier
      .fillMaxWidth()
      .clip(shape)
      .clawFocusRing(interactionSource, shape)
      .toggleable(form.secure, interactionSource, LocalIndication.current, role = Role.Switch, onValueChange = form::chooseTls)
      .heightIn(min = ClawTheme.spacing.row)
      .padding(12.dp),
    horizontalArrangement = Arrangement.spacedBy(16.dp),
    verticalAlignment = if (warned) Alignment.Top else Alignment.CenterVertically,
  ) {
    Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      if (warned) {
        Icon(
          ImageVector.vectorResource(if (form.blocked) R.drawable.ic_symbol_error else R.drawable.ic_symbol_warning),
          contentDescription = null,
          modifier = Modifier.padding(top = 2.dp).size(20.dp),
          tint = tint,
        )
      }
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(nativeString("Secure connection (TLS)"), style = ClawTheme.type.body, color = colors.text)
        if (warned) {
          Text(
            if (form.blocked) nativeString("Turn on TLS to test this remote connection.") else nativeString("Traffic is unencrypted. Use only on a trusted private network."),
            style = ClawTheme.type.caption.copy(lineHeight = 18.2.sp),
            color = tint,
          )
        }
      }
    }
    ClawSwitch(checked = form.secure, onCheckedChange = null)
  }
}

/** Two joined choices whose widths follow their labels and share the space left over. */
@Composable
internal fun CredentialMethodPicker(
  selected: GatewayCredentialMethod,
  onSelect: (GatewayCredentialMethod) -> Unit,
  inset: Dp = 12.dp,
) {
  val stacked = connectUsesLargeText()
  Layout(
    modifier = SettingsMargin(top = 2.dp, bottom = 2.dp).then(Modifier.fillMaxWidth().padding(horizontal = inset).selectableGroup()),
    content = {
      GatewayCredentialMethod.entries.forEachIndexed { index, method ->
        val active = method == selected
        val interactionSource = remember { MutableInteractionSource() }
        val round = if (stacked) 24.dp else 26.dp
        val shape =
          when {
            stacked || active -> RoundedCornerShape(round)
            index == 0 -> RoundedCornerShape(topStart = round, bottomStart = round, topEnd = 8.dp, bottomEnd = 8.dp)
            else -> RoundedCornerShape(topStart = 8.dp, bottomStart = 8.dp, topEnd = round, bottomEnd = round)
          }
        Row(
          Modifier
            .clip(shape)
            .background(if (active) ClawTheme.colors.accentSoft else ClawTheme.colors.surface)
            .clawFocusRing(interactionSource, shape)
            .selectable(active, interactionSource, LocalIndication.current, role = Role.RadioButton) { onSelect(method) }
            .heightIn(min = ClawTheme.spacing.touchTarget)
            .padding(horizontal = 12.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
        ) {
          val color = if (active) ClawTheme.colors.selectedText else ClawTheme.colors.text
          if (active) Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(18.dp), tint = color)
          Text(if (method == GatewayCredentialMethod.Token) nativeString("Token") else nativeString("Password"), style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = color)
        }
      }
    },
  ) { measurables, constraints ->
    val gap = 3.dp.roundToPx()
    val total = constraints.maxWidth
    val wanted = measurables.map { it.maxIntrinsicWidth(Constraints.Infinity) }
    val rows = stacked || wanted.sum() + gap > total
    val widths = if (rows) wanted.map { total } else wanted.map { it + (total - gap - wanted.sum()) / measurables.size }
    val placeables = measurables.mapIndexed { index, item -> item.measure(Constraints(minWidth = widths[index], maxWidth = widths[index])) }
    val height = if (rows) placeables.sumOf { it.height } + gap else placeables.maxOf { it.height }
    layout(total, height) {
      var offset = 0
      placeables.forEach {
        if (rows) it.placeRelative(0, offset) else it.placeRelative(offset, 0)
        offset += (if (rows) it.height else it.width) + gap
      }
    }
  }
}
