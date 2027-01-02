package ai.openclaw.app

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.temporal.ChronoUnit

private const val MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000L

enum class CronIntervalUnit(
  val ms: Long,
) {
  Milliseconds(1L),
  Seconds(1_000L),
  Minutes(60_000L),
  Hours(3_600_000L),
  Days(86_400_000L),
}

data class CronClock(
  val sourceMs: Long?,
  val source: LocalDateTime,
  val value: LocalDateTime = source,
) {
  val edited: Boolean
    get() = value != source

  fun instantMs(zone: ZoneId = ZoneId.systemDefault()): Long? {
    if (!edited) return sourceMs
    val offset = zone.rules.getValidOffsets(value).firstOrNull() ?: return null
    return value.toInstant(offset).toEpochMilli()
  }

  companion object {
    fun from(
      sourceMs: Long?,
      fallbackMs: Long,
      zone: ZoneId = ZoneId.systemDefault(),
    ): CronClock =
      CronClock(
        sourceMs = sourceMs,
        source =
          LocalDateTime
            .ofInstant(Instant.ofEpochMilli(sourceMs ?: fallbackMs), zone)
            .let { if (sourceMs == null) it.truncatedTo(ChronoUnit.MINUTES) else it },
      )
  }
}

internal fun cronIntervalEdit(
  everyMs: Long?,
  anchor: CronClock,
): GatewayCronScheduleEdit.Every {
  val unit = CronIntervalUnit.entries.last { everyMs == null || everyMs % it.ms == 0L }
  return GatewayCronScheduleEdit.Every(amount = everyMs?.let { (it / unit.ms).toString() }.orEmpty(), unit = unit, anchor = anchor)
}

internal val GatewayCronScheduleEdit.Every.everyMs: Long?
  get() =
    amount
      .trim()
      .toLongOrNull()
      ?.takeIf { it > 0L && it <= MAX_DATE_TIMESTAMP_MS / unit.ms }
      ?.let { it * unit.ms }

internal enum class CronEditField {
  Name,
  Instructions,
  Expression,
  Interval,
  Start,
  RunAt,
  WatchedCommand,
  Executable,
  CommandFolder,
}

internal fun GatewayCronJobEdit.invalidFields(
  commandFolderRequired: Boolean = false,
  nowMs: Long = System.currentTimeMillis(),
): Set<CronEditField> =
  buildSet {
    if (name.isBlank()) add(CronEditField.Name)
    when (schedule) {
      is GatewayCronScheduleEdit.At -> {
        val at = schedule.clock.instantMs()
        if (schedule.clock.edited && (at == null || at <= nowMs)) add(CronEditField.RunAt)
      }

      is GatewayCronScheduleEdit.Every -> {
        if (schedule.everyMs == null) add(CronEditField.Interval)
        if (schedule.anchor.edited && schedule.anchor.instantMs() == null) add(CronEditField.Start)
      }

      is GatewayCronScheduleEdit.Cron -> {
        if (schedule.expression.isBlank()) add(CronEditField.Expression)
      }

      is GatewayCronScheduleEdit.OnExit -> {
        if (schedule.command.isBlank()) add(CronEditField.WatchedCommand)
      }
    }
    when (payload) {
      is GatewayCronPayloadEdit.SystemEvent -> {
        if (payload.text.isBlank()) add(CronEditField.Instructions)
      }

      is GatewayCronPayloadEdit.AgentTurn -> {
        if (payload.message.isBlank()) add(CronEditField.Instructions)
      }

      is GatewayCronPayloadEdit.Command -> {
        if (payload.executable.isBlank()) add(CronEditField.Executable)
        if (commandFolderRequired && payload.cwd.isBlank()) add(CronEditField.CommandFolder)
      }

      is GatewayCronPayloadEdit.ReadOnlyScript -> {}
    }
  }

internal data class CronParkedDraft(
  val baseline: GatewayCronJobEdit,
  val edit: GatewayCronJobEdit,
)

internal data class CronEditorDraftState(
  val baseline: GatewayCronJobEdit,
  val edit: GatewayCronJobEdit,
  val savePending: Boolean = false,
  val saveSucceeded: Boolean = false,
  val hasIncomingConflict: Boolean = false,
  val parked: CronParkedDraft? = null,
) {
  val isDirty: Boolean
    get() = edit != baseline

  val requiresResolution: Boolean
    get() = isDirty || hasIncomingConflict || parked != null

  fun withEdit(value: GatewayCronJobEdit): CronEditorDraftState = copy(edit = value)

  fun saveStarted(): CronEditorDraftState = copy(savePending = true, saveSucceeded = false)

  fun saveAborted(): CronEditorDraftState = copy(savePending = false, saveSucceeded = false)

  fun showGatewayVersion(job: GatewayCronJobDetail): CronEditorDraftState = from(job).copy(parked = CronParkedDraft(baseline, edit))

  fun restoreParked(): CronEditorDraftState = parked?.let { CronEditorDraftState(baseline = it.baseline, edit = it.edit, hasIncomingConflict = true) } ?: this

  fun observeSaveNotice(kind: GatewayCronNoticeKind): CronEditorDraftState {
    if (!savePending) return this
    return if (kind == GatewayCronNoticeKind.Success) {
      copy(saveSucceeded = true)
    } else {
      copy(savePending = false, saveSucceeded = false)
    }
  }

  fun observeJob(job: GatewayCronJobDetail): CronEditorDraftState {
    val incoming = job.toCronJobEdit()
    if (incoming != edit) {
      if (incoming == baseline) return copy(hasIncomingConflict = false)
      if (isDirty && !saveSucceeded) return copy(hasIncomingConflict = true)
    }
    return CronEditorDraftState(baseline = incoming, edit = incoming, parked = parked.takeIf { !saveSucceeded })
  }

  companion object {
    fun from(job: GatewayCronJobDetail): CronEditorDraftState {
      val edit = job.toCronJobEdit()
      return CronEditorDraftState(baseline = edit, edit = edit)
    }
  }
}

internal fun CronEditorDraftState.reconcileRestoredAction(
  isConnected: Boolean,
  jobId: String,
  actionState: GatewayCronActionState,
): CronEditorDraftState {
  if (!savePending) return this
  val retainedSaveState =
    when (actionState) {
      is GatewayCronActionState.Running -> actionState.id == jobId && actionState.action == GatewayCronAction.Save
      is GatewayCronActionState.Notice -> actionState.id == jobId
      GatewayCronActionState.Idle -> false
    }
  return if (isConnected && retainedSaveState) this else saveAborted()
}
