package ai.openclaw.app

import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.voice.TalkModeGatewayConfigParser
import ai.openclaw.app.voice.TalkModeRoute
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** Progress of a setup check the person started after a Talk tap found no ready provider. */
internal enum class TalkSetupCheck { Needed, Checking, Ready }

/** Talk-button admission. Native covers device speech; it does not require a realtime provider. */
enum class TalkLaunchRoute {
  Realtime,
  Native,
}

data class GatewayTalkSetupReadiness(
  val realtimeTalk: GatewayTalkSetupState,
  /**
   * Null until a talk.config read resolves the route. Once known, native routes
   * (including a failed config read) do not inherit the realtime provider gate.
   */
  val talkLaunchRoute: TalkLaunchRoute? = null,
  val talkRouteKnown: Boolean = false,
  val webRtcCallConfigured: Boolean? = null,
) {
  /**
   * Admission for the Talk button. An unresolved route keeps the realtime gate so
   * existing callers do not change; a resolved native or missing route does not.
   */
  val launch: GatewayTalkSetupState
    get() =
      when {
        !talkRouteKnown || talkLaunchRoute == TalkLaunchRoute.Realtime -> realtimeTalk
        else -> realtimeTalk.admittedWithoutSetup()
      }

  companion object {
    fun unverified(
      issue: GatewayTalkSetupIssue = GatewayTalkSetupIssue.CatalogNotLoaded,
    ): GatewayTalkSetupReadiness =
      GatewayTalkSetupReadiness(
        realtimeTalk = GatewayTalkSetupState.Unverified(issue),
      )
  }
}

sealed interface GatewayTalkSetupState {
  data class Ready(
    val provider: GatewayTalkProvider,
  ) : GatewayTalkSetupState

  data class NeedsSetup(
    val issue: GatewayTalkSetupIssue,
    val provider: GatewayTalkProvider? = null,
  ) : GatewayTalkSetupState

  /** Catalog failures must not disable a startup path that the Gateway still validates. */
  data class Unverified(
    val issue: GatewayTalkSetupIssue,
  ) : GatewayTalkSetupState
}

// Preserve the existing translation keys; Realtime Talk is now their only target.
enum class GatewayTalkSetupTargetIssue(
  val description: NativeText.Resource,
) {
  GroupMissing(nativeText("Gateway did not return \${issue.target.title} setup")),
  NoProvider(nativeText("No \${issue.target.title} provider is configured on the Gateway")),
  MissingReadiness(nativeText("Gateway did not return \${issue.target.title} readiness")),
  ConfigureProvider(nativeText("Configure a \${issue.target.title} provider on the Gateway")),
  MissingActiveProvider(nativeText("Gateway did not identify the active \${issue.target.title} provider")),
  UnsupportedProvider(nativeText("Choose a supported \${issue.target.title} provider on the Gateway")),
}

sealed interface GatewayTalkSetupIssue {
  data class Targeted(
    val reason: GatewayTalkSetupTargetIssue,
  ) : GatewayTalkSetupIssue

  data object CatalogNotLoaded : GatewayTalkSetupIssue

  data object CatalogLoadFailed : GatewayTalkSetupIssue

  data class UnknownProvider(
    val providerId: String,
  ) : GatewayTalkSetupIssue

  data class ConfigureSelectedProvider(
    val providerLabel: String,
  ) : GatewayTalkSetupIssue
}

data class GatewayTalkProvider(
  val id: String,
  val label: String,
)

val GatewayTalkSetupState.isReady: Boolean
  get() = this is GatewayTalkSetupState.Ready

val GatewayTalkSetupState.requiresSetup: Boolean
  get() = this is GatewayTalkSetupState.NeedsSetup

/** Native Talk captures speech on the device, so a realtime provider gap is not setup. */
private fun GatewayTalkSetupState.admittedWithoutSetup(): GatewayTalkSetupState =
  when (this) {
    is GatewayTalkSetupState.NeedsSetup -> GatewayTalkSetupState.Unverified(issue)
    else -> this
  }

/**
 * Combines talk.catalog with the talk.config object Talk Mode already parses.
 * A missing config still resolves the route as unknown-but-read, so system/stt-tts
 * is not blocked when the catalog's realtime group is unconfigured.
 */
internal fun talkSetupReadinessFromGateway(
  catalog: JsonObject?,
  talkConfig: JsonObject?,
): GatewayTalkSetupReadiness {
  val parsedConfig = talkConfig?.let(TalkModeGatewayConfigParser::parse)
  return parseGatewayTalkSetupReadiness(catalog).copy(
    talkLaunchRoute = parsedConfig?.route?.toLaunchRoute(),
    talkRouteKnown = true,
    webRtcCallConfigured = parsedConfig?.webRtcCallConfigured,
  )
}

private fun TalkModeRoute.toLaunchRoute(): TalkLaunchRoute =
  when (this) {
    TalkModeRoute.RealtimeRelay -> TalkLaunchRoute.Realtime

    TalkModeRoute.NativeConfigured,
    TalkModeRoute.NativeAndroidFallback,
    TalkModeRoute.NativeGatewayFallback,
    -> TalkLaunchRoute.Native
  }

fun gatewayTalkSetupStatusText(state: GatewayTalkSetupState): String =
  when (state) {
    is GatewayTalkSetupState.Ready -> nativeString("Ready")
    is GatewayTalkSetupState.NeedsSetup -> nativeString("Needs setup")
    is GatewayTalkSetupState.Unverified -> nativeString("Unverified")
  }

fun gatewayTalkSetupDescription(state: GatewayTalkSetupState): String = gatewayTalkSetupDescriptionText(state).resolveNativeText()

internal fun gatewayTalkSetupDescriptionText(state: GatewayTalkSetupState): NativeText =
  when (state) {
    is GatewayTalkSetupState.Ready -> nativeText("\${state.provider.label} via Gateway relay", verbatimText(state.provider.label))
    is GatewayTalkSetupState.NeedsSetup -> gatewayTalkSetupIssueDescriptionText(state.issue)
    is GatewayTalkSetupState.Unverified -> gatewayTalkSetupIssueDescriptionText(state.issue)
  }

internal fun gatewayTalkSetupIssueDescriptionText(issue: GatewayTalkSetupIssue): NativeText =
  when (issue) {
    is GatewayTalkSetupIssue.Targeted -> issue.reason.description.copy(formatArgs = listOf(nativeText("Realtime Talk")))
    GatewayTalkSetupIssue.CatalogNotLoaded -> nativeText("Gateway talk catalog not loaded")
    GatewayTalkSetupIssue.CatalogLoadFailed -> nativeText("Could not load Gateway talk catalog")
    is GatewayTalkSetupIssue.UnknownProvider -> nativeText("Gateway selected unknown provider \${issue.providerId}", verbatimText(issue.providerId))
    is GatewayTalkSetupIssue.ConfigureSelectedProvider -> nativeText("Configure \${issue.providerLabel} on the Gateway", verbatimText(issue.providerLabel))
  }

internal fun parseGatewayTalkSetupReadiness(catalog: JsonObject?): GatewayTalkSetupReadiness {
  if (catalog == null) return GatewayTalkSetupReadiness.unverified()
  return GatewayTalkSetupReadiness(
    realtimeTalk = parseTalkCatalogGroup(catalog),
  )
}

private fun parseTalkCatalogGroup(catalog: JsonObject): GatewayTalkSetupState {
  val group =
    catalog["realtime"].asObjectOrNull()
      ?: return GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.GroupMissing))
  val providers =
    (group["providers"] as? JsonArray)
      ?.mapNotNull(::parseTalkCatalogProvider)
      .orEmpty()
  val ready = (group["ready"] as? JsonPrimitive)?.booleanOrNull
  val activeProviderId = group.nonBlankString("activeProvider")
  if (providers.isEmpty()) {
    return when {
      ready == false -> GatewayTalkSetupState.NeedsSetup(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.NoProvider))
      activeProviderId != null -> GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.UnknownProvider(activeProviderId))
      else -> GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.MissingReadiness))
    }
  }

  if (activeProviderId == null) {
    if (ready == false) {
      return GatewayTalkSetupState.NeedsSetup(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.ConfigureProvider))
    }
    // Older Gateways can omit the selected provider and report alias-backed rows as unconfigured
    // even though session startup resolves them. Only an explicit readiness result is authoritative.
    return GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.MissingActiveProvider))
  }
  val selected =
    // Match Gateway registry precedence: canonical ids win before alias fallback.
    providers.firstOrNull { it.id.equals(activeProviderId, ignoreCase = true) }
      ?: providers.firstOrNull { provider -> provider.aliases.any { it.equals(activeProviderId, ignoreCase = true) } }
      ?: return if (ready == false) {
        GatewayTalkSetupState.NeedsSetup(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.UnsupportedProvider))
      } else {
        GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.UnknownProvider(activeProviderId))
      }
  val provider = GatewayTalkProvider(id = selected.id, label = selected.label)
  return when (ready) {
    true -> {
      GatewayTalkSetupState.Ready(provider)
    }

    false -> {
      GatewayTalkSetupState.NeedsSetup(
        issue = GatewayTalkSetupIssue.ConfigureSelectedProvider(selected.label),
        provider = provider,
      )
    }

    null -> {
      GatewayTalkSetupState.Unverified(GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.MissingReadiness))
    }
  }
}

private data class TalkCatalogProvider(
  val id: String,
  val label: String,
  val aliases: List<String>,
)

private fun parseTalkCatalogProvider(item: JsonElement): TalkCatalogProvider? {
  val value = item.asObjectOrNull() ?: return null
  val id = value.nonBlankString("id") ?: return null
  val label = value.nonBlankString("label") ?: id
  val aliases =
    (value["aliases"] as? JsonArray)
      ?.mapNotNull { it.asStringOrNull()?.trim()?.takeIf(String::isNotEmpty) }
      .orEmpty()
  return TalkCatalogProvider(
    id = id,
    label = label,
    aliases = aliases,
  )
}
