package ai.openclaw.app.ui

import ai.openclaw.app.CronEditField
import ai.openclaw.app.CronEditorDraftState
import ai.openclaw.app.GatewayCronAction
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobEdit
import ai.openclaw.app.GatewayCronNoticeKind
import ai.openclaw.app.GatewayCronPayloadEdit
import ai.openclaw.app.GatewayCronScheduleEdit
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatThinkingLevelOption
import ai.openclaw.app.cronExpressionLabel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.invalidFields
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.chat.chatThinkingOptionLabel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.time.ZoneId

private const val NO_STAGGER = "0"

private enum class CronEditorDialog {
  Discard,
  Revert,
  Delete,
}

@Composable
internal fun CronEditorScreen(
  job: GatewayCronJobDetail,
  draft: CronEditorDraftState,
  onDraftChange: (CronEditorDraftState) -> Unit,
  actionState: GatewayCronActionState,
  models: List<GatewayModelSummary>,
  connected: Boolean,
  canEdit: Boolean,
  gatewayName: String?,
  onSave: (GatewayCronJobEdit) -> Unit,
  onReconnect: () -> Unit,
  onDelete: () -> Unit,
  onBack: () -> Unit,
) {
  val edit = draft.edit
  val busy = actionState is GatewayCronActionState.Running || draft.savePending
  val editable = canEdit && !busy
  val folderRequired = job.payloadCommandCwd != null
  var invalid by remember(edit, folderRequired) { mutableStateOf(edit.invalidFields(folderRequired)) }
  val canSave = connected && editable && invalid.isEmpty() && !draft.hasIncomingConflict
  val notice = (actionState as? GatewayCronActionState.Notice)?.takeIf { it.id == job.id && it.kind == GatewayCronNoticeKind.Error }
  var dialog by rememberSaveable(job.id) { mutableStateOf<CronEditorDialog?>(null) }
  var customSchedule by rememberSaveable(job.id) { mutableStateOf(false) }
  var advancedOpen by rememberSaveable(job.id) { mutableStateOf(false) }

  fun change(value: GatewayCronJobEdit) = onDraftChange(draft.withEdit(value))

  fun save() {
    invalid = edit.invalidFields(folderRequired)
    if (invalid.isNotEmpty()) return
    when {
      draft.isDirty -> {
        onDraftChange(draft.saveStarted())
        onSave(edit)
      }

      draft.requiresResolution -> {
        dialog = CronEditorDialog.Discard
      }

      else -> {
        onBack()
      }
    }
  }

  fun goBack() {
    when {
      customSchedule -> customSchedule = false
      draft.requiresResolution -> dialog = CronEditorDialog.Discard
      else -> onBack()
    }
  }
  BackHandler(onBack = { goBack() })

  CronEditorDialogs(
    job = job,
    dialog = dialog,
    onDismiss = { dialog = null },
    onDiscard = {
      dialog = null
      onDraftChange(CronEditorDraftState.from(job))
      onBack()
    },
    onRevert = {
      dialog = null
      onDraftChange(CronEditorDraftState.from(job))
    },
    onDelete = {
      dialog = null
      onDelete()
    },
  )

  WorkPage(
    title = nativeString("Edit automation"),
    onNavigate = { goBack() },
    footer = {
      CronEditorActions(
        label = nativeString("Save"),
        enabled = canSave,
        loading = draft.savePending,
        onRevert = { dialog = CronEditorDialog.Revert }.takeIf { !draft.hasIncomingConflict },
        onCommit = { save() },
      )
    },
  ) {
    if (!connected) item { CronEditorStrip(nativeString("Offline"), R.drawable.ic_symbol_cloud_off, nativeString("Retry"), onReconnect) }
    if (draft.hasIncomingConflict) {
      item {
        CronEditorStrip(
          text = nativeString("\${gateway} changed this automation. Reload shows its version. Go back to recover your draft.", gatewayName ?: nativeString("Gateway")),
          icon = R.drawable.ic_symbol_sync_problem,
          status = ClawStatus.Danger,
          actionLabel = nativeString("Reload"),
          onAction = { onDraftChange(draft.showGatewayVersion(job)) },
        )
      }
    } else if (draft.parked != null && !draft.isDirty) {
      item {
        CronEditorStrip(
          text = nativeString("Showing the gateway version."),
          icon = R.drawable.ic_symbol_info,
          actionLabel = nativeString("Back to draft"),
          onAction = { onDraftChange(draft.restoreParked()) },
        )
      }
    } else if (notice != null) {
      item {
        val saveFailed = notice.action == GatewayCronAction.Save
        val reason = notice.message.resolveNativeText()
        CronEditorStrip(
          text = if (saveFailed) nativeString("Couldn’t save automation. \${reason}", reason) else reason,
          icon = R.drawable.ic_symbol_error_outline,
          actionLabel = nativeString("Retry").takeIf { saveFailed && canSave },
          onAction = { save() },
          status = ClawStatus.Danger,
        )
      }
    }
    item {
      val cron = edit.schedule as? GatewayCronScheduleEdit.Cron
      val advanced: @Composable () -> Unit = {
        WorkDisclosure(nativeString("Advanced"), advancedOpen, { advancedOpen = !advancedOpen }) {
          if (cron != null && !customSchedule) CronEnabledRow(edit, editable, { change(it) })
          CronDestinationFields(edit, editable, { change(it) })
          if (cron != null && !customSchedule) CronModelFields(edit, models, editable, { change(it) })
        }
        ClawTextButton(
          nativeString("Delete automation"),
          { dialog = CronEditorDialog.Delete },
          Modifier.padding(top = 8.dp),
          enabled = connected && editable && !draft.requiresResolution,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
          color = ClawTheme.colors.danger,
        )
      }
      if (cron != null && !customSchedule) {
        WorkPair(
          first = {
            WorkFieldGroup {
              CronNameField(edit, invalid, editable, { change(it) })
              CronPromptField(edit, invalid, editable, { change(it) })
            }
            CronTaskFields(edit, job, invalid, editable, { change(it) })
          },
          second = {
            WorkSectionLabel(nativeString("Schedule"))
            WorkRow(
              title = cronExpressionLabel(cron.expression).resolveNativeText(),
              detail = cron.timezone.ifBlank { nativeString("Gateway time zone") },
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
              trailing = { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_edit), contentDescription = nativeString("Edit schedule"), modifier = Modifier.size(19.dp), tint = ClawTheme.colors.textMuted) },
              onClick = { customSchedule = true },
            )
            WorkDivider()
            CronRunInPicker(edit, job.sessionTarget, editable, { change(it) })
            advanced()
          },
        )
      } else {
        Column {
          WorkFieldGroup { CronNameField(edit, invalid, editable, { change(it) }) }
          CronEnabledRow(edit, editable, { change(it) })
          CronScheduleSection(edit, invalid, editable, { change(it) })
          if (edit.payload is GatewayCronPayloadEdit.SystemEvent || edit.payload is GatewayCronPayloadEdit.AgentTurn) {
            WorkFieldGroup { CronPromptField(edit, invalid, editable, { change(it) }) }
          }
          CronTaskFields(edit, job, invalid, editable, { change(it) })
          CronModelFields(edit, models, editable, { change(it) })
          advanced()
        }
      }
    }
  }
}

@Composable
private fun CronEditorDialogs(
  job: GatewayCronJobDetail,
  dialog: CronEditorDialog?,
  onDismiss: () -> Unit,
  onDiscard: () -> Unit,
  onRevert: () -> Unit,
  onDelete: () -> Unit,
) {
  when (dialog) {
    CronEditorDialog.Discard -> {
      WorkDialog(
        title = nativeString("Discard changes?"),
        text = nativeString("Your edits won’t be saved."),
        dismissLabel = nativeString("Keep editing"),
        onDismiss = onDismiss,
        confirmLabel = nativeString("Discard"),
        onConfirm = onDiscard,
      )
    }

    CronEditorDialog.Revert -> {
      WorkDialog(
        title = nativeString("Revert changes?"),
        text = nativeString("This restores the original values for this automation."),
        dismissLabel = nativeString("Keep editing"),
        onDismiss = onDismiss,
        confirmLabel = nativeString("Revert"),
        onConfirm = onRevert,
      )
    }

    CronEditorDialog.Delete -> {
      WorkDialog(
        title = nativeString("Delete \${name}?", job.name),
        text = nativeString("This permanently removes the automation and its schedule from the gateway."),
        dismissLabel = nativeString("Cancel"),
        onDismiss = onDismiss,
        detail = job.id,
        confirmLabel = nativeString("Delete"),
        onConfirm = onDelete,
      )
    }

    null -> {}
  }
}

@Composable
internal fun CronEditorStrip(
  text: String,
  icon: Int,
  actionLabel: String?,
  onAction: () -> Unit,
  status: ClawStatus = ClawStatus.Neutral,
) {
  ClawStatusStrip(
    text = text,
    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
    icon = ImageVector.vectorResource(icon),
    status = status,
    actionLabel = actionLabel,
    onAction = onAction,
  )
}

@Composable
internal fun CronEditorActions(
  label: String,
  enabled: Boolean,
  loading: Boolean,
  onCommit: () -> Unit,
  onRevert: (() -> Unit)? = null,
) {
  Row(
    Modifier.widthIn(max = 780.dp).fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    onRevert?.let { ClawTextButton(nativeString("Revert"), it, enabled = !loading) }
    WorkCommitButton(label, enabled = enabled, loading = loading, onClick = onCommit)
  }
}

@Composable
private fun CronNameField(
  edit: GatewayCronJobEdit,
  invalid: Set<CronEditField>,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  WorkField(
    label = nativeString("Name"),
    value = edit.name,
    onValueChange = { onChange(edit.copy(name = it)) },
    enabled = enabled,
    error = requiredError(CronEditField.Name, invalid),
  )
}

@Composable
private fun CronEnabledRow(
  edit: GatewayCronJobEdit,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  WorkSwitchRow(nativeString("Enabled"), edit.enabled, { onChange(edit.copy(enabled = it)) }, enabled = enabled)
}

@Composable
private fun requiredError(
  field: CronEditField,
  invalid: Set<CronEditField>,
): String? = if (field in invalid) nativeString("Enter a value.") else null

@Composable
private fun CronScheduleSection(
  edit: GatewayCronJobEdit,
  invalid: Set<CronEditField>,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  when (val schedule = edit.schedule) {
    is GatewayCronScheduleEdit.At -> {
      WorkSwitchRow(nativeString("Delete after run"), edit.deleteAfterRun, { onChange(edit.copy(deleteAfterRun = it)) }, enabled = enabled)
      WorkSectionLabel(nativeString("Run once"), bottom = 0.dp)
      CronOnceFields(schedule.clock, CronEditField.RunAt in invalid, enabled) { onChange(edit.copy(schedule = schedule.copy(clock = it))) }
      WorkRow(nativeString("Time zone"), value = cronZoneLabel(ZoneId.systemDefault().id))
    }

    is GatewayCronScheduleEdit.Every -> {
      CronIntervalFields(schedule, invalid, enabled) { onChange(edit.copy(schedule = it)) }
    }

    is GatewayCronScheduleEdit.Cron -> {
      WorkSectionLabel(nativeString("Schedule"))
      WorkFieldGroup(top = 4.dp) {
        WorkField(
          label = nativeString("Expression"),
          value = schedule.expression,
          onValueChange = { onChange(edit.copy(schedule = schedule.copy(expression = it))) },
          enabled = enabled,
          error = requiredError(CronEditField.Expression, invalid),
        )
        WorkField(
          label = nativeString("Time zone"),
          value = schedule.timezone,
          onValueChange = { onChange(edit.copy(schedule = schedule.copy(timezone = it))) },
          placeholder = nativeString("Gateway time zone"),
          enabled = enabled,
        )
        WorkField(
          label = nativeString("Stagger (ms)"),
          value = schedule.staggerMs,
          onValueChange = { value -> onChange(edit.copy(schedule = schedule.copy(staggerMs = value.filter(Char::isDigit)))) },
          placeholder = NO_STAGGER,
          enabled = enabled,
          keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        )
      }
    }

    is GatewayCronScheduleEdit.OnExit -> {
      WorkSectionLabel(nativeString("On command exit"))
      WorkFieldGroup(top = 4.dp) {
        WorkField(
          label = nativeString("Command"),
          value = schedule.command,
          onValueChange = { onChange(edit.copy(schedule = schedule.copy(command = it))) },
          enabled = enabled,
          error = requiredError(CronEditField.WatchedCommand, invalid),
        )
        WorkField(
          label = nativeString("Working directory"),
          value = schedule.cwd,
          onValueChange = { onChange(edit.copy(schedule = schedule.copy(cwd = it))) },
          placeholder = nativeString("Optional"),
          enabled = enabled,
        )
      }
    }
  }
}

@Composable
private fun CronPromptField(
  edit: GatewayCronJobEdit,
  invalid: Set<CronEditField>,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  when (val payload = edit.payload) {
    is GatewayCronPayloadEdit.SystemEvent -> {
      WorkField(
        label = nativeString("System event"),
        value = payload.text,
        onValueChange = { onChange(edit.copy(payload = payload.copy(text = it))) },
        enabled = enabled,
        error = requiredError(CronEditField.Instructions, invalid),
        minLines = 3,
      )
    }

    is GatewayCronPayloadEdit.AgentTurn -> {
      WorkField(
        label = nativeString("Instructions"),
        value = payload.message,
        onValueChange = { onChange(edit.copy(payload = payload.copy(message = it))) },
        enabled = enabled,
        error = requiredError(CronEditField.Instructions, invalid),
        minLines = 3,
      )
    }

    is GatewayCronPayloadEdit.Command, is GatewayCronPayloadEdit.ReadOnlyScript -> {}
  }
}

@Composable
private fun CronTaskFields(
  edit: GatewayCronJobEdit,
  job: GatewayCronJobDetail,
  invalid: Set<CronEditField>,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  when (val payload = edit.payload) {
    is GatewayCronPayloadEdit.Command -> {
      WorkSectionLabel(if (edit.schedule is GatewayCronScheduleEdit.OnExit) nativeString("Run after exit") else nativeString("Command"), top = 10.dp)
      WorkFieldGroup(top = 4.dp) {
        WorkField(
          label = nativeString("Executable"),
          value = payload.executable,
          onValueChange = { onChange(edit.copy(payload = payload.copy(executable = it))) },
          enabled = enabled,
          error = requiredError(CronEditField.Executable, invalid),
        )
      }
      payload.arguments.forEachIndexed { index, argument ->
        Row(verticalAlignment = Alignment.CenterVertically) {
          WorkField(
            label = nativeString("Argument \${number}", index + 1),
            value = argument,
            onValueChange = { value -> onChange(edit.copy(payload = payload.copy(arguments = payload.arguments.toMutableList().also { it[index] = value }))) },
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp, vertical = 10.dp),
            enabled = enabled,
          )
          ClawPlainIconButton(
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_remove_circle_outline),
            contentDescription = nativeString("Remove argument \${number}", index + 1),
            onClick = { onChange(edit.copy(payload = payload.copy(arguments = payload.arguments.filterIndexed { position, _ -> position != index }))) },
            enabled = enabled,
          )
        }
      }
      ClawTextButton(
        nativeString("Add argument"),
        { onChange(edit.copy(payload = payload.copy(arguments = payload.arguments + ""))) },
        enabled = enabled,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_add),
      )
      WorkFieldGroup {
        WorkField(
          label = nativeString("Command working directory"),
          value = payload.cwd,
          onValueChange = { onChange(edit.copy(payload = payload.copy(cwd = it))) },
          placeholder = nativeString("Optional"),
          enabled = enabled,
          error = requiredError(CronEditField.CommandFolder, invalid),
        )
      }
      if (job.payloadCommandCwd != null) WorkNote(nativeString("This directory can change but can’t be cleared."))
    }

    is GatewayCronPayloadEdit.ReadOnlyScript -> {
      WorkFieldGroup { WorkField(label = nativeString("Script · Read only"), value = payload.script, onValueChange = {}, readOnly = true, minLines = 2) }
      WorkNote(nativeString("Use the CLI to edit this script."))
    }

    is GatewayCronPayloadEdit.SystemEvent, is GatewayCronPayloadEdit.AgentTurn -> {}
  }
}

@Composable
private fun CronRunInPicker(
  edit: GatewayCronJobEdit,
  originalTarget: String,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  WorkPicker(
    label = nativeString("Run in"),
    options = if (edit.payload is GatewayCronPayloadEdit.AgentTurn) listOf(edit.sessionTarget, originalTarget, "main").distinct() else listOf(edit.sessionTarget),
    selected = edit.sessionTarget,
    onSelect = { onChange(edit.copy(sessionTarget = it)) },
    enabled = enabled,
    optionLabel = ::cronSessionTargetLabel,
  )
}

@Composable
private fun CronDestinationFields(
  edit: GatewayCronJobEdit,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  WorkFieldGroup {
    WorkField(
      label = nativeString("Description"),
      value = edit.description,
      onValueChange = { onChange(edit.copy(description = it)) },
      placeholder = nativeString("Optional"),
      enabled = enabled,
    )
    WorkField(
      label = nativeString("Session target"),
      value = edit.sessionTarget,
      onValueChange = { onChange(edit.copy(sessionTarget = it)) },
      enabled = enabled,
    )
  }
  WorkPicker(
    label = nativeString("Wake"),
    options = listOf("now", "next-heartbeat"),
    selected = edit.wakeMode,
    onSelect = { onChange(edit.copy(wakeMode = it)) },
    enabled = enabled,
    optionLabel = ::cronWakeModeLabel,
  )
}

@Composable
private fun CronModelFields(
  edit: GatewayCronJobEdit,
  models: List<GatewayModelSummary>,
  enabled: Boolean,
  onChange: (GatewayCronJobEdit) -> Unit,
) {
  val payload = edit.payload as? GatewayCronPayloadEdit.AgentTurn ?: return
  val names = models.associate { it.providerQualifiedRef() to it.name }
  val thinkingLevels =
    models
      .firstOrNull { it.providerQualifiedRef() == payload.model }
      ?.thinkingLevels
      ?.takeIf { it.isNotEmpty() }
      ?: defaultThinkingLevels
  WorkPicker(
    label = nativeString("Model"),
    options = (listOf("", payload.model) + names.keys).distinct(),
    selected = payload.model,
    onSelect = { onChange(edit.copy(payload = payload.copy(model = it))) },
    enabled = enabled,
    optionLabel = { id -> if (id.isEmpty()) nativeString("Agent default") else names[id] ?: id },
  )
  WorkPicker(
    label = nativeString("Thinking"),
    options = (listOf("", payload.thinking) + thinkingLevels.map { it.id }).distinct(),
    selected = payload.thinking,
    onSelect = { onChange(edit.copy(payload = payload.copy(thinking = it))) },
    enabled = enabled,
    optionLabel = { level ->
      if (level.isEmpty()) {
        nativeString("Agent default")
      } else {
        chatThinkingOptionLabel(thinkingLevels.firstOrNull { it.id == level } ?: ChatThinkingLevelOption(level, level))
      }
    },
  )
}

private val defaultThinkingLevels = listOf("off", "minimal", "low", "medium", "high").map { ChatThinkingLevelOption(it, it) }
