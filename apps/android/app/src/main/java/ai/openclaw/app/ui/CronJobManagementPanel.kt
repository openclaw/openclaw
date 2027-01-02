package ai.openclaw.app.ui

import ai.openclaw.app.CronEditorDraftState
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.GatewayCronJobEdit
import ai.openclaw.app.GatewayCronPayloadEdit
import ai.openclaw.app.GatewayCronScheduleEdit
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Save
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun CronJobEditPage(
  job: GatewayCronJobDetail,
  draft: CronEditorDraftState,
  onDraftChange: (CronEditorDraftState) -> Unit,
  actionState: GatewayCronActionState,
  enabled: Boolean,
  onSave: (GatewayCronJobEdit) -> Unit,
  onDelete: () -> Unit,
  onBack: () -> Unit,
) {
  val busy = actionState is GatewayCronActionState.Running
  var confirmDelete by remember(job.id) { mutableStateOf(false) }

  if (confirmDelete) {
    AppConfirmationDialog(
      title = nativeString("Delete automation?"),
      confirmLabel = nativeString("Delete"),
      onConfirm = {
        confirmDelete = false
        onDelete()
      },
      onDismiss = { confirmDelete = false },
      destructive = true,
      text = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(job.name)
          Text(job.id)
          Text(nativeString("This permanently removes the automation and its schedule from the gateway."))
        }
      },
    )
  }

  WorkPage(title = nativeString("Edit automation"), onNavigate = onBack) {
    item {
      Column(Modifier.padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (draft.hasIncomingConflict) {
          SettingsMessagePanel(
            text = nativeString("This automation changed while you were editing. Revert to the latest gateway version before saving."),
            color = ClawTheme.colors.warning,
          )
        }
        CronEditorPanel(
          job = job,
          draft = draft,
          onDraftChange = onDraftChange,
          enabled = enabled && !busy && !draft.savePending && !draft.saveSucceeded,
          canRevert = !busy && !draft.savePending && !draft.saveSucceeded,
          busy = busy,
          onSave = onSave,
        )
        ClawTextButton(
          text = nativeString("Delete automation"),
          onClick = { confirmDelete = true },
          enabled = enabled && !busy && !draft.requiresResolution,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_delete),
          color = ClawTheme.colors.danger,
        )
      }
    }
  }
}

@Composable
private fun CronEditorPanel(
  job: GatewayCronJobDetail,
  draft: CronEditorDraftState,
  onDraftChange: (CronEditorDraftState) -> Unit,
  enabled: Boolean,
  canRevert: Boolean,
  busy: Boolean,
  onSave: (GatewayCronJobEdit) -> Unit,
) {
  val edit = draft.edit
  ClawPanel(verticalArrangement = Arrangement.spacedBy(9.dp)) {
    CronPanelHeading(title = nativeString("Edit Automation"), icon = Icons.Default.Edit)
    CronSwitchRow(
      title = nativeString("Enabled"),
      subtitle = nativeString("Allow the scheduler to run this automation."),
      checked = edit.enabled,
      onCheckedChange = { onDraftChange(draft.withEdit(edit.copy(enabled = it))) },
      enabled = enabled,
    )
    if (edit.schedule is GatewayCronScheduleEdit.At) {
      CronSwitchRow(
        title = nativeString("Delete after run"),
        subtitle = nativeString("Remove this automation after a successful one-shot run."),
        checked = edit.deleteAfterRun,
        onCheckedChange = { onDraftChange(draft.withEdit(edit.copy(deleteAfterRun = it))) },
        enabled = enabled,
      )
    }
    ClawTextField(
      value = edit.name,
      onValueChange = { onDraftChange(draft.withEdit(edit.copy(name = it))) },
      placeholder = nativeString("Automation name"),
      label = nativeString("Name"),
      enabled = enabled,
    )
    ClawTextField(
      value = edit.description,
      onValueChange = { onDraftChange(draft.withEdit(edit.copy(description = it))) },
      placeholder = nativeString("Optional description"),
      label = nativeString("Description"),
      enabled = enabled,
      minLines = 2,
    )
    CronScheduleEditor(
      schedule = edit.schedule,
      enabled = enabled,
      onChange = { onDraftChange(draft.withEdit(edit.withSchedule(it))) },
    )
    ClawTextField(
      value = edit.sessionTarget,
      onValueChange = { onDraftChange(draft.withEdit(edit.copy(sessionTarget = it))) },
      placeholder = nativeString("main, isolated, current, or session:<id>"),
      label = nativeString("Session target"),
      enabled = enabled,
    )
    val wakeModeOptions = cronWakeModeOptions()
    ClawSegmentedControl(
      options = wakeModeOptions.map(CronWakeModeOption::label),
      selected = cronWakeModeLabel(edit.wakeMode),
      onSelect = { selectedLabel ->
        wakeModeOptions
          .firstOrNull { it.label == selectedLabel }
          ?.let { onDraftChange(draft.withEdit(edit.copy(wakeMode = it.code))) }
      },
      modifier = Modifier.fillMaxWidth(),
      enabledOptions =
        if (enabled) {
          wakeModeOptions.mapTo(mutableSetOf(), CronWakeModeOption::label)
        } else {
          emptySet()
        },
    )
    CronPayloadEditor(
      payload = edit.payload,
      originalCommandCwd = job.payloadCommandCwd,
      enabled = enabled,
      onChange = { onDraftChange(draft.withEdit(edit.copy(payload = it))) },
    )
    ClawPrimaryButton(
      text = if (busy) nativeString("Working") else nativeString("Save Changes"),
      onClick = {
        onDraftChange(draft.saveStarted())
        onSave(edit)
      },
      modifier = Modifier.fillMaxWidth(),
      enabled = enabled && draft.isDirty && !draft.hasIncomingConflict,
      icon = Icons.Default.Save,
    )
    if (draft.requiresResolution) {
      ClawSecondaryButton(
        text = nativeString("Revert Changes"),
        onClick = { onDraftChange(CronEditorDraftState.from(job)) },
        modifier = Modifier.fillMaxWidth(),
        enabled = canRevert,
      )
    }
  }
}

@Composable
private fun CronSwitchRow(
  title: String,
  subtitle: String,
  checked: Boolean,
  onCheckedChange: (Boolean) -> Unit,
  enabled: Boolean,
) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(9.dp),
  ) {
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(text = title, style = ClawTheme.type.body, color = ClawTheme.colors.text)
      Text(
        text = subtitle,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
    }
    Switch(
      checked = checked,
      onCheckedChange = onCheckedChange,
      enabled = enabled,
      modifier = Modifier.semantics { contentDescription = title },
    )
  }
}

@Composable
private fun CronScheduleEditor(
  schedule: GatewayCronScheduleEdit,
  enabled: Boolean,
  onChange: (GatewayCronScheduleEdit) -> Unit,
) {
  Text(
    text = nativeString("Schedule · \${cronScheduleKindLabel(schedule)}", cronScheduleKindLabel(schedule)),
    style = ClawTheme.type.caption,
    color = ClawTheme.colors.textMuted,
  )
  when (schedule) {
    is GatewayCronScheduleEdit.At -> {
      ClawTextField(
        value = schedule.at,
        onValueChange = { onChange(schedule.copy(at = it)) },
        placeholder = nativeString("ISO time, e.g. 2026-07-09T09:30:00Z"),
        label = nativeString("Run at"),
        enabled = enabled,
      )
    }

    is GatewayCronScheduleEdit.Every -> {
      ClawTextField(
        value = schedule.everyMs,
        onValueChange = { onChange(schedule.copy(everyMs = it.filter(Char::isDigit))) },
        placeholder = nativeString("Milliseconds"),
        label = nativeString("Interval"),
        enabled = enabled,
      )
      ClawTextField(
        value = schedule.anchorMs,
        onValueChange = { onChange(schedule.copy(anchorMs = it.filter(Char::isDigit))) },
        placeholder = nativeString("Epoch milliseconds (optional)"),
        label = nativeString("Anchor"),
        enabled = enabled,
      )
    }

    is GatewayCronScheduleEdit.Cron -> {
      ClawTextField(
        value = schedule.expression,
        onValueChange = { onChange(schedule.copy(expression = it)) },
        placeholder = nativeString("Cron expression, e.g. 0 9 * * *"),
        label = nativeString("Expression"),
        enabled = enabled,
      )
      Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawTextField(
          value = schedule.timezone,
          onValueChange = { onChange(schedule.copy(timezone = it)) },
          placeholder = nativeString("e.g. America/New_York"),
          label = nativeString("Timezone"),
          enabled = enabled,
          modifier = Modifier.weight(1f),
        )
        ClawTextField(
          value = schedule.staggerMs,
          onValueChange = { onChange(schedule.copy(staggerMs = it.filter(Char::isDigit))) },
          placeholder = nativeString("0 = exact"),
          label = nativeString("Stagger ms"),
          enabled = enabled,
          modifier = Modifier.weight(1f),
        )
      }
    }

    is GatewayCronScheduleEdit.OnExit -> {
      ClawTextField(
        value = schedule.command,
        onValueChange = { onChange(schedule.copy(command = it)) },
        placeholder = nativeString("Command to watch"),
        label = nativeString("Command"),
        enabled = enabled,
      )
      ClawTextField(
        value = schedule.cwd,
        onValueChange = { onChange(schedule.copy(cwd = it)) },
        placeholder = nativeString("Optional path"),
        label = nativeString("Working directory"),
        enabled = enabled,
      )
    }
  }
}

@Composable
private fun CronPayloadEditor(
  payload: GatewayCronPayloadEdit,
  originalCommandCwd: String?,
  enabled: Boolean,
  onChange: (GatewayCronPayloadEdit) -> Unit,
) {
  Text(
    text = nativeString("Payload · \${cronPayloadKindLabel(payload)}", cronPayloadKindLabel(payload)),
    style = ClawTheme.type.caption,
    color = ClawTheme.colors.textMuted,
  )
  when (payload) {
    is GatewayCronPayloadEdit.SystemEvent -> {
      ClawTextField(
        value = payload.text,
        onValueChange = { onChange(payload.copy(text = it)) },
        placeholder = nativeString("System event text"),
        label = nativeString("Event text"),
        enabled = enabled,
        minLines = 3,
      )
    }

    is GatewayCronPayloadEdit.AgentTurn -> {
      ClawTextField(
        value = payload.message,
        onValueChange = { onChange(payload.copy(message = it)) },
        placeholder = nativeString("Agent message"),
        label = nativeString("Message"),
        enabled = enabled,
        minLines = 3,
      )
      Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawTextField(
          value = payload.model,
          onValueChange = { onChange(payload.copy(model = it)) },
          placeholder = nativeString("Optional override"),
          label = nativeString("Model"),
          enabled = enabled,
          modifier = Modifier.weight(1f),
        )
        ClawTextField(
          value = payload.thinking,
          onValueChange = { onChange(payload.copy(thinking = it)) },
          placeholder = nativeString("Optional override"),
          label = nativeString("Thinking"),
          enabled = enabled,
          modifier = Modifier.weight(1f),
        )
      }
    }

    is GatewayCronPayloadEdit.Command -> {
      val commandCwdCanBeCleared = originalCommandCwd == null
      ClawTextField(
        value = payload.argvJson,
        onValueChange = { onChange(payload.copy(argvJson = it)) },
        placeholder = nativeString("Command argv JSON array"),
        label = nativeString("Arguments"),
        enabled = enabled,
        minLines = 2,
      )
      ClawTextField(
        value = payload.cwd,
        onValueChange = { value ->
          if (commandCwdCanBeCleared || value.isNotBlank()) {
            onChange(payload.copy(cwd = value))
          }
        },
        placeholder = nativeString("Optional path"),
        label =
          if (commandCwdCanBeCleared) {
            nativeString("Command working directory")
          } else {
            nativeString("Command working directory · cannot clear")
          },
        enabled = enabled,
      )
      if (!commandCwdCanBeCleared) {
        Text(
          text = nativeString("The gateway can change this path but cannot clear an existing path."),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
    }

    is GatewayCronPayloadEdit.ReadOnlyScript -> {
      ClawTextField(
        value = payload.script,
        onValueChange = {},
        placeholder = nativeString("Script"),
        label = nativeString("Script · read-only"),
        enabled = false,
        minLines = 4,
      )
      Text(
        text = nativeString("Script payloads are preserved unchanged. Use the CLI to edit this script."),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun CronPanelHeading(
  title: String,
  icon: ImageVector,
  modifier: Modifier = Modifier,
  action: (@Composable () -> Unit)? = null,
) {
  Row(
    modifier = modifier,
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(17.dp), tint = ClawTheme.colors.text)
    Text(
      text = title,
      style = ClawTheme.type.section,
      color = ClawTheme.colors.text,
      modifier = if (action == null) Modifier else Modifier.weight(1f),
    )
    action?.invoke()
  }
}

private fun cronScheduleKindLabel(schedule: GatewayCronScheduleEdit): String =
  when (schedule) {
    is GatewayCronScheduleEdit.At -> nativeString("One time")
    is GatewayCronScheduleEdit.Every -> nativeString("Interval")
    is GatewayCronScheduleEdit.Cron -> nativeString("Cron")
    is GatewayCronScheduleEdit.OnExit -> nativeString("On command exit")
  }

private fun cronPayloadKindLabel(payload: GatewayCronPayloadEdit): String =
  when (payload) {
    is GatewayCronPayloadEdit.SystemEvent -> nativeString("System event")
    is GatewayCronPayloadEdit.AgentTurn -> nativeString("Agent turn")
    is GatewayCronPayloadEdit.Command -> nativeString("Command")
    is GatewayCronPayloadEdit.ReadOnlyScript -> nativeString("Script · read-only")
  }

internal data class CronWakeModeOption(
  val code: String,
  val label: String,
)

internal fun cronWakeModeOptions(): List<CronWakeModeOption> =
  listOf(
    CronWakeModeOption(code = "next-heartbeat", label = nativeString("Next heartbeat")),
    CronWakeModeOption(code = "now", label = nativeString("Now")),
  )

internal fun cronWakeModeLabel(code: String): String = cronWakeModeOptions().firstOrNull { it.code == code }?.label ?: code

internal fun cronDeliveryStatusLabel(status: String): String =
  when (status.lowercase()) {
    "delivered" -> nativeString("Delivered")
    "not-delivered" -> nativeString("Not delivered")
    "unknown" -> nativeString("Unknown")
    "not-requested" -> nativeString("Not requested")
    else -> status
  }
