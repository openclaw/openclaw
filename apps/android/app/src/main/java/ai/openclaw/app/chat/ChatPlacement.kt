package ai.openclaw.app.chat

import ai.openclaw.app.asJsonStringOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

enum class ChatPlacementState { Local, Preparing, Active, Moving, Stopped, Failed }

/** Free space on the machine that runs the session, never on this phone. */
data class ChatPlacementDisk(
  val low: Boolean,
  val availableBytes: Long,
  val totalBytes: Long,
)

/** Files the Gateway could not merge back. The staged result identifies one conflict. */
@Serializable
data class ChatWorkspaceConflict(
  val stagedResultRef: String,
  val paths: List<String>,
  val totalCount: Int = paths.size,
)

/** Where a session runs, as its Gateway row reports it. */
data class ChatPlacement(
  val state: ChatPlacementState,
  val generation: Long = 0,
  val profileId: String? = null,
  val deviceId: String? = null,
  val machineLabel: String? = null,
  val disk: ChatPlacementDisk? = null,
  val conflict: ChatWorkspaceConflict? = null,
  val canRestart: Boolean = false,
  /** The Gateway recovers this workspace as part of the next message. */
  val recoversOnSend: Boolean = false,
)

internal fun parseChatWorkspaceConflict(element: JsonElement?): ChatWorkspaceConflict? {
  val conflict = element as? JsonObject ?: return null
  val reported = conflict["paths"] as? JsonArray ?: return null
  val paths = reported.mapNotNull { path -> path.asJsonStringOrNull()?.takeIf(String::isNotEmpty) }
  if (paths.isEmpty() || paths.size != reported.size) return null
  val total = conflict.long("totalCount") ?: paths.size.toLong()
  if (total < paths.size) return null
  return ChatWorkspaceConflict(conflict["stagedResultRef"].asJsonStringOrNull()?.takeIf(String::isNotEmpty) ?: return null, paths, total.toInt())
}

internal fun parseChatPlacement(element: JsonElement?): ChatPlacement? {
  val placement = element as? JsonObject ?: return null
  val state =
    when (placement["state"].asJsonStringOrNull()) {
      "local" -> ChatPlacementState.Local
      "requested", "provisioning", "syncing", "starting" -> ChatPlacementState.Preparing
      "active" -> ChatPlacementState.Active
      "draining", "reconciling" -> ChatPlacementState.Moving
      "reclaimed" -> ChatPlacementState.Stopped
      "failed" -> ChatPlacementState.Failed
      else -> return null
    }
  val machine = placement["machine"] as? JsonObject
  return ChatPlacement(
    state = state,
    generation = placement.long("generation") ?: 0,
    profileId = placement["profileId"].asJsonStringOrNull(),
    deviceId = (placement["runner"] as? JsonObject)?.get("deviceId").asJsonStringOrNull(),
    machineLabel = machine?.get("osLabel").asJsonStringOrNull(),
    disk =
      (placement["diskSpace"] as? JsonObject)?.let { disk ->
        ChatPlacementDisk(
          low = disk["status"].asJsonStringOrNull() in setOf("warning", "critical"),
          availableBytes = disk.long("availableBytes") ?: return@let null,
          totalBytes = disk.long("totalBytes") ?: return@let null,
        )
      },
    conflict = parseChatWorkspaceConflict(placement["workspaceResultConflict"]),
    canRestart = placement["recoveryAction"].asJsonStringOrNull() == "restart",
    recoversOnSend = (placement["retryOnSend"] as? JsonPrimitive)?.content == "true",
  )
}

private fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull

/** A restart requested from this app for the failure it was looking at. */
data class ChatWorkspaceStart(
  val failedGeneration: Long,
)

enum class ChatPlacementNotice { Starting, Failed, FailedWithRetry, Unavailable, Ready }

internal fun chatPlacementNotice(
  placement: ChatPlacement?,
  start: ChatWorkspaceStart?,
): ChatPlacementNotice? =
  when (placement?.state) {
    ChatPlacementState.Preparing -> {
      ChatPlacementNotice.Starting
    }

    ChatPlacementState.Failed -> {
      when {
        start?.failedGeneration == placement.generation -> ChatPlacementNotice.Starting
        placement.canRestart -> ChatPlacementNotice.FailedWithRetry
        placement.recoversOnSend -> ChatPlacementNotice.Failed
        else -> ChatPlacementNotice.Unavailable
      }
    }

    ChatPlacementState.Active -> {
      ChatPlacementNotice.Ready.takeIf { start != null }
    }

    else -> {
      null
    }
  }

/** The draft waits while its workspace is down. A first start keeps accepting messages, as the Gateway holds them. */
internal fun chatPlacementBlocksSend(
  placement: ChatPlacement?,
  start: ChatWorkspaceStart?,
): Boolean =
  when (chatPlacementNotice(placement, start)) {
    ChatPlacementNotice.FailedWithRetry, ChatPlacementNotice.Unavailable -> true
    ChatPlacementNotice.Starting -> start != null
    ChatPlacementNotice.Failed, ChatPlacementNotice.Ready, null -> false
  }
