package ai.openclaw.app

import ai.openclaw.app.ui.formatUsageTokens
import ai.openclaw.app.ui.unpricedUsageSources
import ai.openclaw.app.ui.usageShareText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.LocalDate

class GatewayUsageReportTest {
  private val query = UsageQuery(LocalDate.of(2026, 12, 1), LocalDate.of(2026, 12, 30))

  @Test
  fun reportKeepsMissingPricesAndMissingTotalsOutOfTheNumbers() {
    val priced = """{"input":60,"output":20,"cacheRead":40,"cacheWrite":0,"totalTokens":120,"totalCost":0.3,"missingCostEntries":0}"""
    val unpriced = """{"input":80,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":80,"totalCost":0,"missingCostEntries":3}"""
    val totals = """{"input":140,"output":20,"cacheRead":40,"cacheWrite":0,"totalTokens":200,"totalCost":0.3,"missingCostEntries":3}"""
    val report =
      requireNotNull(
        parse(
          """{"totals":$totals,"sessions":[{"usage":$priced}],"aggregates":{"byModel":[
            {"provider":"openai","model":"gpt","count":1,"totals":$priced},{"provider":"anthropic","model":"claude","count":3,"totals":$unpriced}]}}""",
        ),
      )

    assertEquals(200L, report.totals?.totalTokens)
    assertEquals(UsagePricing.Partial, report.totals?.pricing)
    assertNull(report.models[1].totals.value(UsageMetric.Cost))
    assertEquals(1, unpricedUsageSources(report).size)
    assertEquals("100% of known cost · 120 tokens", usageShareText(report.models[0], report, UsageMetric.Cost, marksPartialCost = false))
    assertEquals("40% of tokens · Unknown pricing", usageShareText(report.models[1], report, UsageMetric.Tokens, marksPartialCost = false))
    assertNull(requireNotNull(parse("""{"aggregates":{}}""")).totals)
    assertEquals("165K", formatUsageTokens(165_000))
  }

  @Test
  fun dailySeriesFillsQuietDaysAndDropsAnUnreliableProviderSplit() {
    fun day(
      date: String,
      tokens: Int,
    ) = """{"date":"$date","totalTokens":$tokens,"totalCost":0.1,"missingCostEntries":0}"""
    val report =
      requireNotNull(
        parseGatewayUsageReport(
          Json
            .parseToJsonElement(
              """{"totals":${day("", 30)},"aggregates":{"costDaily":[${day("2026-12-28", 10)},${day("2026-12-30", 20)}],"modelDaily":[
                {"date":"2026-12-28","provider":"openai","tokens":6,"cost":0.1,"count":1},{"date":"2026-12-28","provider":"openai","tokens":4,"cost":0,"count":1},
                {"date":"2026-12-30","provider":"openai","tokens":5,"cost":0.1,"count":1}]}}""",
            ).jsonObject,
          UsageQuery(LocalDate.of(2026, 12, 28), LocalDate.of(2026, 12, 30)),
        ),
      )

    assertEquals(listOf(10L, 0L, 20L), report.daily.map { it.totals.totalTokens })
    assertEquals(listOf(UsageProviderDay("openai", 10L, 0.1)), report.daily.first().providers)
    assertEquals(emptyList<UsageProviderDay>(), report.daily.last().providers)
    val before = requireNotNull(report.totals).copy(totalTokens = 40L)
    assertEquals(-25, report.copy(previousTotals = before).change(UsageMetric.Tokens))
    assertNull(report.copy(previousTotals = before.copy(missingCostEntries = 1L)).change(UsageMetric.Cost))
    val large = report.copy(totals = before.copy(totalTokens = 250_000_000L), previousTotals = before.copy(totalTokens = 10L))
    assertEquals(Int.MAX_VALUE, large.change(UsageMetric.Tokens))
    assertEquals(UsageQuery(LocalDate.of(2026, 12, 25), LocalDate.of(2026, 12, 27)), report.query.previous())
  }

  private fun parse(raw: String): GatewayUsageReport? = parseGatewayUsageReport(Json.parseToJsonElement(raw).jsonObject, query)
}
