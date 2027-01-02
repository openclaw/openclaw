package ai.openclaw.app.ui

import ai.openclaw.app.GatewayUsageReport
import ai.openclaw.app.UsageBreakdown
import ai.openclaw.app.UsageMetric
import ai.openclaw.app.UsagePricing
import ai.openclaw.app.UsageQuery
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import android.text.format.DateFormat
import java.text.NumberFormat
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

internal fun formatUsageTokens(tokens: Long): String =
  when {
    tokens >= 1_000_000L -> scaled(tokens / 1_000_000.0, 2) + "M"
    tokens >= 1_000L -> scaled(tokens / 1_000.0, 1) + "K"
    else -> exactUsageNumber(tokens)
  }

internal fun exactUsageNumber(value: Long): String = NumberFormat.getIntegerInstance().format(value)

internal fun formatUsageCost(
  cost: Double,
  precise: Boolean = false,
): String {
  val fractionDigits = if (cost > 0.0 && cost < (if (precise) 1.0 else 0.01)) 4 else 2
  return "$" + scaled(cost, fractionDigits, minimumDigits = fractionDigits)
}

internal fun formatUsageMetric(
  value: Double,
  metric: UsageMetric,
  precise: Boolean = false,
): String =
  when {
    metric == UsageMetric.Cost -> formatUsageCost(value, precise)
    precise -> exactUsageNumber(value.toLong())
    else -> formatUsageTokens(value.toLong())
  }

private fun scaled(
  value: Double,
  digits: Int,
  minimumDigits: Int = 0,
): String =
  NumberFormat
    .getNumberInstance()
    .apply {
      maximumFractionDigits = digits
      minimumFractionDigits = minimumDigits
    }.format(value)

internal fun formatUsageDay(date: LocalDate): String {
  val locale = Locale.getDefault()
  return date.format(DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "MMMd"), locale))
}

internal fun formatUsageRange(query: UsageQuery): String = if (query.start == query.end) formatUsageDay(query.start) else "${formatUsageDay(query.start)} – ${formatUsageDay(query.end)}"

internal fun usageShareText(
  row: UsageBreakdown,
  report: GatewayUsageReport,
  metric: UsageMetric,
  marksPartialCost: Boolean,
): String {
  val totals = report.totals ?: return ""
  val precise = report.query.agentId != null
  val cost = row.totals.knownCost
  val share = usageShare(row, report, metric)
  val percent = share?.let { Math.round(it * 100f) }
  if (metric == UsageMetric.Cost) {
    val tokens = formatUsageMetric(row.totals.totalTokens.toDouble(), UsageMetric.Tokens, precise)
    return when {
      percent == null -> nativeString("Unknown pricing · \${tokens} tokens", tokens)
      totals.pricing == UsagePricing.Partial -> nativeString("\${percent}% of known cost · \${tokens} tokens", percent, tokens)
      else -> nativeString("\${percent}% of cost · \${tokens} tokens", percent, tokens)
    }
  }
  val ofTokens = nativeString("\${percent}% of tokens", percent ?: 0)
  return when {
    totals.pricing == UsagePricing.Unknown -> ofTokens
    cost == null -> nativeString("\${share} · Unknown pricing", ofTokens)
    marksPartialCost && row.totals.pricing == UsagePricing.Partial -> nativeString("\${share} · \${cost} partial", ofTokens, formatUsageCost(cost, precise))
    else -> listOf(ofTokens, formatUsageCost(cost, precise)).joinToString(" · ")
  }
}

internal fun usageShare(
  row: UsageBreakdown,
  report: GatewayUsageReport,
  metric: UsageMetric,
): Float? {
  val total = report.totals?.value(metric)?.takeIf { it > 0.0 } ?: return if (row.totals.value(metric) == null) null else 0f
  return row.totals.value(metric)?.let { (it / total).toFloat().coerceIn(0f, 1f) }
}

internal fun unpricedUsageSources(report: GatewayUsageReport): List<String> =
  report.models
    .groupBy { it.provider }
    .flatMap { (provider, models) ->
      val unpriced = models.filter { it.totals.pricing != UsagePricing.Known }
      if (provider != null && unpriced.size == models.size) listOf(providerDisplayName(provider)) else unpriced.map { it.id }
    }.distinct()
