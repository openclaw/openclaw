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

  private fun parse(raw: String): GatewayUsageReport? = parseGatewayUsageReport(Json.parseToJsonElement(raw).jsonObject, query)
}
