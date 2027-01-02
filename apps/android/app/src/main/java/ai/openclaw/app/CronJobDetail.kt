package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.verbatimText
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject

data class GatewayCronStatus(
  val enabled: Boolean,
  val jobs: Int,
  val nextWakeAtMs: Long?,
  val loaded: Boolean = false,
)

data class GatewayCronJobSummary(
  val id: String,
  val name: String,
  val enabled: Boolean,
  val scheduleLabel: NativeText,
  val promptPreview: NativeText,
  val nextRunAtMs: Long?,
  val lastRunStatus: String?,
  val runningAtMs: Long? = null,
  val agentId: String? = null,
  val sessionKey: String? = null,
)

data class GatewayCronDelivery(
  val mode: String,
  val channel: String?,
  val to: String?,
  val accountId: String?,
)

data class GatewayCronFailureAlert(
  val enabled: Boolean?,
  val after: Long? = null,
  val cooldownMs: Long? = null,
)

data class GatewayCronJobDetail(
  val id: String,
  val name: String,
  val description: String,
  val enabled: Boolean,
  val deleteAfterRun: Boolean,
  val scheduleKind: String,
  val scheduleLabel: NativeText,
  val scheduleAt: String?,
  val scheduleEveryMs: Long?,
  val scheduleAnchorMs: Long?,
  val scheduleCronExpr: String?,
  val scheduleTimezone: String?,
  val scheduleStaggerMs: Long?,
  val scheduleCommand: String?,
  val scheduleCwd: String?,
  val sessionTarget: String,
  val wakeMode: String,
  val payloadKind: String,
  val payloadText: String?,
  val payloadModel: String?,
  val payloadThinking: String?,
  val payloadCommandArgv: List<String>?,
  val payloadCommandCwd: String?,
  val delivery: GatewayCronDelivery?,
  val failureAlert: GatewayCronFailureAlert,
  val createdAtMs: Long,
  val updatedAtMs: Long,
  val configRevision: String?,
  val nextRunAtMs: Long?,
  val runningAtMs: Long?,
  val lastRunAtMs: Long?,
  val lastRunStatus: String?,
  val lastError: String?,
  val lastDiagnosticSummary: String?,
  val lastDurationMs: Long?,
  val consecutiveErrors: Long?,
  val consecutiveSkipped: Long?,
  val lastDeliveryStatus: String?,
  val lastDeliveryError: String?,
  val agentId: String? = null,
  val sessionKey: String? = null,
) {
  val scheduleEditable: Boolean
    get() = scheduleKind in editableCronScheduleKinds
}

private val editableCronScheduleKinds = setOf("at", "every", "cron", "on-exit")

enum class GatewayCronJobDetailFailure {
  Missing,
  AccessDenied,
  Offline,
  Failed,
}

sealed interface GatewayCronJobDetailState {
  data object Idle : GatewayCronJobDetailState

  data class Loading(
    val id: String,
  ) : GatewayCronJobDetailState

  data class Loaded(
    val job: GatewayCronJobDetail,
  ) : GatewayCronJobDetailState

  data class Error(
    val id: String,
    val reason: GatewayCronJobDetailFailure,
  ) : GatewayCronJobDetailState
}

internal data class CronJobDetailRequest(
  val id: String,
  val generation: Long,
)

/** Couples the selected job id to its generation so older RPCs cannot publish into a new screen. */
internal class CronJobDetailRequestGuard {
  private val lock = Any()
  private var generation = 0L
  private var selectedId: String? = null

  fun begin(rawId: String): CronJobDetailRequest? {
    val id = rawId.trim().takeIf { it.isNotEmpty() } ?: return null
    return synchronized(lock) {
      generation += 1
      selectedId = id
      CronJobDetailRequest(id = id, generation = generation)
    }
  }

  fun beginIfCurrent(
    rawId: String,
    onBegin: (CronJobDetailRequest) -> Unit,
  ): CronJobDetailRequest? {
    val id = rawId.trim().takeIf { it.isNotEmpty() } ?: return null
    return synchronized(lock) {
      if (selectedId != id) return@synchronized null
      begin(id)?.also(onBegin)
    }
  }

  fun cancel(onCancel: () -> Unit = {}) {
    synchronized(lock) {
      generation += 1
      selectedId = null
      onCancel()
    }
  }

  fun cancelIfCurrent(
    rawId: String,
    onCancel: () -> Unit,
  ): Boolean {
    val id = rawId.trim().takeIf { it.isNotEmpty() } ?: return false
    return synchronized(lock) {
      if (selectedId != id) return@synchronized false
      cancel(onCancel)
      true
    }
  }

  fun publishIfCurrent(
    request: CronJobDetailRequest,
    publish: () -> Unit,
  ): Boolean =
    synchronized(lock) {
      if (request.generation != generation || request.id != selectedId) return@synchronized false
      publish()
      true
    }
}

internal fun cronJobDetailFailure(error: Throwable): GatewayCronJobDetailFailure {
  val gatewayError = (error as? GatewayRequestRejected)?.gatewayError ?: return GatewayCronJobDetailFailure.Failed
  return when {
    gatewayError.details?.code == "CRON_JOB_NOT_FOUND" -> GatewayCronJobDetailFailure.Missing
    gatewayError.code == "FORBIDDEN" -> GatewayCronJobDetailFailure.AccessDenied
    else -> GatewayCronJobDetailFailure.Failed
  }
}

internal fun cronJobGetParams(id: String): String =
  buildJsonObject {
    put("id", JsonPrimitive(id))
  }.toString()

internal fun parseCronJobs(jobs: JsonArray?): List<GatewayCronJobSummary> =
  jobs
    .mapObjects { obj ->
      val id = obj.nonBlankString("id") ?: return@mapObjects null
      val name = obj.nonBlankString("name") ?: return@mapObjects null
      val schedule = obj["schedule"].asObjectOrNull()
      val state = obj["state"].asObjectOrNull()
      val payload = obj["payload"].asObjectOrNull()
      GatewayCronJobSummary(
        id = id,
        name = name,
        enabled = (obj["enabled"] as? JsonPrimitive)?.content?.trim() == "true",
        scheduleLabel = cronScheduleLabel(schedule?.get("kind").asStringOrNull(), schedule),
        promptPreview = cronPayloadPreview(payload),
        nextRunAtMs = state.long("nextRunAtMs"),
        lastRunStatus = cronJobLastRunStatus(state),
        runningAtMs = state.long("runningAtMs"),
        agentId = obj.nonBlankString("agentId"),
        sessionKey = obj.nonBlankString("sessionKey"),
      )
    }

internal fun cronJobLastRunStatus(state: JsonObject?): String? =
  state
    .nonBlankString("lastStatus")
    ?: state.nonBlankString("lastRunStatus")

internal fun parseGatewayCronJobDetail(job: JsonObject?): GatewayCronJobDetail? {
  val value = job ?: return null
  val id = value.nonBlankString("id") ?: return null
  val name = value.nonBlankString("name") ?: return null
  val createdAtMs = value.long("createdAtMs") ?: return null
  val updatedAtMs = value.long("updatedAtMs") ?: return null
  val schedule = value["schedule"].asObjectOrNull() ?: return null
  val payload = value["payload"].asObjectOrNull() ?: return null
  val sessionTarget = value.nonBlankString("sessionTarget") ?: return null
  val wakeMode = value.nonBlankString("wakeMode") ?: return null
  val payloadKind = payload.nonBlankString("kind") ?: return null
  val scheduleKind = schedule.nonBlankString("kind") ?: return null
  if (scheduleKind !in editableCronScheduleKinds && scheduleKind != "stream" && scheduleKind != "event") return null
  if (payloadKind !in setOf("systemEvent", "agentTurn", "command", "script")) return null
  val state = value["state"].asObjectOrNull() ?: return null

  return GatewayCronJobDetail(
    id = id,
    name = name,
    description = value.nonBlankString("description").orEmpty(),
    enabled = value.boolean("enabled"),
    deleteAfterRun = value.boolean("deleteAfterRun"),
    scheduleKind = scheduleKind,
    scheduleLabel = cronScheduleLabel(scheduleKind, schedule),
    scheduleAt = schedule.nonBlankString("at"),
    scheduleEveryMs = schedule.long("everyMs"),
    scheduleAnchorMs = schedule.long("anchorMs"),
    scheduleCronExpr = schedule.nonBlankString("expr"),
    scheduleTimezone = schedule.nonBlankString("tz"),
    scheduleStaggerMs = schedule.long("staggerMs"),
    scheduleCommand = schedule.nonBlankString("command"),
    scheduleCwd = schedule.nonBlankString("cwd"),
    sessionTarget = sessionTarget,
    wakeMode = wakeMode,
    payloadKind = payloadKind,
    payloadText = cronPayloadText(payload),
    payloadModel = payload.nonBlankString("model"),
    payloadThinking = payload.nonBlankString("thinking"),
    payloadCommandArgv =
      (payload["argv"] as? JsonArray)
        ?.mapNotNull { it.asStringOrNull() },
    payloadCommandCwd = payload.nonBlankString("cwd"),
    delivery = parseCronDelivery(value["delivery"].asObjectOrNull()),
    failureAlert = parseCronFailureAlert(value["failureAlert"]),
    createdAtMs = createdAtMs,
    updatedAtMs = updatedAtMs,
    configRevision = value.nonBlankString("configRevision"),
    nextRunAtMs = state.long("nextRunAtMs"),
    runningAtMs = state.long("runningAtMs"),
    lastRunAtMs = state.long("lastRunAtMs"),
    lastRunStatus = cronJobLastRunStatus(state),
    lastError = state.nonBlankString("lastError"),
    lastDiagnosticSummary = state.nonBlankString("lastDiagnosticSummary"),
    lastDurationMs = state.long("lastDurationMs"),
    consecutiveErrors = state.long("consecutiveErrors"),
    consecutiveSkipped = state.long("consecutiveSkipped"),
    lastDeliveryStatus = state.nonBlankString("lastDeliveryStatus"),
    lastDeliveryError = state.nonBlankString("lastDeliveryError"),
    agentId = value.nonBlankString("agentId"),
    sessionKey = value.nonBlankString("sessionKey"),
  )
}

private fun cronPayloadPreview(payload: JsonObject?): NativeText {
  val text =
    when (payload?.get("kind").asStringOrNull()) {
      "systemEvent" -> payload?.get("text").asStringOrNull()
      "agentTurn" -> payload?.get("message").asStringOrNull()
      else -> null
    }
  return text
    ?.trim()
    ?.replace(Regex("\\s+"), " ")
    ?.takeIf { it.isNotEmpty() }
    ?.let(::verbatimText)
    ?: nativeText("No prompt")
}

private fun cronPayloadText(payload: JsonObject): String? =
  when (payload.nonBlankString("kind")) {
    "systemEvent" -> {
      payload.nonBlankString("text")
    }

    "agentTurn" -> {
      payload.nonBlankString("message")
    }

    "command" -> {
      (payload["argv"] as? JsonArray)
        ?.mapNotNull { it.asStringOrNull()?.trim()?.takeIf { value -> value.isNotEmpty() } }
        ?.joinToString(" ")
    }

    "script" -> {
      payload["script"].asStringOrNull()
    }

    else -> {
      null
    }
  }

private fun parseCronDelivery(delivery: JsonObject?): GatewayCronDelivery? {
  val mode = delivery.nonBlankString("mode") ?: return null
  return GatewayCronDelivery(
    mode = mode,
    channel = delivery.nonBlankString("channel"),
    to = delivery.nonBlankString("to"),
    accountId = delivery.nonBlankString("accountId"),
  )
}

private fun parseCronFailureAlert(failureAlert: JsonElement?): GatewayCronFailureAlert {
  if ((failureAlert as? JsonPrimitive)?.booleanOrNull == false) return GatewayCronFailureAlert(enabled = false)
  val alert = failureAlert.asObjectOrNull() ?: return GatewayCronFailureAlert(enabled = null)
  return GatewayCronFailureAlert(enabled = true, after = alert.long("after"), cooldownMs = alert.long("cooldownMs"))
}

private fun JsonObject.boolean(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull == true
