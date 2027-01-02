package ai.openclaw.app.chat

import ai.openclaw.app.GatewayCronJobSummary
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.parseCronJobs
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject

private const val CHAT_AUTOMATIONS_LIMIT = 20
private val automationTools = setOf("automations", "cron")

/** The id the Gateway confirmed for a saved automation. A failed or unconfirmed save has none. */
internal fun parseCreatedAutomationId(
  toolName: String,
  details: JsonElement?,
): String? {
  if (toolName !in automationTools) return null
  val receipt = (details as? JsonObject)?.let { it["automationCreation"] as? JsonObject ?: it } ?: return null

  fun text(key: String): String? = (receipt[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
  if (text("type") != "automation_creation_result" || text("status") != "created") return null
  return text("jobId")?.takeIf { it.isNotBlank() && it.length <= 256 }
}

internal sealed interface ChatAutomationState {
  data class Available(
    val job: GatewayCronJobSummary,
  ) : ChatAutomationState

  /** The Gateway confirmed that this automation no longer exists. */
  data object Deleted : ChatAutomationState
}

/**
 * Null when the Gateway could not answer or does not let this person see it, which is not the same as deleted.
 * The Gateway answers "not found" for both, so only a person who [seesAll] automations learns that it was deleted.
 */
internal suspend fun loadChatAutomation(
  lease: GatewaySession.RequestLease,
  json: Json,
  jobId: String,
  seesAll: Boolean,
): ChatAutomationState? =
  try {
    val params = buildJsonObject { put("id", JsonPrimitive(jobId)) }
    val job = json.parseToJsonElement(lease.request("cron.get", params.toString()))
    parseCronJobs(JsonArray(listOf(job))).singleOrNull()?.takeIf { it.id == jobId }?.let(ChatAutomationState::Available)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (refused: GatewayRequestRejected) {
    if (seesAll && refused.gatewayError.details?.code == "CRON_JOB_NOT_FOUND") ChatAutomationState.Deleted else null
  } catch (_: Exception) {
    null
  }

/** The automations bound to one chat. */
internal suspend fun loadSessionAutomations(
  lease: GatewaySession.RequestLease,
  json: Json,
  sessionKey: String,
  agentId: String,
): List<GatewayCronJobSummary> {
  val params =
    buildJsonObject {
      put("sessionKey", JsonPrimitive(sessionKey))
      put("sessionAgentId", JsonPrimitive(agentId))
      put("includeDisabled", JsonPrimitive(true))
      put("limit", JsonPrimitive(CHAT_AUTOMATIONS_LIMIT))
      put("sortBy", JsonPrimitive("name"))
      put("sortDir", JsonPrimitive("asc"))
    }
  return parseCronJobs(json.parseToJsonElement(lease.request("cron.list", params.toString())).jsonObject["jobs"] as? JsonArray)
}
