package ai.openclaw.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.time.LocalDate
import java.time.ZoneId

enum class UsageMetric {
  Tokens,
  Cost,
}

enum class UsagePricing {
  Known,
  Partial,
  Unknown,
}

data class UsageTotals(
  val input: Long,
  val output: Long,
  val cacheRead: Long,
  val cacheWrite: Long,
  val totalTokens: Long,
  val totalCost: Double,
  val inputCost: Double,
  val outputCost: Double,
  val cacheReadCost: Double,
  val cacheWriteCost: Double,
  val missingCostEntries: Long,
) {
  val pricing: UsagePricing
    get() =
      when {
        missingCostEntries == 0L -> UsagePricing.Known
        totalCost > 0.0 -> UsagePricing.Partial
        else -> UsagePricing.Unknown
      }

  val knownCost: Double?
    get() = totalCost.takeIf { pricing != UsagePricing.Unknown }

  fun value(metric: UsageMetric): Double? =
    when (metric) {
      UsageMetric.Tokens -> totalTokens.toDouble()
      UsageMetric.Cost -> knownCost
    }

  val cachedInputShare: Double?
    get() = (input + cacheRead + cacheWrite).takeIf { it > 0L && cacheRead > 0L }?.let { cacheRead.toDouble() / it }
}

data class UsageBreakdown(
  val id: String,
  val provider: String?,
  val totals: UsageTotals,
)

data class UsageActivity(
  val sessions: Long?,
  val userMessages: Long,
  val assistantMessages: Long,
  val toolCalls: Long,
  val uniqueTools: Long,
)

data class UsageQuery(
  val start: LocalDate,
  val end: LocalDate,
  val agentId: String? = null,
) {
  val days: Long
    get() = end.toEpochDay() - start.toEpochDay() + 1L

  fun previous(): UsageQuery = copy(start = start.minusDays(days), end = start.minusDays(1L))
}

internal val USAGE_PERIOD_DAYS = listOf(7L, 30L, 90L, 365L)
private const val DEFAULT_USAGE_DAYS = 30L

sealed interface UsagePeriod {
  fun query(today: LocalDate = LocalDate.now()): UsageQuery

  data class Last(
    val days: Long,
  ) : UsagePeriod {
    override fun query(today: LocalDate): UsageQuery = UsageQuery(start = today.minusDays(days - 1L), end = today)
  }

  data class Custom(
    val start: LocalDate,
    val end: LocalDate,
  ) : UsagePeriod {
    override fun query(today: LocalDate): UsageQuery = UsageQuery(start, end)
  }
}

data class UsageSelection(
  val period: UsagePeriod = UsagePeriod.Last(DEFAULT_USAGE_DAYS),
  val metric: UsageMetric = UsageMetric.Tokens,
)

data class UsageProviderDay(
  val provider: String,
  val tokens: Long,
  val cost: Double,
)

data class UsageDay(
  val date: LocalDate,
  val totals: UsageTotals,
  val providers: List<UsageProviderDay>,
)

data class GatewayUsageReport(
  val query: UsageQuery,
  val totals: UsageTotals?,
  val agents: List<UsageBreakdown>,
  val models: List<UsageBreakdown>,
  val activity: UsageActivity?,
  val incomplete: Boolean,
  val daily: List<UsageDay> = emptyList(),
  val previousTotals: UsageTotals? = null,
) {
  fun change(metric: UsageMetric): Int? {
    val current = totals ?: return null
    val before = previousTotals ?: return null
    if (metric == UsageMetric.Cost && (current.pricing != UsagePricing.Known || before.pricing != UsagePricing.Known)) return null
    val base = before.value(metric)?.takeIf { it > 0.0 } ?: return null
    val value = current.value(metric) ?: return null
    val percent = Math.round((value - base) / base * 100.0).coerceAtMost(Int.MAX_VALUE.toLong())
    return percent.toInt().takeIf { it != 0 }
  }
}

data class UsageReportState(
  val report: GatewayUsageReport? = null,
  val refreshing: Boolean = false,
  val failed: Boolean = false,
)

internal class UsageReportLoader(
  private val scope: CoroutineScope,
  private val request: suspend (paramsJson: String) -> JsonObject?,
) {
  private val lock = Any()
  private val mutableState = MutableStateFlow(UsageReportState())
  val state: StateFlow<UsageReportState> = mutableState.asStateFlow()
  private var generation = 0L
  private var job: Job? = null

  fun load(query: UsageQuery) {
    synchronized(lock) {
      job?.cancel()
      val ticket = ++generation
      mutableState.value = mutableState.value.copy(refreshing = true, failed = false)
      job =
        scope.launch {
          val report =
            try {
              parseGatewayUsageReport(request(usageReportParams(query)), query)
            } catch (err: CancellationException) {
              throw err
            } catch (_: Throwable) {
              null
            }
          synchronized(lock) {
            if (ticket != generation) return@launch
            mutableState.value =
              if (report == null) {
                mutableState.value.copy(refreshing = false, failed = true)
              } else {
                UsageReportState(report = report)
              }
          }
          if (report != null && query.agentId == null && !report.incomplete) loadComparison(ticket, report)
        }
    }
  }

  private suspend fun loadComparison(
    ticket: Long,
    report: GatewayUsageReport,
  ) {
    val query = report.query.previous()
    val previous =
      try {
        parseGatewayUsageReport(request(usageReportParams(query)), query)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        null
      } ?: return
    if (previous.incomplete || previous.query != query) return
    synchronized(lock) {
      if (ticket != generation) return
      mutableState.value = mutableState.value.copy(report = report.copy(previousTotals = previous.totals))
    }
  }

  fun reset() {
    synchronized(lock) {
      generation += 1
      job?.cancel()
      job = null
      mutableState.value = UsageReportState()
    }
  }
}

internal fun usageReportParams(
  query: UsageQuery,
  zone: ZoneId = ZoneId.systemDefault(),
): String =
  buildJsonObject {
    if (query.agentId == null) put("agentScope", JsonPrimitive("all")) else put("agentId", JsonPrimitive(query.agentId))
    put("startDate", JsonPrimitive(query.start.toString()))
    put("endDate", JsonPrimitive(query.end.toString()))
    put("mode", JsonPrimitive("specific"))
    put("timeZone", JsonPrimitive(zone.id))
    put("projection", JsonPrimitive("overview"))
    put("limit", JsonPrimitive(1))
  }.toString()

internal fun parseGatewayUsageReport(
  root: JsonObject?,
  query: UsageQuery,
): GatewayUsageReport? {
  val value = root ?: return null
  val aggregates = value["aggregates"].asObjectOrNull()
  val messages = aggregates?.get("messages").asObjectOrNull()
  val tools = aggregates?.get("tools").asObjectOrNull()
  val reported =
    query.copy(
      start = value.nonBlankString("startDate").toLocalDateOrNull() ?: query.start,
      end = value.nonBlankString("endDate").toLocalDateOrNull() ?: query.end,
    )
  return GatewayUsageReport(
    query = reported,
    totals = parseUsageTotals(value["totals"].asObjectOrNull()),
    agents =
      (aggregates?.get("byAgent") as? JsonArray).mapObjects { row ->
        val id = row.nonBlankString("agentId") ?: return@mapObjects null
        parseUsageTotals(row["totals"].asObjectOrNull())?.let { UsageBreakdown(id = id, provider = null, totals = it) }
      },
    models =
      (aggregates?.get("byModel") as? JsonArray).mapObjects { row ->
        val totals = parseUsageTotals(row["totals"].asObjectOrNull()) ?: return@mapObjects null
        UsageBreakdown(id = row.nonBlankString("model").orEmpty(), provider = row.nonBlankString("provider"), totals = totals)
      },
    activity =
      messages?.let {
        UsageActivity(
          sessions = aggregates.long("sessionCount") ?: value["overview"].asObjectOrNull().long("unfilteredSessionCount"),
          userMessages = it.long("user") ?: 0L,
          assistantMessages = it.long("assistant") ?: 0L,
          toolCalls = tools.long("totalCalls") ?: 0L,
          uniqueTools = tools.long("uniqueTools") ?: 0L,
        )
      },
    incomplete = value["partial"].asObjectOrNull() != null,
    daily = parseUsageDays(aggregates, reported),
  )
}

private fun parseUsageDays(
  aggregates: JsonObject?,
  query: UsageQuery,
): List<UsageDay> {
  val rows = aggregates?.get("costDaily") as? JsonArray ?: return emptyList()
  if (query.days !in 1L..USAGE_PERIOD_DAYS.last() + 1L) return emptyList()
  val totals = rows.mapObjects { row -> row.nonBlankString("date")?.let { date -> parseUsageTotals(row)?.let { date to it } } }.toMap()
  val providers =
    (aggregates["modelDaily"] as? JsonArray)
      .mapObjects { row ->
        val date = row.nonBlankString("date") ?: return@mapObjects null
        val provider = row.nonBlankString("provider") ?: return@mapObjects null
        date to UsageProviderDay(provider = provider, tokens = row.long("tokens") ?: 0L, cost = row.double("cost") ?: 0.0)
      }.groupBy({ it.first }, { it.second })
  return (0L until query.days).map { offset ->
    val date = query.start.plusDays(offset)
    val day = totals[date.toString()] ?: emptyUsageTotals
    val split =
      providers[date.toString()]
        .orEmpty()
        .groupBy { it.provider }
        .map { (provider, parts) -> UsageProviderDay(provider, parts.sumOf { it.tokens }, parts.sumOf { it.cost }) }
        .takeIf { parts -> parts.sumOf { it.tokens } == day.totalTokens }
        .orEmpty()
    UsageDay(date = date, totals = day, providers = split)
  }
}

private val emptyUsageTotals = UsageTotals(0L, 0L, 0L, 0L, 0L, 0.0, 0.0, 0.0, 0.0, 0.0, 0L)

private fun String?.toLocalDateOrNull(): LocalDate? = this?.let { runCatching { LocalDate.parse(it) }.getOrNull() }

internal fun parseUsageTotals(value: JsonObject?): UsageTotals? {
  val totalTokens = value.long("totalTokens") ?: return null
  return UsageTotals(
    input = value.long("input") ?: 0L,
    output = value.long("output") ?: 0L,
    cacheRead = value.long("cacheRead") ?: 0L,
    cacheWrite = value.long("cacheWrite") ?: 0L,
    totalTokens = totalTokens,
    totalCost = value.double("totalCost") ?: 0.0,
    inputCost = value.double("inputCost") ?: 0.0,
    outputCost = value.double("outputCost") ?: 0.0,
    cacheReadCost = value.double("cacheReadCost") ?: 0.0,
    cacheWriteCost = value.double("cacheWriteCost") ?: 0.0,
    missingCostEntries = value.long("missingCostEntries") ?: 0L,
  )
}

sealed interface GatewayUsageBilling {
  val unit: String

  data class Balance(
    val amount: Double,
    override val unit: String,
  ) : GatewayUsageBilling

  data class Spend(
    val amount: Double,
    override val unit: String,
  ) : GatewayUsageBilling

  data class Budget(
    val used: Double,
    val limit: Double,
    override val unit: String,
  ) : GatewayUsageBilling
}

internal fun parseUsageBilling(rows: JsonArray?): List<GatewayUsageBilling> =
  rows.mapObjects { row ->
    val unit = row.nonBlankString("unit") ?: return@mapObjects null
    when (row.nonBlankString("type")) {
      "balance" -> row.double("amount")?.let { GatewayUsageBilling.Balance(it, unit) }
      "spend" -> row.double("amount")?.let { GatewayUsageBilling.Spend(it, unit) }
      "budget" -> row.double("limit")?.let { GatewayUsageBilling.Budget(used = row.double("used") ?: 0.0, limit = it, unit = unit) }
      else -> null
    }
  }
