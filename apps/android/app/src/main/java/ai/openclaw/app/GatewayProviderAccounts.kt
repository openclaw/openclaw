package ai.openclaw.app

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

data class GatewayModelProviderSummary(
  val id: String,
  val displayName: String,
  val status: String,
  val profileCount: Int,
  val accounts: List<GatewayProviderAccount> = emptyList(),
  val usage: GatewayProviderUsage? = null,
)

data class GatewayProviderAccount(
  val id: String,
  val access: GatewayProviderAccess,
  val status: String,
  val profileId: String? = null,
  val name: String? = null,
  val plan: String? = null,
  val removable: Boolean = false,
) {
  val managedOnGateway: Boolean
    get() = profileId == null
}

enum class GatewayProviderAccess {
  BrowserSignIn,
  ApiKey,
  Token,
  EnvironmentKey,
  ConfiguredKey,
  HostSignIn,
}

data class GatewayProviderUsage(
  val profileId: String?,
  val plan: String?,
  val windows: List<GatewayProviderUsageWindow>,
)

data class GatewayProviderUsageWindow(
  val label: String,
  val group: String?,
  val usedPercent: Double,
  val resetAtMs: Long?,
  val durationMs: Long?,
)

data class GatewayProviderSignInMethod(
  val provider: String,
  val providerName: String?,
  val kind: GatewayProviderSignInKind,
  val choiceId: String? = null,
  val label: String? = null,
) {
  val key: String
    get() = choiceId ?: "api-key:$provider"
}

enum class GatewayProviderSignInKind {
  Browser,
  DeviceCode,
  Guided,
  ApiKey,
}

internal fun parseGatewayModelProviders(providers: JsonArray?): List<GatewayModelProviderSummary> =
  providers.mapObjects { provider ->
    val id = provider.nonBlankString("provider") ?: return@mapObjects null
    val status = provider.nonBlankString("status") ?: "unknown"
    val profiles = provider["profiles"] as? JsonArray
    GatewayModelProviderSummary(
      id = id,
      displayName = provider.nonBlankString("displayName") ?: providerDisplayName(id),
      status = status,
      profileCount = profiles?.size ?: 0,
      accounts =
        profiles.mapObjects(::parseProviderProfile) +
          listOfNotNull(
            (provider["apiKey"] as? JsonObject)?.let { key ->
              val environment = key.nonBlankString("source") == "env"
              GatewayProviderAccount(
                id = if (environment) "environment" else "configuration",
                access = if (environment) GatewayProviderAccess.EnvironmentKey else GatewayProviderAccess.ConfiguredKey,
                status = "static",
              )
            },
            (provider["nativeAuth"] as? JsonObject)?.let { native ->
              GatewayProviderAccount(id = "host", access = GatewayProviderAccess.HostSignIn, status = "ok", plan = native.nonBlankString("plan"))
            },
          ),
      usage = (provider["usage"] as? JsonObject)?.let(::parseProviderUsage),
    )
  }

private fun parseProviderProfile(profile: JsonObject): GatewayProviderAccount? {
  val profileId = profile.nonBlankString("profileId") ?: return null
  return GatewayProviderAccount(
    id = "profile:$profileId",
    access =
      when (profile.nonBlankString("type")) {
        "api_key" -> GatewayProviderAccess.ApiKey
        "token" -> GatewayProviderAccess.Token
        else -> GatewayProviderAccess.BrowserSignIn
      },
    status = if (profile.boolean("reconnectRequired")) "missing" else profile.nonBlankString("status") ?: "unknown",
    profileId = profileId,
    name = profile.nonBlankString("displayName") ?: profile.nonBlankString("email"),
    plan = profile.nonBlankString("planLabel"),
    removable = profile.nonBlankString("source") == "saved" && profile.boolean("logoutSupported"),
  )
}

private fun parseProviderUsage(usage: JsonObject): GatewayProviderUsage =
  GatewayProviderUsage(
    profileId = usage.nonBlankString("authProfileId"),
    plan = usage.nonBlankString("plan"),
    windows =
      (usage["windows"] as? JsonArray).mapObjects { window ->
        GatewayProviderUsageWindow(
          label = window.nonBlankString("label") ?: return@mapObjects null,
          group = window.nonBlankString("groupLabel"),
          usedPercent = (window["usedPercent"] as? JsonPrimitive)?.doubleOrNull ?: return@mapObjects null,
          resetAtMs = window.long("resetAt"),
          durationMs = window.long("durationMs"),
        )
      },
  )

internal fun parseProviderSignInMethods(capabilities: JsonArray?): List<GatewayProviderSignInMethod> =
  capabilities
    .mapObjects { capability ->
      val provider = capability.nonBlankString("provider") ?: return@mapObjects null
      val quickApiKey = capability.boolean("apiKeySupported") && capability.boolean("quickApiKeySetup")
      val quickApiKeyLabel = capability.nonBlankString("quickApiKeyLabel")
      val options =
        (capability["loginOptions"] as? JsonArray).mapObjects { option ->
          val label = option.nonBlankString("label")
          if (quickApiKey && label != null && label == quickApiKeyLabel && option.nonBlankString("kind") == "secret") return@mapObjects null
          GatewayProviderSignInMethod(
            provider = provider,
            providerName = option.nonBlankString("groupLabel"),
            kind =
              when (option.nonBlankString("kind")) {
                "oauth" -> GatewayProviderSignInKind.Browser
                "device-code" -> GatewayProviderSignInKind.DeviceCode
                else -> GatewayProviderSignInKind.Guided
              },
            choiceId = option.nonBlankString("id") ?: return@mapObjects null,
            label = label,
          )
        }
      val apiKey =
        GatewayProviderSignInMethod(
          provider = provider,
          providerName = capability.nonBlankString("quickApiKeyGroupLabel") ?: options.firstOrNull()?.providerName,
          kind = GatewayProviderSignInKind.ApiKey,
          label = quickApiKeyLabel,
        ).takeIf { quickApiKey }
      options + listOfNotNull(apiKey)
    }.flatten()
    .distinctBy { it.key }
