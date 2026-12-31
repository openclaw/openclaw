package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayUsageReport
import ai.openclaw.app.R
import ai.openclaw.app.UsageActivity
import ai.openclaw.app.UsageBreakdown
import ai.openclaw.app.UsageMetric
import ai.openclaw.app.UsagePricing
import ai.openclaw.app.UsageReportState
import ai.openclaw.app.UsageTotals
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.ui.design.badgeInitials
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

internal class UsageNames(
  private val agents: List<GatewayAgentSummary>,
  private val models: List<GatewayModelSummary>,
) {
  fun agent(id: String): GatewayAgentSummary? = agents.firstOrNull { it.id == id }

  fun agentName(id: String): String = agent(id)?.name?.takeIf { it.isNotBlank() } ?: id

  fun modelName(row: UsageBreakdown): String =
    when {
      row.id.isEmpty() -> nativeString("Unknown model")
      else -> models.firstOrNull { it.id == row.id && (row.provider == null || it.provider == row.provider) }?.name ?: row.id
    }
}

internal fun LazyListScope.usageReportItems(
  state: UsageReportState,
  metric: UsageMetric,
  names: UsageNames,
  onSelectMetric: (UsageMetric) -> Unit,
  onRetry: () -> Unit,
  onOpenDailyValues: () -> Unit,
  onChangePeriod: (() -> Unit)? = null,
  onOpenAgent: ((String) -> Unit)? = null,
) {
  val report = state.report
  if (state.failed && report != null) {
    item {
      ClawStatusStrip(
        text = nativeString("Couldn’t update usage"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
  }
  if (report == null) {
    item { if (state.failed) WorkLoadFailure(nativeString("Couldn’t load usage"), onRetry) else ClawLoadingState(nativeString("Loading usage")) }
    return
  }
  val totals = report.totals
  when {
    totals == null -> {
      item {
        ClawEmptyState(
          title = nativeString("Usage totals unavailable"),
          modifier = Modifier.heightIn(min = 350.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_bar_chart),
          action = { ClawSecondaryButton(nativeString("Refresh"), onRetry) },
        )
      }
    }

    totals.totalTokens == 0L && (report.activity?.userMessages ?: 0L) == 0L -> {
      item {
        ClawEmptyState(
          title = nativeString("No usage in this period"),
          action = onChangePeriod?.let { change -> { ClawSecondaryButton(nativeString("Change period"), change) } },
        )
      }
    }

    else -> {
      val shown = if (totals.pricing == UsagePricing.Unknown) UsageMetric.Tokens else metric
      if (report.incomplete) item { WorkNote(nativeString("Some totals are still being calculated.")) }
      item { UsageTotalsCard(report, totals, shown, onSelectMetric, onOpenDailyValues) }
      item {
        WorkPair(
          first = {
            if (report.query.agentId == null) {
              UsageRanking(nativeString("Agents"), report.agents, shown) { row ->
                UsageRankRow(row, report, shown, names.agentName(row.id), marksPartialCost = true, onClick = onOpenAgent?.let { open -> { open(row.id) } }) { UsageAgentIcon(names, row.id) }
              }
            }
            UsageRanking(nativeString("Models"), report.models, shown) { row ->
              UsageRankRow(row, report, shown, names.modelName(row), marksPartialCost = false) {
                Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) { ProviderBrandIcon(row.provider ?: row.id, 22.dp) }
              }
            }
          },
          second = {
            UsageTypes(totals, shown, precise = report.query.agentId != null)
            report.activity?.let { UsageActivityRows(it, report.query.days) }
          },
        )
      }
    }
  }
}

@Composable
private fun UsageTotalsCard(
  report: GatewayUsageReport,
  totals: UsageTotals,
  metric: UsageMetric,
  onSelectMetric: (UsageMetric) -> Unit,
  onOpenDailyValues: () -> Unit,
) {
  val precise = report.query.agentId != null
  ClawPanel(Modifier.padding(start = 6.dp, top = 6.dp, end = 6.dp, bottom = 12.dp), contentPadding = PaddingValues(start = 10.dp, top = 10.dp, end = 10.dp, bottom = 4.dp)) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      val selectable = totals.pricing != UsagePricing.Unknown
      UsageStat(nativeString("Tokens"), formatUsageMetric(totals.totalTokens.toDouble(), UsageMetric.Tokens, precise), selected = selectable && metric == UsageMetric.Tokens, onSelect = { onSelectMetric(UsageMetric.Tokens) }.takeIf { selectable })
      val cost = totals.knownCost
      if (cost == null) {
        UsageStat(nativeString("Cost"), null, selected = false, onSelect = null)
      } else {
        val label = if (totals.pricing == UsagePricing.Partial) nativeString("Known cost") else nativeString("Recorded cost")
        UsageStat(label, formatUsageCost(cost, precise), selected = metric == UsageMetric.Cost, onSelect = { onSelectMetric(UsageMetric.Cost) })
      }
    }
    if (totals.pricing == UsagePricing.Partial) {
      val sources = unpricedUsageSources(report)
      WorkNote(
        when (sources.size) {
          0 -> nativeString("Known cost excludes usage without a price.")
          1 -> nativeString("Known cost excludes \${source}. Its price is unavailable.", sources.single())
          else -> nativeString("Known cost excludes \${sources}. Their prices are unavailable.", sources.joinToString(", "))
        },
        Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
      )
    }
    report.change(metric)?.takeIf { totals.pricing == UsagePricing.Known }?.let { UsageChange(it, metric, report.query.days) }
    if (report.daily.isNotEmpty()) UsageDailyChart(UsageSeries(report, metric), onOpenDailyValues)
  }
}

@Composable
private fun UsageChange(
  change: Int,
  metric: UsageMetric,
  days: Long,
) {
  val percent = kotlin.math.abs(change)
  val summary =
    when {
      metric == UsageMetric.Cost && change > 0 -> nativeString("\${percent}% higher cost", percent)
      metric == UsageMetric.Cost -> nativeString("\${percent}% lower cost", percent)
      change > 0 -> nativeString("\${percent}% more tokens", percent)
      else -> nativeString("\${percent}% fewer tokens", percent)
    }
  val sentence = nativeString("\${change} than the previous \${days} days", summary, days)
  val textColor = ClawTheme.colors.text
  Row(Modifier.padding(start = 6.dp, top = 12.dp, end = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
    Icon(ImageVector.vectorResource(if (change > 0) R.drawable.ic_symbol_arrow_upward else R.drawable.ic_symbol_arrow_downward), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    Text(
      buildAnnotatedString {
        append(sentence)
        val start = sentence.indexOf(summary)
        if (start >= 0) addStyle(SpanStyle(color = textColor, fontWeight = FontWeight.Bold), start, start + summary.length)
      },
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp),
      color = ClawTheme.colors.textMuted,
    )
  }
}

@Composable
private fun RowScope.UsageStat(
  label: String,
  value: String?,
  selected: Boolean,
  onSelect: (() -> Unit)?,
) {
  val shape = RoundedCornerShape(14.dp)
  Column(
    Modifier
      .weight(1f)
      .clip(shape)
      .background(if (selected) ClawTheme.colors.canvas else ClawTheme.colors.surface)
      .then(if (onSelect == null) Modifier else Modifier.selectable(selected = selected, role = Role.RadioButton, onClick = onSelect))
      .padding(start = 8.dp, top = 8.dp, end = 8.dp, bottom = 6.5.dp),
    verticalArrangement = Arrangement.spacedBy(1.dp),
  ) {
    Text(
      label,
      style = ClawTheme.type.label.copy(fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal),
      color = if (selected) ClawTheme.colors.accent else ClawTheme.colors.textMuted,
    )
    if (value == null) {
      Text(nativeString("Unknown pricing"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
    } else {
      Text(
        value,
        style = ClawTheme.type.title.copy(fontSize = 26.sp, lineHeight = 1.25.em, letterSpacing = (-0.6).sp, fontWeight = FontWeight.Bold),
        color = if (selected) ClawTheme.colors.text else ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun UsageRanking(
  title: String,
  rows: List<UsageBreakdown>,
  metric: UsageMetric,
  row: @Composable (UsageBreakdown) -> Unit,
) {
  if (rows.isEmpty()) return
  WorkSectionLabel(title)
  Column(Modifier.padding(horizontal = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    rows.sortedByDescending { it.totals.value(metric) ?: -1.0 }.forEach { row(it) }
  }
}

@Composable
private fun UsageRankRow(
  row: UsageBreakdown,
  report: GatewayUsageReport,
  metric: UsageMetric,
  title: String,
  marksPartialCost: Boolean,
  onClick: (() -> Unit)? = null,
  leading: @Composable () -> Unit,
) {
  val value = row.totals.value(metric)
  Box {
    WorkRow(
      title = title,
      detail = usageShareText(row, report, metric, marksPartialCost),
      horizontalPadding = 10.dp,
      leading = leading,
      trailing = { Text(value?.let { formatUsageMetric(it, metric, precise = report.query.agentId != null) } ?: "—", style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text) },
      onClick = onClick,
    )
    usageShare(row, report, metric)?.let { share ->
      Box(
        Modifier
          .align(Alignment.BottomStart)
          .padding(start = 54.dp, end = 10.dp, bottom = 1.dp)
          .fillMaxWidth()
          .height(4.dp)
          .clip(RoundedCornerShape(4.dp))
          .background(ClawTheme.colors.surfacePressed),
      ) {
        Box(Modifier.fillMaxWidth(share).height(4.dp).background(ClawTheme.colors.accent))
      }
    }
  }
}

@Composable
internal fun UsageAgentIcon(
  names: UsageNames,
  agentId: String,
) {
  ClawAgentAvatar(names.agent(agentId)?.let(::agentAvatarSource), 32.dp) {
    Box(Modifier.size(32.dp).background(ClawTheme.colors.accentSoft, CircleShape), contentAlignment = Alignment.Center) {
      Text(names.agent(agentId)?.emoji ?: badgeInitials(names.agentName(agentId), "?"), style = ClawTheme.type.label, color = ClawTheme.colors.selectedAccent)
    }
  }
}

@Composable
private fun UsageTypes(
  totals: UsageTotals,
  metric: UsageMetric,
  precise: Boolean,
) {
  WorkSectionLabel(
    when {
      metric == UsageMetric.Tokens -> nativeString("Token types")
      totals.pricing == UsagePricing.Partial -> nativeString("Known cost by type")
      else -> nativeString("Cost by type")
    },
  )
  val cost = metric == UsageMetric.Cost
  listOf(
    Triple(nativeString("Input"), totals.input, totals.inputCost),
    Triple(nativeString("Cache read"), totals.cacheRead, totals.cacheReadCost),
    Triple(nativeString("Output"), totals.output, totals.outputCost),
    Triple(nativeString("Cache write"), totals.cacheWrite, totals.cacheWriteCost),
  ).forEach { (label, tokens, price) ->
    WorkRow(label, value = formatUsageMetric(if (cost) price else tokens.toDouble(), metric, precise))
  }
  if (!cost) totals.cachedInputShare?.let { WorkNote(nativeString("\${percent}% of input was read from cache.", Math.round(it * 100))) }
}

@Composable
private fun UsageActivityRows(
  activity: UsageActivity,
  days: Long,
) {
  WorkSectionLabel(nativeString("Activity"))
  activity.sessions?.let { sessions ->
    WorkRow(nativeString("Sessions"), detail = nativeString("\${count} per day", usageRatio(sessions, days)), value = exactUsageNumber(sessions))
  }
  WorkRow(
    nativeString("User messages"),
    detail = activity.sessions?.takeIf { it > 0L }?.let { nativeString("\${count} per session", usageRatio(activity.userMessages, it)) },
    value = exactUsageNumber(activity.userMessages),
  )
  WorkRow(
    nativeString("Assistant messages"),
    detail = activity.userMessages.takeIf { it > 0L }?.let { nativeString("\${count} per user message", usageRatio(activity.assistantMessages, it)) },
    value = exactUsageNumber(activity.assistantMessages),
  )
  WorkRow(
    nativeString("Tool calls"),
    detail = if (activity.uniqueTools == 1L) nativeString("1 tool used") else nativeString("\${count} tools used", exactUsageNumber(activity.uniqueTools)),
    value = exactUsageNumber(activity.toolCalls),
  )
}

private fun usageRatio(
  value: Long,
  per: Long,
): String =
  java.text.NumberFormat
    .getNumberInstance()
    .apply { maximumFractionDigits = 1 }
    .format(value.toDouble() / per)
