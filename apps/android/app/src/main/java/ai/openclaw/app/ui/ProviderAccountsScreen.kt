package ai.openclaw.app.ui

import ai.openclaw.app.GatewayModelProviderSummary
import ai.openclaw.app.GatewayProviderAccess
import ai.openclaw.app.GatewayProviderAccount
import ai.openclaw.app.GatewayProviderSignInKind
import ai.openclaw.app.GatewayProviderSignInMethod
import ai.openclaw.app.GatewayProviderUsage
import ai.openclaw.app.GatewayProviderUsageWindow
import ai.openclaw.app.ProviderAuthState
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit
import java.util.Locale

@Composable
internal fun ColumnScope.ProviderMethodsContent(
  rows: List<ProviderMethodRow>,
  initialQuery: String = "",
  onOpenAccounts: (String) -> Unit,
  onSignIn: (GatewayProviderSignInMethod) -> Unit,
) {
  var query by rememberSaveable { mutableStateOf(initialQuery) }
  val matches = rows.filter { it.matches(query) }
  CatalogSearchField(query, { query = it }, nativeString("Search providers"))
  matches.forEach { row ->
    ClawRow(
      title = row.name,
      detail = row.detail,
      emphasized = true,
      detailSpacing = 2.dp,
      leading = { ProviderBrandIcon(row.provider, size = 24.dp) },
      onClick = { if (row.method == null) onOpenAccounts(row.provider) else onSignIn(row.method) },
    )
  }
  if (matches.isEmpty()) {
    CatalogBlank(
      ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
      nativeString("No providers found"),
      nativeString("Clear search"),
      onAction = { query = "" },
    )
  }
}

@Composable
internal fun ProviderAccessDenied(
  gatewayName: String,
  onViewAccess: () -> Unit,
) = CatalogFallback(
  ImageVector.vectorResource(R.drawable.ic_symbol_lock),
  title = nativeString("Sign-in unavailable"),
  detail = nativeString("Check your access to \$gateway.", gatewayName),
) {
  ClawSecondaryButton(nativeString("View access"), onViewAccess)
}

@Composable
internal fun ColumnScope.ProviderAccessContent(
  gatewayName: String,
  onOpenModels: () -> Unit,
) {
  ClawRow(
    title = nativeString("View only"),
    detail = gatewayName,
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
    emphasized = true,
    detailSpacing = 2.dp,
  )
  CatalogProse(nativeString("Only admins can change access."))
  ClawRow(
    title = nativeString("Configured models"),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_view_list),
    emphasized = true,
    onClick = onOpenModels,
  )
}

@Composable
internal fun ColumnScope.ProviderAccountsContent(
  provider: ProviderRow,
  gatewayName: String,
  onOpenAccount: (GatewayProviderAccount) -> Unit,
  onRemoveAccount: ((GatewayProviderAccount) -> Unit)?,
  onCheckConnection: (() -> Unit)?,
  onOpenModels: () -> Unit,
) {
  val summary =
    if (provider.accounts.size == 1) {
      nativeString("1 account")
    } else {
      nativeString("\$count accounts", provider.accounts.size)
    }
  CatalogIntro(provider.name, "$gatewayName · $summary", leading = { ProviderBrandIcon(provider.id, size = 34.dp) })
  provider.accounts.forEachIndexed { index, account ->
    CatalogPanel {
      ClawRow(
        title = providerAccountName(account, index),
        detail = providerAccountDetail(account),
        icon = ImageVector.vectorResource(if (account.managedOnGateway) R.drawable.ic_symbol_computer else R.drawable.ic_symbol_person),
        emphasized = true,
        detailSpacing = 2.dp,
        onClick = { onOpenAccount(account) },
      )
      if (account.removable && onRemoveAccount != null) {
        ClawRow(
          title = nativeString("Remove sign-in"),
          detail = providerAccountName(account, index),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_logout),
          emphasized = true,
          detailSpacing = 2.dp,
          onClick = { onRemoveAccount(account) },
        )
      }
    }
  }
  onCheckConnection?.let { CheckConnectionRow(provider.name, it) }
  ClawRow(
    title = nativeString("All configured models"),
    detail = gatewayName,
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_view_list),
    emphasized = true,
    detailSpacing = 2.dp,
    onClick = onOpenModels,
  )
}

@Composable
internal fun ColumnScope.ManagedAccessContent(
  provider: ProviderRow,
  account: GatewayProviderAccount,
  gatewayName: String,
  onCheckConnection: (() -> Unit)?,
) {
  ClawRow(
    title = providerAccountName(account, provider.accounts.indexOf(account)),
    detail = listOf(provider.name, providerAccessLabel(account.access), nativeString("Configured")).joinToString(" · "),
    emphasized = true,
    detailSpacing = 2.dp,
    leading = { ProviderBrandIcon(provider.id, size = 24.dp) },
  )
  CatalogProse(
    if (account.access == GatewayProviderAccess.HostSignIn) {
      nativeString("Manage this sign-in on the computer running \$gateway.", gatewayName)
    } else {
      nativeString("Manage this key on the computer running \$gateway.", gatewayName)
    },
  )
  onCheckConnection?.let { CheckConnectionRow(provider.name, it) }
}

@Composable
private fun CheckConnectionRow(
  providerName: String,
  onClick: () -> Unit,
) = ClawRow(
  title = nativeString("Check provider connection"),
  detail = nativeString("Send a test request to \$provider", providerName),
  icon = ImageVector.vectorResource(R.drawable.ic_symbol_fact_check),
  emphasized = true,
  detailSpacing = 2.dp,
  onClick = onClick,
)

@Composable
internal fun ProviderCheckPage(
  provider: ProviderRow?,
  providerId: String,
  gatewayName: String,
  state: ProviderAuthState,
  onCancel: () -> Unit,
  onCheck: () -> Unit,
) {
  val name = provider?.name ?: providerDisplayName(providerId)
  val probe = state.probe?.takeIf { it.provider == providerId }
  CatalogPage(
    title = nativeString("Provider connection"),
    onNavigate = onCancel,
    footer = {
      if (probe?.status == "ok") {
        ClawSecondaryButton(nativeString("Done"), onCancel)
      } else {
        ClawTextButton(nativeString("Cancel"), onCancel)
        ClawPrimaryButton(nativeString("Check"), onCheck, loading = state.busy, enabled = !state.busy)
      }
    },
  ) {
    CatalogIntro(name, gatewayName, leading = { ProviderBrandIcon(providerId, size = 32.dp) })
    when {
      state.busy -> ProviderStatus(nativeString("Checking \$provider", name), icon = null)
      probe?.status == "ok" -> ProviderStatus(nativeString("\$provider responded to \$gateway’s request", name, gatewayName), R.drawable.ic_symbol_check_circle, status = ClawStatus.Success)
      probe != null -> ProviderStatus(providerProbeText(probe.status, name), R.drawable.ic_symbol_error)
      state.errorText != null -> ProviderStatus(nativeString("Couldn’t confirm the check"), R.drawable.ic_symbol_error)
      else -> CatalogProse(nativeString("\$gateway will send a test request to \$provider. This checks the provider, not each account.", gatewayName, name))
    }
  }
}

private fun providerProbeText(
  status: String,
  provider: String,
): String =
  when (status) {
    "no_account", "skipped" -> nativeString("No account to check")
    "no_model" -> nativeString("No model to check for \$provider", provider)
    "timeout" -> nativeString("\$provider didn’t respond", provider)
    "auth" -> nativeString("\$provider rejected this sign-in", provider)
    "rate_limit" -> nativeString("\$provider’s usage limit was reached", provider)
    "billing" -> nativeString("\$provider reported a billing problem", provider)
    else -> nativeString("\$provider couldn’t complete the check", provider)
  }

@Composable
internal fun ProviderRemovePage(
  provider: ProviderRow,
  account: GatewayProviderAccount,
  accountName: String,
  remaining: List<GatewayProviderAccount>,
  gatewayName: String,
  state: ProviderAuthState,
  onCancel: () -> Unit,
  onRemove: () -> Unit,
  onRetryRead: () -> Unit,
  onDone: () -> Unit,
) {
  val removed = state.removedProfileId != null && state.removedProfileId == account.profileId
  CatalogPage(
    title = if (removed) nativeString("Accounts") else nativeString("Remove sign-in?"),
    onNavigate = if (removed) onDone else onCancel,
    footer = {
      if (removed) {
        ClawSecondaryButton(nativeString("Done"), onDone)
      } else {
        ClawTextButton(nativeString("Cancel"), onCancel, enabled = !state.busy)
        ClawPrimaryButton(nativeString("Remove"), onRemove, enabled = !state.busy, loading = state.busy, destructive = true)
      }
    },
  ) {
    if (removed) {
      ProviderStatus(nativeString("\$account sign-in removed", accountName), R.drawable.ic_symbol_check_circle, status = ClawStatus.Success)
      CatalogIntro(provider.name, gatewayName, leading = { ProviderBrandIcon(provider.id, size = 32.dp) })
      if (state.errorText != null) {
        ProviderStatus(nativeString("Couldn’t refresh accounts"), R.drawable.ic_symbol_sync_problem, nativeString("Retry"), onRetryRead)
      } else if (!state.busy) {
        remaining.forEach { other ->
          ClawRow(
            title = providerAccountName(other, provider.accounts.indexOfFirst { it.id == other.id }),
            detail = nativeString("\$access · Still available", providerAccessLabel(other.access)),
            icon = ImageVector.vectorResource(if (other.managedOnGateway) R.drawable.ic_symbol_computer else R.drawable.ic_symbol_person),
            emphasized = true,
            detailSpacing = 2.dp,
          )
        }
      }
    } else {
      if (state.errorText != null) ProviderStatus(nativeString("Couldn’t remove this sign-in"), R.drawable.ic_symbol_error, nativeString("Retry"), onRemove)
      CatalogIntro(accountName, listOfNotNull(provider.name, account.plan).joinToString(" · "), leading = { ProviderBrandIcon(provider.id, size = 32.dp) })
      val keepsKey = remaining.any { it.access == GatewayProviderAccess.EnvironmentKey }
      CatalogProse(
        listOfNotNull(
          nativeString("Agents on \$gateway will lose access to this account.", gatewayName),
          when {
            keepsKey -> nativeString("The environment key will still be available.")
            remaining.isNotEmpty() -> nativeString("Other \$provider accounts stay connected.", provider.name)
            else -> null
          },
        ).joinToString(" "),
      )
    }
  }
}

@Composable
internal fun ProviderStatus(
  text: String,
  icon: Int?,
  actionLabel: String? = null,
  onAction: () -> Unit = {},
  status: ClawStatus = ClawStatus.Neutral,
) = ClawStatusStrip(
  text = text,
  modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
  icon = icon?.let { ImageVector.vectorResource(it) },
  status = status,
  actionLabel = actionLabel,
  onAction = onAction,
)

@Composable
internal fun ColumnScope.AccountLimitsContent(
  provider: ProviderRow,
  account: GatewayProviderAccount,
  gatewayName: String,
  refreshFailed: Boolean,
  onRetry: () -> Unit,
  onOpenUsage: () -> Unit,
) {
  val usage = provider.usage?.takeIf { it.belongsTo(account) }
  if (refreshFailed) {
    ClawStatusStrip(
      text = nativeString("Couldn’t refresh limits"),
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
      actionLabel = nativeString("Retry"),
      onAction = onRetry,
    )
  }
  CatalogIntro(
    title = providerAccountName(account, provider.accounts.indexOf(account)),
    detail = listOfNotNull(provider.name, account.plan ?: usage?.plan).joinToString(" · "),
    leading = { ProviderBrandIcon(provider.id, size = 32.dp) },
  )
  if (usage == null || usage.windows.isEmpty()) {
    CatalogProse(nativeString("No usage limits reported"))
  } else {
    CatalogPanel { AccountMeters(usage.windows) }
  }
  CatalogSectionLabel(nativeString("Account"))
  CatalogFacts(
    listOf(
      nativeString("Access") to providerAccessLabel(account.access),
      nativeString("Status") to providerAccountStatus(account),
    ),
  )
  ClawRow(
    title = nativeString("Usage on \$gateway", gatewayName),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_bar_chart),
    emphasized = true,
    onClick = onOpenUsage,
  )
}

@Composable
private fun AccountMeters(windows: List<GatewayProviderUsageWindow>) {
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    if (maxWidth < 512.dp) {
      Column(Modifier.padding(vertical = 4.dp), Arrangement.spacedBy(4.dp)) { windows.forEach { AccountMeter(it, Modifier.fillMaxWidth()) } }
    } else {
      Column(Modifier.padding(vertical = 4.dp), Arrangement.spacedBy(4.dp)) {
        windows.chunked(2).forEach { pair ->
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { pair.forEach { AccountMeter(it, Modifier.weight(1f)) } }
        }
      }
    }
  }
}

@Composable
private fun AccountMeter(
  window: GatewayProviderUsageWindow,
  modifier: Modifier,
) {
  val bar = RoundedCornerShape(8.dp)
  Column(modifier.semantics(mergeDescendants = true) {}.padding(12.dp)) {
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Text(usageWindowTitle(window), Modifier.alignByBaseline(), style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.text)
      Text(
        nativeString("\$percent% used", window.usedPercent.toInt()),
        Modifier.alignByBaseline(),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold, lineHeight = 21.sp, fontFeatureSettings = TABULAR_TEXT_FEATURES),
        color = ClawTheme.colors.text,
      )
    }
    Box(
      Modifier
        .padding(top = 10.dp, bottom = 8.dp)
        .fillMaxWidth()
        .height(8.dp)
        .clip(bar)
        .background(ClawTheme.colors.border),
    ) {
      Box(Modifier.fillMaxHeight().fillMaxWidth((window.usedPercent / 100).toFloat().coerceIn(0f, 1f)).background(ClawTheme.colors.accent, bar))
    }
    window.resetAtMs?.let {
      Text(usageResetText(it), style = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.sp), color = ClawTheme.colors.textMuted)
    }
  }
}

internal class ProviderMethodRow(
  val provider: String,
  val name: String,
  val detail: String,
  val method: GatewayProviderSignInMethod?,
) {
  fun matches(query: String): Boolean = "$name $provider $detail ${method?.label.orEmpty()}".contains(query.trim(), ignoreCase = true)
}

internal fun providerMethodRows(
  providers: List<GatewayModelProviderSummary>,
  methods: List<GatewayProviderSignInMethod>,
): List<ProviderMethodRow> {
  val connected = providers.filter { it.accounts.isNotEmpty() }
  val names = providers.associate { it.id.lowercase() to it.displayName }
  val accountRows = connected.map { ProviderMethodRow(it.id, it.displayName, nativeString("View connected accounts"), method = null) }
  val signInRows =
    methods.groupBy { it.provider.lowercase() }.flatMap { (provider, options) ->
      val repeated = options.groupingBy { it.kind }.eachCount()
      options.map { method ->
        val name = names[provider] ?: method.providerName ?: providerDisplayName(method.provider)
        val detail = method.label?.takeIf { repeated.getValue(method.kind) > 1 || method.kind == GatewayProviderSignInKind.Guided } ?: signInMethodText(method.kind)
        ProviderMethodRow(method.provider, name, detail, method)
      }
    }
  return (accountRows + signInRows).sortedBy { it.name.lowercase() }
}

private fun signInMethodText(kind: GatewayProviderSignInKind): String =
  when (kind) {
    GatewayProviderSignInKind.Browser -> nativeString("Sign in with your browser")
    GatewayProviderSignInKind.DeviceCode -> nativeString("Sign in with a device code")
    GatewayProviderSignInKind.Guided -> nativeString("Guided setup")
    GatewayProviderSignInKind.ApiKey -> nativeString("API key")
  }

internal fun GatewayProviderUsage.belongsTo(account: GatewayProviderAccount): Boolean = profileId != null && profileId == account.profileId

internal fun providerAccountName(
  account: GatewayProviderAccount,
  index: Int,
): String = account.name ?: nativeString("Account \$number", index + 1)

private fun providerAccountDetail(account: GatewayProviderAccount): String =
  when (account.access) {
    GatewayProviderAccess.EnvironmentKey -> {
      nativeString("API key from the environment")
    }

    GatewayProviderAccess.ConfiguredKey -> {
      nativeString("API key from the Gateway configuration")
    }

    GatewayProviderAccess.HostSignIn -> {
      listOfNotNull(providerAccessLabel(account.access), account.plan).joinToString(" · ")
    }

    GatewayProviderAccess.ApiKey -> {
      nativeString("\$access · \$state", providerAccessLabel(account.access), providerAccountStatus(account))
    }

    GatewayProviderAccess.BrowserSignIn, GatewayProviderAccess.Token -> {
      account.plan?.let { nativeString("\$status · \$plan plan and limits", providerAccountStatus(account), it) }
        ?: nativeString("\$status · Plan and limits", providerAccountStatus(account))
    }
  }

internal fun providerAccountStatus(account: GatewayProviderAccount): String =
  when (account.status) {
    "missing", "expired" -> nativeString("Sign-in needed")
    "expiring" -> nativeString("Sign-in expires soon")
    "ok", "static" -> if (account.access == GatewayProviderAccess.BrowserSignIn) nativeString("Signed in") else nativeString("Configured")
    else -> nativeString("Unknown")
  }

internal fun providerAccessLabel(access: GatewayProviderAccess): String =
  when (access) {
    GatewayProviderAccess.BrowserSignIn -> nativeString("Browser sign-in")
    GatewayProviderAccess.ApiKey, GatewayProviderAccess.ConfiguredKey -> nativeString("API key")
    GatewayProviderAccess.Token -> nativeString("Access token")
    GatewayProviderAccess.EnvironmentKey -> nativeString("Environment key")
    GatewayProviderAccess.HostSignIn -> nativeString("Signed in on the Gateway computer")
  }

internal fun usageWindowTitle(window: GatewayProviderUsageWindow): String {
  val hours =
    window.durationMs?.let { it / 3_600_000 } ?: Regex("(\\d+)h")
      .matchEntire(window.label)
      ?.groupValues
      ?.get(1)
      ?.toLong()
  val period =
    when {
      hours == 168L || window.label.equals("Week", ignoreCase = true) -> nativeString("Weekly")
      hours == 24L -> nativeString("Daily")
      hours != null && hours in 2..23 -> nativeString("\$count hours", hours)
      else -> window.label
    }
  return listOfNotNull(window.group, period).joinToString(" · ")
}

internal fun usageResetText(
  resetAtMs: Long,
  now: ZonedDateTime = ZonedDateTime.now(),
  locale: Locale = Locale.getDefault(),
): String {
  val reset = Instant.ofEpochMilli(resetAtMs).atZone(now.zone ?: ZoneId.systemDefault())
  val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(reset)
  val days = ChronoUnit.DAYS.between(now.toLocalDate(), reset.toLocalDate())
  return when (days) {
    0L -> nativeString("Resets at \$time", time)
    in 1L..6L -> nativeString("Resets \$day at \$time", DateTimeFormatter.ofPattern("EEEE", locale).format(reset), time)
    else -> nativeString("Resets \$day at \$time", DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).format(reset), time)
  }
}
