package ai.openclaw.app.ui

import ai.openclaw.app.GatewayModelProviderSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.GatewayProviderAccess
import ai.openclaw.app.GatewayProviderAccount
import ai.openclaw.app.parseGatewayModelProviders
import ai.openclaw.app.parseGatewayModels
import ai.openclaw.app.parseProviderSignInMethods
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale

class ProviderModelStatusTest {
  @Test
  fun staticProviderStatusIsReady() {
    assertTrue(modelProviderReady("static"))
  }

  @Test
  fun expiringProviderStatusIsNotFullyReady() {
    assertFalse(modelProviderReady("expiring"))
  }

  @Test
  fun missingProviderStatusIsNotReady() {
    assertFalse(modelProviderReady("missing"))
  }

  @Test
  fun providerRowsIncludeConfiguredModelProvidersWithoutAuthRows() {
    val rows =
      providerRows(
        providers =
          listOf(
            GatewayModelProviderSummary(
              id = "openai",
              displayName = "OpenAI",
              status = "ok",
              profileCount = 1,
            ),
          ),
        models =
          listOf(
            model(provider = "openai", id = "gpt-5.5"),
            model(provider = "byteplus", id = "seed-1-8-251228"),
          ),
      )

    assertEquals(listOf("openai", "byteplus"), rows.map { it.id })
    assertEquals(listOf("gpt-5.5"), rows.first { it.id == "openai" }.models.map { it.id })
    assertEquals(listOf("seed-1-8-251228"), rows.first { it.id == "byteplus" }.models.map { it.id })
    assertEquals(ProviderAvailability.Unknown, rows.first { it.id == "byteplus" }.availability)
    assertFalse(rows.first { it.id == "byteplus" }.ready)
  }

  @Test
  fun providerRowsPreserveReadyAuthProvidersWithoutConfiguredModels() {
    val rows =
      providerRows(
        providers =
          listOf(
            GatewayModelProviderSummary(
              id = "openai",
              displayName = "OpenAI",
              status = "ok",
              profileCount = 1,
            ),
          ),
        models = emptyList(),
      )

    assertEquals(ProviderAvailability.Available, rows.single().availability)
    assertTrue(rows.single().ready)
    assertTrue(rows.single().models.isEmpty())
  }

  @Test
  fun unknownModelAvailabilityIsNotUpgradedByProviderAuth() {
    val rows =
      providerRows(
        providers =
          listOf(
            GatewayModelProviderSummary(
              id = "openai",
              displayName = "OpenAI",
              status = "ok",
              profileCount = 1,
            ),
          ),
        models = listOf(model(provider = "openai", id = "gpt-5.5")),
      )

    assertEquals(ProviderAvailability.Unknown, rows.single().availability)
    assertEquals(ProviderReadiness.Unknown, rows.single().readiness)
    assertFalse(rows.single().ready)
  }

  @Test
  fun unavailableModelsOverrideReadyProviderAuth() {
    val rows =
      providerRows(
        providers =
          listOf(
            GatewayModelProviderSummary(
              id = "custom",
              displayName = "Custom",
              status = "ok",
              profileCount = 1,
            ),
          ),
        models =
          listOf(
            model(provider = "custom", id = "offline-model", available = false),
            model(provider = "expired", id = "signed-out", available = false).copy(unavailableReason = GatewayModelUnavailableReason.AuthFailed),
          ),
      )

    assertEquals(listOf(ProviderAvailability.Unavailable, ProviderAvailability.Unavailable), rows.map { it.availability })
    assertEquals(mapOf("custom" to ProviderReadiness.NeedsAttention, "expired" to ProviderReadiness.SignIn), rows.associate { it.id to it.readiness })
    assertFalse(rows.any { it.ready })
  }

  @Test
  fun oneAvailableRouteMakesProviderReadyAndModelsSortByName() {
    val rows =
      providerRows(
        providers = emptyList(),
        models =
          listOf(
            model(provider = "custom", id = "zeta", name = "Zeta", available = null),
            model(provider = "custom", id = "alpha", name = "Alpha", available = true),
          ),
      )

    assertEquals(ProviderAvailability.Available, rows.single().availability)
    assertEquals(listOf("alpha", "zeta"), rows.single().models.map { it.id })
    assertTrue(rows.single().ready)
  }

  @Test
  fun commandSubtitleDoesNotReportUnknownModelsAsReady() {
    val providers =
      listOf(
        GatewayModelProviderSummary(
          id = "openai",
          displayName = "OpenAI",
          status = "ok",
          profileCount = 1,
        ),
      )

    assertEquals(
      "Provider availability unknown",
      providerCommandSubtitle(
        isConnected = true,
        providers = providers,
        models = listOf(model(provider = "openai", id = "gpt-5.5")),
      ),
    )
  }

  @Test
  fun configuredModelCopyHandlesZeroOneAndMany() {
    assertEquals("No configured models", configuredModelsCountText(0))
    assertEquals("1 configured model", configuredModelsCountText(1))
    assertEquals("2 configured models", configuredModelsCountText(2))
  }

  @Test
  fun videoCapabilitySurvivesGatewayParsingAndRendering() {
    val payload =
      Json
        .parseToJsonElement(
          """[{"id":"video-model","name":"Video Model","provider":"openai","input":["text","video"]}]""",
        ).jsonArray
    val model = parseGatewayModels(payload).single()

    assertTrue(model.supportsVideo)
    assertEquals("Text, video", modelInputs(model))
  }

  @Test
  fun configuredModelsKeepIdenticalNamesApartAndSearchByIdOrInput() {
    val entries =
      configuredModelEntries(
        listOf(
          model(provider = "openai", id = "shared", name = "Shared", supportsReasoning = true, supportsDocuments = true, contextTokens = 1_048_576),
          model(provider = "openrouter", id = "shared", name = "Shared", contextTokens = 128_000),
          model(provider = "openrouter", id = "shared", name = "Shared", contextTokens = 128_000),
        ),
      )

    assertEquals(3, entries.map { it.key }.toSet().size)
    assertEquals(listOf("openai"), entries.filter { it.matches("documents") }.map { it.model.provider })
    assertEquals(3, entries.count { it.matches("SHARED") })
    assertEquals(listOf("Model ID" to "shared", "Context" to "1M tokens", "Input" to "Text, documents", "Reasoning" to "Supported"), entries.first().facts)
    assertEquals("128K tokens", entries.last().facts[1].second)
  }

  @Test
  fun accountsKeepTheirOwnLimitsAndEnvironmentKeysStayManagedOnTheGateway() {
    fun openai(usageOwner: String) =
      parseGatewayModelProviders(
        Json
          .parseToJsonElement(
            """[{"provider":"openai","displayName":"OpenAI","status":"ok","apiKey":{"source":"env","shadowedByProfiles":true},
            "profiles":[{"profileId":"one","type":"oauth","status":"ok","planLabel":"Plus"},{"profileId":"two","type":"oauth","status":"expired","email":"two@example.com"}],
            "usage":{$usageOwner"windows":[{"label":"5h","usedPercent":72,"resetAt":1767208200000},{"label":"Broken"}]}}]""",
          ).jsonArray,
      ).single()

    val (first, second, environment) = openai(""" "authProfileId":"one", """).accounts
    val usage = requireNotNull(openai(""" "authProfileId":"one", """).usage)
    assertEquals(listOf(true, false, false), listOf(first, second, environment).map(usage::belongsTo))
    assertFalse("Usage without an owner belongs to the provider", requireNotNull(openai("").usage).belongsTo(first))
    assertEquals(listOf("5 hours"), usage.windows.map(::usageWindowTitle))
    assertEquals(listOf("Account 1", "two@example.com", "Account 3"), listOf(first, second, environment).mapIndexed { index, account -> providerAccountName(account, index) })
    assertEquals(listOf("Signed in", "Sign-in needed", "Configured"), listOf(first, second, environment).map(::providerAccountStatus))
    assertEquals(listOf(false, false, true), listOf(first, second, environment).map { it.managedOnGateway })
  }

  @Test
  fun resetTimesNameTheDayOnlyWhenItIsNotToday() {
    val now = ZonedDateTime.of(2026, 12, 30, 9, 0, 0, 0, ZoneOffset.UTC)
    val texts = listOf(2L, 48L, 24L * 20).map { usageResetText(now.plusHours(it).toInstant().toEpochMilli(), now, Locale.UK) }

    assertEquals(listOf("Resets at 11:00", "Resets Friday at 09:00", "Resets 19 Jan 2027 at 09:00"), texts)
  }

  @Test
  fun signInMethodsListEveryOfferedRouteBesideConnectedAccounts() {
    val methods =
      parseProviderSignInMethods(
        Json
          .parseToJsonElement(
            """[{"provider":"openai","apiKeySupported":true,"quickApiKeySetup":true,"loginOptions":[{"id":"openai/browser","label":"ChatGPT","kind":"oauth"}]},
            {"provider":"celeris","apiKeySupported":true,"quickApiKeySetup":true,"quickApiKeyLabel":"Celeris API key","loginOptions":[
              {"id":"celeris/key","label":"Celeris API key","kind":"secret"},{"id":"celeris/team","label":"Celeris team key","kind":"secret"}]},
            {"provider":"local","apiKeySupported":true,"quickApiKeySetup":false}]""",
          ).jsonArray,
      )
    val connected = GatewayModelProviderSummary("openai", "OpenAI", "ok", 1, accounts = listOf(GatewayProviderAccount("profile:one", GatewayProviderAccess.BrowserSignIn, "ok", "one")))
    val rows = providerMethodRows(listOf(connected), methods)

    assertEquals(listOf("Celeris team key", "API key", "View connected accounts", "Sign in with your browser", "API key"), rows.map { it.detail })
    assertEquals(listOf("celeris", "openai"), rows.filter { it.matches("api key") }.map { it.provider })
  }

  private fun model(
    provider: String,
    id: String,
    name: String = id,
    available: Boolean? = null,
    supportsReasoning: Boolean = false,
    supportsVision: Boolean = false,
    supportsAudio: Boolean = false,
    supportsVideo: Boolean = false,
    supportsDocuments: Boolean = false,
    contextTokens: Long? = null,
  ): GatewayModelSummary =
    GatewayModelSummary(
      id = id,
      name = name,
      provider = provider,
      supportsVision = supportsVision,
      supportsAudio = supportsAudio,
      supportsVideo = supportsVideo,
      supportsDocuments = supportsDocuments,
      supportsReasoning = supportsReasoning,
      contextTokens = contextTokens,
      available = available,
    )
}
