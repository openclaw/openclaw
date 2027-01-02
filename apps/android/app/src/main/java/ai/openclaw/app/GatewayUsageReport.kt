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
) {
  val days: Long
    get() = end.toEpochDay() - start.toEpochDay() + 1L

  companion object {
    fun last(
      days: Long,
      today: LocalDate = LocalDate.now(),
    ): UsageQuery = UsageQuery(start = today.minusDays(days - 1L), end = today)
  }
}

data class GatewayUsageReport(
  val query: UsageQuery,
  val totals: UsageTotals?,
  val agents: List<UsageBreakdown>,
  val models: List<UsageBreakdown>,
  val activity: UsageActivity?,
  val incomplete: Boolean,
)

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
        }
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
    put("agentScope", JsonPrimitive("all"))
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
  return GatewayUsageReport(
    query =
      UsageQuery(
        start = value.nonBlankString("startDate").toLocalDateOrNull() ?: query.start,
        end = value.nonBlankString("endDate").toLocalDateOrNull() ?: query.end,
      ),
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
  )
}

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
