package ai.openclaw.app.ui

import ai.openclaw.app.GatewayUsageBilling
import ai.openclaw.app.GatewayUsageProviderSummary
import ai.openclaw.app.GatewayUsageSummary
import ai.openclaw.app.GatewayUsageWindowSummary
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.providerIconSlug
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.Locale
import kotlin.math.ceil

internal fun LazyListScope.usagePlanLimitItems(
  summary: GatewayUsageSummary?,
  refreshing: Boolean,
  failed: Boolean,
  onRetry: () -> Unit,
) {
  if (summary == null) {
    item { if (failed && !refreshing) WorkLoadFailure(nativeString("Couldn’t load plan limits"), onRetry) else ClawLoadingState(nativeString("Loading plan limits")) }
    return
  }
  if (failed) {
    item {
      ClawStatusStrip(
        text = nativeString("Couldn’t update plan limits"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
  }
  val providers = summary.providers
  if (providers.isEmpty()) {
    item {
      if (refreshing) {
        ClawLoadingState(nativeString("Loading plan limits"))
      } else {
        ClawEmptyState(nativeString("No plan limits"), action = { ClawSecondaryButton(nativeString("Refresh"), onRetry) })
      }
    }
    return
  }
  summary.updatedAtMs?.let { updatedAt -> item { WorkNote(nativeString("Updated \${time}", formatUsageMoment(updatedAt))) } }
  item {
    val repeated = providers.groupingBy { it.provider }.eachCount()
    val card: @Composable (GatewayUsageProviderSummary) -> Unit = { provider ->
      UsageProviderCard(provider, showAccount = (repeated[provider.provider] ?: 0) > 1, refreshing = refreshing, onRetry = onRetry)
    }
    val split = (providers.size + 1) / 2
    WorkPair(
      first = { providers.take(split).forEach { card(it) } },
      second = { providers.drop(split).forEach { card(it) } },
    )
  }
}

@Composable
private fun UsageProviderCard(
  provider: GatewayUsageProviderSummary,
  showAccount: Boolean,
  refreshing: Boolean,
  onRetry: () -> Unit,
) {
  WorkBox {
    Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
      if (providerIconSlug(provider.provider) != null) ProviderBrandIcon(provider.provider, 22.dp)
      Column {
        Text(provider.displayName, Modifier.semantics { heading() }, style = ClawTheme.type.section, color = ClawTheme.colors.text)
        provider.account?.takeIf { showAccount }?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
      }
    }
    if (provider.error != null) {
      ClawStatusStrip(
        text = nativeString("Limits unavailable"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = if (refreshing) null else ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
    provider.windows.forEach { UsageLimit(it) }
    provider.billing.forEach { UsageBillingRow(it) }
    if (provider.error == null && provider.windows.isEmpty() && provider.billing.isEmpty()) WorkNote(nativeString("No limits reported"))
  }
}

@Composable
private fun UsageLimit(window: GatewayUsageWindowSummary) {
  val left = usagePercentLeft(window.usedPercent)
  val color =
    when {
      left == null -> ClawTheme.colors.textMuted
      left == 0 -> ClawTheme.colors.danger
      left <= LOW_LIMIT_PERCENT -> ClawTheme.colors.warning
      else -> ClawTheme.colors.text
    }
  Column(Modifier.fillMaxWidth().padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 16.dp)) {
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(usageWindowLabel(window.label), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      Text(
        when (left) {
          null -> nativeString("Not reported")
          0 -> nativeString("Limit reached")
          else -> nativeString("\${percent}% left", left)
        },
        style = ClawTheme.type.body.copy(fontWeight = if (left != null && left in 1..LOW_LIMIT_PERCENT) FontWeight.SemiBold else FontWeight.Bold),
        color = color,
      )
    }
    window.resetAtMs?.let {
      WorkNote(nativeString("Resets \${time}", formatUsageMoment(it)), Modifier.padding(top = 2.dp))
    }
    left?.let { percent ->
      Box(
        Modifier
          .padding(top = 10.dp)
          .fillMaxWidth()
          .height(5.dp)
          .clip(RoundedCornerShape(6.dp))
          .background(ClawTheme.colors.border),
      ) {
        Box(Modifier.fillMaxWidth(percent / 100f).height(5.dp).background(if (percent <= LOW_LIMIT_PERCENT) ClawTheme.colors.warning else ClawTheme.colors.accent, RoundedCornerShape(6.dp)))
      }
    }
  }
}

private const val LOW_LIMIT_PERCENT = 10

internal fun usagePercentLeft(usedPercent: Double?): Int? = usedPercent?.let { ceil((100.0 - it).coerceIn(0.0, 100.0)).toInt() }

private val usageHoursPattern = Regex("^(\\d+)\\s*h(ours?)?$", RegexOption.IGNORE_CASE)

internal fun usageWindowLabel(label: String): String {
  usageHoursPattern.matchEntire(label.trim())?.let { match ->
    val hours = match.groupValues[1]
    return if (hours == "1") nativeString("1 hour") else nativeString("\${hours} hours", hours)
  }
  return when (label.trim().lowercase(Locale.ROOT)) {
    "day", "daily" -> nativeString("Daily")
    "week", "weekly", "7d" -> nativeString("Weekly")
    "month", "monthly", "30d" -> nativeString("Monthly")
    else -> label
  }
}

private fun formatUsageMoment(timeMs: Long): String {
  val time = formatCronClock(timeMs)
  return if (isToday(timeMs)) nativeString("at \${time}", time) else formatCronMoment(timeMs, weekday = false)
}

@Composable
private fun UsageBillingRow(billing: GatewayUsageBilling) {
  when (billing) {
    is GatewayUsageBilling.Balance -> WorkRow(nativeString("Balance"), value = usageAmount(billing.amount, billing.unit))
    is GatewayUsageBilling.Spend -> WorkRow(nativeString("Spend"), value = usageAmount(billing.amount, billing.unit))
    is GatewayUsageBilling.Budget -> WorkRow(nativeString("Budget"), value = usageAmount(billing.limit, billing.unit))
  }
}

internal fun usageAmount(
  amount: Double,
  unit: String,
): String = if (unit.equals("USD", ignoreCase = true)) formatUsageCost(amount) else "${java.text.NumberFormat.getNumberInstance().format(amount)} $unit"
