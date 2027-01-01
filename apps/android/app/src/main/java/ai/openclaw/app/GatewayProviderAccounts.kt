package ai.openclaw.app

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

data class GatewayModelProviderSummary(
  val id: String,
  val displayName: String,
  val status: String,
  val profileCount: Int,
  val access: List<GatewayProviderAccess> = emptyList(),
)

enum class GatewayProviderAccess {
  BrowserSignIn,
  ApiKey,
  EnvironmentKey,
  Token,
}

internal fun parseGatewayModelProviders(providers: JsonArray?): List<GatewayModelProviderSummary> =
  providers.mapObjects { provider ->
    val id = provider.nonBlankString("provider") ?: return@mapObjects null
    val profiles = provider["profiles"] as? JsonArray
    GatewayModelProviderSummary(
      id = id,
      displayName = provider.nonBlankString("displayName") ?: providerDisplayName(id),
      status = provider.nonBlankString("status") ?: "unknown",
      profileCount = profiles?.size ?: 0,
      access =
        profiles.mapObjects { profile ->
          when (profile.nonBlankString("type")) {
            "oauth" -> GatewayProviderAccess.BrowserSignIn
            "api_key" -> GatewayProviderAccess.ApiKey
            "token" -> GatewayProviderAccess.Token
            else -> null
          }
        } + listOfNotNull((provider["apiKey"] as? JsonObject)?.let(::providerKeyAccess)),
    )
  }

private fun providerKeyAccess(key: JsonObject): GatewayProviderAccess = if (key.nonBlankString("source") == "env") GatewayProviderAccess.EnvironmentKey else GatewayProviderAccess.ApiKey
