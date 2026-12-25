package ai.openclaw.app

import ai.openclaw.app.i18n.NativeText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GatewayTalkSetupReadinessTest {
  @Test
  fun realtimeIssuesKeepExistingLocalizedTemplates() {
    val title = NativeText.Resource(source = "Realtime Talk", formatArgs = emptyList())
    val issueCases =
      listOf(
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.GroupMissing) to "Gateway did not return \${issue.target.title} setup",
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.NoProvider) to
          "No \${issue.target.title} provider is configured on the Gateway",
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.MissingReadiness) to
          "Gateway did not return \${issue.target.title} readiness",
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.ConfigureProvider) to
          "Configure a \${issue.target.title} provider on the Gateway",
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.MissingActiveProvider) to
          "Gateway did not identify the active \${issue.target.title} provider",
        GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.UnsupportedProvider) to
          "Choose a supported \${issue.target.title} provider on the Gateway",
      )
    for ((issue, template) in issueCases) {
      assertEquals(
        NativeText.Resource(source = template, formatArgs = listOf(title)),
        gatewayTalkSetupIssueDescriptionText(issue),
      )
    }
  }

  @Test
  fun gatewayTechnicalLabelsStayVerbatimInsideLocalizedPresentation() {
    assertEquals(
      NativeText.Resource(
        source = "\${state.provider.label} via Gateway relay",
        formatArgs = listOf(NativeText.Verbatim("Future Realtime")),
      ),
      gatewayTalkSetupDescriptionText(
        GatewayTalkSetupState.Ready(GatewayTalkProvider(id = "future-provider", label = "Future Realtime")),
      ),
    )
    assertEquals(
      NativeText.Resource(
        source = "Gateway selected unknown provider \${issue.providerId}",
        formatArgs = listOf(NativeText.Verbatim("future-provider")),
      ),
      gatewayTalkSetupIssueDescriptionText(
        GatewayTalkSetupIssue.UnknownProvider(
          providerId = "future-provider",
        ),
      ),
    )
    assertEquals(
      NativeText.Resource(
        source = "Configure \${issue.providerLabel} on the Gateway",
        formatArgs = listOf(NativeText.Verbatim("Future Provider")),
      ),
      gatewayTalkSetupIssueDescriptionText(
        GatewayTalkSetupIssue.ConfigureSelectedProvider(providerLabel = "Future Provider"),
      ),
    )
  }

  @Test
  fun unconfiguredRealtimeProviderRetainsItsIdentity() {
    val readiness =
      parseGatewayTalkSetupReadiness(
        catalog(
          realtime = providerGroup(id = "openai", label = "OpenAI Realtime", configured = false),
        ),
      )

    val realtime = readiness.realtimeTalk as GatewayTalkSetupState.NeedsSetup
    assertEquals("OpenAI Realtime", realtime.provider?.label)
  }

  @Test
  fun aliasesResolveButCanonicalProviderIdsWinCollisions() {
    val alias =
      parseGatewayTalkSetupReadiness(
        catalog(
          realtime = providerGroup(id = "openai", label = "OpenAI Realtime", configured = true, activeProvider = "openai-realtime", aliases = listOf("openai-realtime")),
        ),
      )
    assertEquals("openai", (alias.realtimeTalk as GatewayTalkSetupState.Ready).provider.id)
    val canonical =
      parseGatewayTalkSetupReadiness(
        catalog(
          realtime = """{"ready":true,"activeProvider":"google","providers":[{"id":"bridge","aliases":["google"],"label":"Bridge","configured":false},{"id":"google","label":"Google Live","configured":true}]}""",
        ),
      )
    assertEquals("google", (canonical.realtimeTalk as GatewayTalkSetupState.Ready).provider.id)
  }

  @Test
  fun catalogAuthorityDeterminesWhetherSetupIsRequired() {
    val cases =
      listOf(
        Triple("""{"providers":[{"id":"google","label":"Google Live","configured":false},{"id":"openai","label":"OpenAI Realtime","configured":true}]}""", false, null),
        Triple(providerGroup(id = "openai", label = "OpenAI Realtime", configured = false, activeProvider = null, ready = false), true, null),
        Triple(providerGroup(id = "openai", label = "OpenAI Realtime", configured = false, ready = null), false, null),
        Triple(providerGroup(id = "google", label = "Google Live", configured = true, activeProvider = "future-alias"), false, null),
        Triple(providerGroup(id = "google", label = "Google Live", configured = true, activeProvider = "removed-provider", ready = false), true, "Choose a supported Realtime Talk provider on the Gateway"),
        Triple("""{"activeProvider":"custom-id","providers":[]}""", false, null),
      )
    for ((group, requiresSetup, description) in cases) {
      val state = parseGatewayTalkSetupReadiness(catalog(realtime = group)).realtimeTalk
      assertEquals(group, requiresSetup, state.requiresSetup)
      assertTrue(group, if (requiresSetup) state is GatewayTalkSetupState.NeedsSetup else state is GatewayTalkSetupState.Unverified)
      if (description != null) assertEquals(description, gatewayTalkSetupDescription(state))
    }
  }

  @Test
  fun videoCallRequiresExplicitOpenAiLive12WebRtcConfiguration() {
    val cases =
      listOf(
        """{"provider":"openai","model":"gpt-live-1.2","transport":"webrtc","mode":"realtime"}""" to true,
        """{"provider":"openai","providers":{"openai":{"model":"gpt-live-1.2"}},"transport":"webrtc"}""" to true,
        """{"provider":"openai","model":"gpt-live-1.2","transport":"gateway-relay"}""" to false,
        """{"provider":"openai","model":"gpt-live-1.2"}""" to false,
        """{"provider":"openai","model":"gpt-realtime","transport":"webrtc"}""" to false,
        """{"provider":"other","model":"gpt-live-1.2","transport":"webrtc"}""" to false,
        """{"provider":"openai","model":"gpt-live-1.2","transport":"webrtc","mode":"stt-tts"}""" to false,
      )
    for ((realtime, expected) in cases) {
      val readiness = talkSetupReadinessFromGateway(unconfiguredRealtimeCatalog(), json("""{"talk":{"realtime":$realtime}}"""))
      assertTrue(readiness.talkRouteKnown)
      assertEquals(realtime, expected, readiness.webRtcCallConfigured)
    }
    val unavailable = talkSetupReadinessFromGateway(null, null)
    assertNull(unavailable.webRtcCallConfigured)
    assertFalse(unavailable.launch.requiresSetup)
    assertFalse(GatewayTalkSetupReadiness.unverified().talkRouteKnown)
  }

  @Test
  fun launchAdmissionUsesTheResolvedTalkRouteRatherThanTheRealtimeCatalog() {
    val catalog = unconfiguredRealtimeCatalog()
    val configs =
      listOf(
        """{"talk":{"provider":"system","realtime":{"mode":"stt-tts","brain":"agent-consult"},"providers":{"system":{}}}}""" to TalkLaunchRoute.Native,
        """{"talk":{"realtime":{"model":"gpt-live-1"}}}""" to TalkLaunchRoute.Native,
        """{"talk":{"realtime":{"provider":"openai"}},"clientHints":{"realtime":{"gatewayRelaySupported":false}}}""" to TalkLaunchRoute.Native,
        """{"talk":{"realtime":{"mode":"realtime"}},"clientHints":{"realtime":{"gatewayRelaySupported":true}}}""" to TalkLaunchRoute.Realtime,
        null to null,
      )
    for ((config, route) in configs) {
      val readiness = talkSetupReadinessFromGateway(catalog, config?.let(::json))
      assertTrue(readiness.talkRouteKnown)
      assertTrue(readiness.realtimeTalk.requiresSetup)
      assertEquals(route, readiness.talkLaunchRoute)
      assertEquals(route == TalkLaunchRoute.Realtime, readiness.launch.requiresSetup)
      if (route == TalkLaunchRoute.Realtime) {
        val launch = readiness.launch as GatewayTalkSetupState.NeedsSetup
        assertEquals(GatewayTalkSetupTargetIssue.ConfigureProvider, (launch.issue as GatewayTalkSetupIssue.Targeted).reason)
      }
    }
    val unresolved = parseGatewayTalkSetupReadiness(catalog)
    assertFalse(unresolved.talkRouteKnown)
    assertTrue(unresolved.launch.requiresSetup)
  }

  @Test
  fun missingCatalogIsUnverified() {
    val readiness = parseGatewayTalkSetupReadiness(null)

    assertTrue(readiness.realtimeTalk is GatewayTalkSetupState.Unverified)
  }

  private fun catalog(realtime: String) = json("""{"realtime":$realtime}""")

  private fun unconfiguredRealtimeCatalog() =
    catalog(
      realtime = providerGroup(id = "openai", label = "OpenAI Realtime", configured = false, activeProvider = null, ready = false),
    )

  private fun providerGroup(
    id: String,
    label: String,
    configured: Boolean,
    activeProvider: String? = id,
    aliases: List<String> = emptyList(),
    ready: Boolean? = configured,
  ): String {
    val active = activeProvider?.let { "\"activeProvider\":\"$it\"," }.orEmpty()
    val readiness = ready?.let { "\"ready\":$it," }.orEmpty()
    val aliasJson = aliases.joinToString(prefix = "[", postfix = "]") { "\"$it\"" }
    return """{$readiness$active"providers":[{"id":"$id","label":"$label","configured":$configured,"aliases":$aliasJson}]}"""
  }

  private fun json(value: String) = Json.parseToJsonElement(value).jsonObject
}
