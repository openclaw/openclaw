package ai.openclaw.app.ui

import ai.openclaw.app.GatewayUsageReport
import ai.openclaw.app.UsageDay
import ai.openclaw.app.UsageMetric
import ai.openclaw.app.UsagePricing
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.LocalDate
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow

private const val MAX_COLUMN_DAYS = 60
private const val PATTERNED_PROVIDERS = 2
private const val OTHER_PROVIDERS = ""

internal class UsageSeries(
  val report: GatewayUsageReport,
  val metric: UsageMetric,
) {
  val days: List<UsageDay> = report.daily

  val providers: List<String> =
    days
      .flatMap { it.providers }
      .groupBy { it.provider }
      .mapValues { (_, rows) -> rows.sumOf { it.tokens } }
      .entries
      .sortedByDescending { it.value }
      .map { it.key }
      .let { all -> if (all.size > PATTERNED_PROVIDERS + 1) all.take(PATTERNED_PROVIDERS) + OTHER_PROVIDERS else all }

  private val unpricedProviders =
    report.models
      .groupBy { it.provider }
      .filterValues { rows -> rows.all { it.totals.pricing == UsagePricing.Unknown } }
      .keys

  val chartProviders: List<String> = if (metric == UsageMetric.Cost) providers.filterNot { it in unpricedProviders } else providers

  fun total(day: UsageDay): Double = day.totals.value(metric) ?: 0.0

  fun value(
    day: UsageDay,
    provider: String,
  ): Double? {
    if (metric == UsageMetric.Cost && provider in unpricedProviders) return null
    val rows = day.providers.filter { if (provider == OTHER_PROVIDERS) it.provider !in providers else it.provider == provider }
    val total = rows.sumOf { if (metric == UsageMetric.Cost) it.cost else it.tokens.toDouble() }
    val unpriced = metric == UsageMetric.Cost && total == 0.0 && day.totals.missingCostEntries > 0L && rows.any { it.tokens > 0L }
    return total.takeUnless { unpriced }
  }

  fun name(provider: String): String = if (provider == OTHER_PROVIDERS) nativeString("Other") else providerDisplayName(provider)
}

internal fun usageScaleTop(
  highest: Double,
  metric: UsageMetric,
): Double {
  if (highest <= 0.0) return if (metric == UsageMetric.Cost) 0.01 else 10.0
  val magnitude = 10.0.pow(floor(log10(highest)))
  val step =
    if (metric == UsageMetric.Cost) {
      maxOf(magnitude / 2, if (highest < 0.02) 0.005 else 0.01)
    } else {
      maxOf(magnitude / 2, 1.0)
    }
  return ceil(highest / (step * 2)) * step * 2
}

@Composable
internal fun UsageDailyChart(
  series: UsageSeries,
  onOpenValues: () -> Unit,
) {
  val days = series.days
  val highest = days.maxOf(series::total)
  val peak = days.first { series.total(it) == highest }
  val top = usageScaleTop(highest, series.metric)
  val cost = series.metric == UsageMetric.Cost
  val description =
    if (cost) {
      nativeString("Daily cost, \${start} to \${end}. Highest on \${peak}: \${value}.", formatUsageDay(days.first().date), formatUsageDay(days.last().date), formatUsageDay(peak.date), formatUsageCost(highest))
    } else {
      nativeString("Daily tokens, \${start} to \${end}. Highest on \${peak}: \${value} tokens.", formatUsageDay(days.first().date), formatUsageDay(days.last().date), formatUsageDay(peak.date), exactUsageNumber(highest.toLong()))
    }
  val axisStyle = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Medium, lineHeight = 18.sp)
  BoxWithConstraints(Modifier.padding(start = 6.dp, top = 24.dp, end = 6.dp, bottom = 4.dp).clearAndSetSemantics { contentDescription = description }) {
    val plotHeight = ((maxWidth + 44.dp) * 0.39f).coerceIn(124.dp, 194.dp)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        UsagePlot(series, top, Modifier.fillMaxWidth().height(plotHeight))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
          usageAxisDates(days).forEach { Text(it, style = axisStyle, color = ClawTheme.colors.textMuted) }
        }
      }
      Column(Modifier.height(plotHeight + 18.dp).offset(y = (-9).dp), verticalArrangement = Arrangement.SpaceBetween, horizontalAlignment = Alignment.End) {
        listOf(formatUsageMetric(top, series.metric), formatUsageMetric(top / 2, series.metric), "0").forEach { Text(it, style = axisStyle, color = ClawTheme.colors.textMuted) }
      }
    }
  }
  FlowRow(
    Modifier.fillMaxWidth().padding(start = 6.dp),
    horizontalArrangement = Arrangement.SpaceBetween,
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
      if (days.size <= MAX_COLUMN_DAYS) {
        series.chartProviders.forEachIndexed { index, provider ->
          Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            UsageSwatch(index)
            Text(series.name(provider), style = axisStyle, color = ClawTheme.colors.textMuted)
          }
        }
      }
    }
    ClawTextButton(nativeString("Daily values"), onOpenValues)
  }
}

@Composable
private fun usageAxisDates(days: List<UsageDay>): List<String> {
  val last = days.last().date
  val end = if (last == LocalDate.now()) nativeString("Today") else formatUsageDay(last)
  return when (days.size) {
    1 -> listOf(end)
    2 -> listOf(formatUsageDay(days.first().date), end)
    else -> listOf(formatUsageDay(days.first().date), formatUsageDay(days[days.size / 2].date), end)
  }
}

@Composable
private fun UsageSwatch(index: Int) {
  val fills = usageFills()
  Canvas(Modifier.size(12.dp).clip(RoundedCornerShape(3.dp))) { drawUsageFill(Rect(Offset.Zero, size), index, fills) }
}

private class UsageFills(
  val solid: Color,
  val soft: Color,
  val hatch: Color,
  val surface: Color,
)

@Composable
private fun usageFills(): UsageFills =
  UsageFills(
    solid = ClawTheme.colors.accent,
    soft =
      ClawTheme.colors.accent
        .copy(alpha = 0.3f)
        .compositeOver(ClawTheme.colors.surface),
    hatch = ClawTheme.colors.textMuted,
    surface = ClawTheme.colors.surface,
  )

@Composable
private fun UsagePlot(
  series: UsageSeries,
  top: Double,
  modifier: Modifier,
) {
  val fills = usageFills()
  val line = ClawTheme.colors.border
  Canvas(modifier) {
    val dash = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()))
    listOf(0f, size.height / 2, size.height).forEach { y -> drawLine(line, Offset(0f, y), Offset(size.width, y), 1.dp.toPx(), pathEffect = dash) }
    if (series.days.size > MAX_COLUMN_DAYS) drawUsageLine(series, top, fills.solid) else drawUsageColumns(series, top, fills)
  }
}

private fun DrawScope.drawUsageLine(
  series: UsageSeries,
  top: Double,
  color: Color,
) {
  val path = Path()
  series.days.forEachIndexed { index, day ->
    val x = size.width * index / (series.days.size - 1)
    val y = size.height - (series.total(day) / top * size.height).toFloat()
    if (index == 0) path.moveTo(x, y) else path.lineTo(x, y)
  }
  drawPath(path, color, style = Stroke(2.dp.toPx(), join = StrokeJoin.Round))
}

private fun DrawScope.drawUsageColumns(
  series: UsageSeries,
  top: Double,
  fills: UsageFills,
) {
  val count = series.days.size
  val gap = (size.width * 0.0081f).coerceIn(1.dp.toPx(), 6.dp.toPx())
  val slot = (size.width - gap * (count - 1)) / count
  val width = minOf(slot, 26.dp.toPx())
  val radius = CornerRadius(3.dp.toPx())
  series.days.forEachIndexed { index, day ->
    val total = series.total(day)
    val height = (total / top * size.height).toFloat()
    if (height <= 0f) return@forEachIndexed
    val left = index * (slot + gap) + (slot - width) / 2
    val column = Rect(left, size.height - height, left + width, size.height)
    val outline = Path().apply { addRoundRect(RoundRect(column, topLeft = radius, topRight = radius, bottomRight = CornerRadius.Zero, bottomLeft = CornerRadius.Zero)) }
    clipPath(outline) {
      if (day.providers.isEmpty()) {
        drawUsageFill(column, 0, fills)
      } else {
        var bottom = size.height
        series.chartProviders.forEachIndexed { providerIndex, provider ->
          val part = ((series.value(day, provider) ?: 0.0) / top * size.height).toFloat()
          drawUsageFill(Rect(left, bottom - part, left + width, bottom), providerIndex, fills)
          bottom -= part
        }
      }
    }
  }
}

private fun DrawScope.drawUsageFill(
  area: Rect,
  index: Int,
  fills: UsageFills,
) {
  if (area.height <= 0f) return
  if (index != 1) {
    drawRect(if (index == 0) fills.solid else fills.hatch.copy(alpha = 0.55f), area.topLeft, area.size)
    return
  }
  drawRect(fills.soft, area.topLeft, area.size)
  clipPath(Path().apply { addRect(area) }) {
    val step = 4.dp.toPx() * 1.4142f
    var start = area.left - area.height
    while (start < area.right) {
      drawLine(fills.hatch, Offset(start, area.top), Offset(start + area.height, area.bottom), 1.dp.toPx())
      start += step
    }
  }
  drawRect(fills.surface, Offset(area.left, area.bottom - 1.dp.toPx()), Size(area.width, 1.dp.toPx()))
}

@Composable
internal fun UsageDailyValuesScreen(
  series: UsageSeries,
  scopeName: String?,
  onBack: () -> Unit,
) {
  val cost = series.metric == UsageMetric.Cost
  WorkPage(
    title =
      when {
        !cost -> nativeString("Daily tokens")
        series.report.totals?.pricing == UsagePricing.Partial -> nativeString("Daily known cost")
        else -> nativeString("Daily cost")
      },
    onNavigate = onBack,
  ) {
    item {
      WorkNote(listOfNotNull(scopeName, formatUsageRange(series.report.query)).joinToString(" · "))
      if (series.report.incomplete) WorkNote(nativeString("Some totals are still being calculated."), Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp))
      if (series.providers.isEmpty()) WorkNote(nativeString("Provider breakdown unavailable."), Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp))
    }
    itemsIndexed(series.days.asReversed(), key = { _, day -> day.date.toString() }) { index, day ->
      WorkRow(
        title = formatUsageDay(day.date),
        modifier = if (index % 2 == 0) Modifier.background(ClawTheme.colors.surface, RoundedCornerShape(ClawTheme.radii.card)) else Modifier,
        detail =
          series.providers
            .takeIf { day.providers.isNotEmpty() }
            ?.joinToString(" · ") { provider ->
              val value = series.value(day, provider)
              "${series.name(provider)} ${value?.let { formatUsageMetric(it, series.metric, precise = true) } ?: nativeString("Unknown")}"
            },
        trailing = {
          Box {
            Text(
              day.totals.value(series.metric)?.let { formatUsageMetric(it, series.metric, precise = true) } ?: nativeString("Unknown"),
              style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold),
              color = ClawTheme.colors.text,
            )
          }
        },
      )
    }
  }
}
