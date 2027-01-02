package ai.openclaw.app

import kotlinx.serialization.json.JsonObject

data class GatewayChannelAccountSummary(
  val id: String,
  val name: String?,
  val enabled: Boolean,
  val configured: Boolean,
  val linked: Boolean,
  val running: Boolean,
  val connected: Boolean,
  val error: String?,
)

/** Keeps each account's own state, so one failing account never speaks for the others in its channel. */
internal fun parseGatewayChannelAccounts(accounts: List<JsonObject>): List<GatewayChannelAccountSummary> =
  accounts.mapNotNull { account ->
    GatewayChannelAccountSummary(
      id = account.nonBlankString("accountId") ?: return@mapNotNull null,
      name = account.nonBlankString("name"),
      enabled = account.boolean("enabled"),
      configured = account.boolean("configured"),
      linked = account.boolean("linked"),
      running = account.boolean("running"),
      connected = account.boolean("connected"),
      error = account.nonBlankString("lastError"),
    )
  }
