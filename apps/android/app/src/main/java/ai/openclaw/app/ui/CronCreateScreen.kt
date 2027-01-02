package ai.openclaw.app.ui

import ai.openclaw.app.CronNewJob
import ai.openclaw.app.CronNewJobField
import ai.openclaw.app.CronRepeat
import ai.openclaw.app.GatewayCronActionState
import ai.openclaw.app.NEW_CRON_JOB_ID
import ai.openclaw.app.R
import ai.openclaw.app.cronExpressionLabel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.invalidFields
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.TextStyle
import java.util.Locale

private val newJobSaver =
  listSaver<CronNewJob, String>(
    save = { job ->
      listOf(job.instructions, job.name, job.address ?: "", (job.address != null).toString(), job.repeat.name, job.date.toString(), job.time.toString(), job.weekday.name, job.sessionTarget, job.draftId)
    },
    restore = { saved ->
      CronNewJob(
        instructions = saved[0],
        name = saved[1],
        address = saved[2].takeIf { saved[3].toBoolean() },
        repeat = CronRepeat.valueOf(saved[4]),
        date = LocalDate.parse(saved[5]),
        time = LocalTime.parse(saved[6]),
        weekday = DayOfWeek.valueOf(saved[7]),
        sessionTarget = saved[8],
        draftId = saved[9],
      )
    },
  )

@Composable
internal fun CronCreateScreen(
  initial: CronNewJob,
  agentName: String,
  actionState: GatewayCronActionState,
  connected: Boolean,
  canCreate: Boolean,
  onCreate: (CronNewJob) -> Unit,
  onReconnect: () -> Unit,
  onBack: () -> Unit,
) {
  var job by rememberSaveable(stateSaver = newJobSaver) { mutableStateOf(initial) }
  var confirmDiscard by rememberSaveable { mutableStateOf(false) }
  var edited by rememberSaveable { mutableStateOf(false) }
  val creating = (actionState as? GatewayCronActionState.Running)?.id == NEW_CRON_JOB_ID
  val notice = (actionState as? GatewayCronActionState.Notice)?.takeIf { it.id == NEW_CRON_JOB_ID }
  var invalid by remember(job) { mutableStateOf(job.invalidFields()) }

  fun change(value: CronNewJob) {
    job = value
    edited = true
  }

  fun goBack() {
    if (edited) confirmDiscard = true else onBack()
  }
  BackHandler(onBack = ::goBack)

  if (confirmDiscard) {
    WorkDialog(
      title = nativeString("Discard changes?"),
      text = nativeString("Your edits won’t be saved."),
      dismissLabel = nativeString("Keep editing"),
      onDismiss = { confirmDiscard = false },
      confirmLabel = nativeString("Discard"),
      onConfirm = onBack,
    )
  }

  WorkPage(
    title = nativeString("New automation"),
    onNavigate = ::goBack,
    footer = {
      CronEditorActions(
        label = nativeString("Create"),
        enabled = connected && canCreate && invalid.isEmpty() && actionState !is GatewayCronActionState.Running,
        loading = creating,
        onCommit = {
          invalid = job.invalidFields()
          if (invalid.isEmpty()) onCreate(job)
        },
      )
    },
  ) {
    if (!connected) item { CronEditorStrip(nativeString("Offline"), R.drawable.ic_symbol_cloud_off, nativeString("Retry"), onReconnect) }
    val problem = if (connected && !canCreate) nativeString("Creating automations needs admin access to this Gateway.") else notice?.message?.resolveNativeText()
    if (problem != null) {
      item {
        ClawStatusStrip(
          text = problem,
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error_outline),
          status = ClawStatus.Danger,
        )
      }
    }
    item {
      WorkPair(
        first = {
          WorkFieldGroup {
            WorkField(
              label = nativeString("Instructions"),
              value = job.instructions,
              onValueChange = { change(job.copy(instructions = it)) },
              placeholder = nativeString("What should \${agent} do?", agentName),
              enabled = !creating,
              minLines = 3,
            )
            job.address?.let { address ->
              WorkField(
                label = nativeString("Page address"),
                value = address,
                onValueChange = { change(job.copy(address = it)) },
                placeholder = "https://…",
                enabled = !creating,
                error = if (address.isNotEmpty() && CronNewJobField.Address in invalid) nativeString("Enter a page address starting with https:// or http://.") else null,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
              )
            }
            WorkField(
              label = nativeString("Name (optional)"),
              value = job.name,
              onValueChange = { change(job.copy(name = it)) },
              enabled = !creating,
            )
          }
        },
        second = {
          WorkSectionLabel(nativeString("Schedule"))
          CronRepeatFields(job, invalid, !creating, ::change)
          WorkDivider()
          WorkPicker(
            label = nativeString("Run in"),
            options = listOf("isolated", "main"),
            selected = job.sessionTarget,
            onSelect = { change(job.copy(sessionTarget = it)) },
            enabled = !creating,
            optionLabel = ::cronSessionTargetLabel,
          )
        },
      )
    }
  }
}

@Composable
private fun CronRepeatFields(
  job: CronNewJob,
  invalid: Set<CronNewJobField>,
  enabled: Boolean,
  onChange: (CronNewJob) -> Unit,
) {
  WorkPicker(
    label = nativeString("Repeat"),
    options = CronRepeat.entries,
    selected = job.repeat,
    onSelect = { onChange(job.copy(repeat = it)) },
    enabled = enabled,
    optionLabel = ::cronRepeatLabel,
  )
  if (job.repeat == CronRepeat.Weekly) {
    WorkPicker(
      label = nativeString("Day"),
      options = listOf(DayOfWeek.SUNDAY) + DayOfWeek.entries.minus(DayOfWeek.SUNDAY),
      selected = job.weekday,
      onSelect = { onChange(job.copy(weekday = it)) },
      enabled = enabled,
      optionLabel = { it.getDisplayName(TextStyle.FULL_STANDALONE, Locale.getDefault()) },
    )
  }
  if (job.repeat == CronRepeat.Hourly) return
  if (job.repeat == CronRepeat.Once) {
    WorkClockFields(
      date = job.date,
      time = job.time,
      dateLabel = nativeString("Date"),
      timeLabel = nativeString("Time"),
      error = if (CronNewJobField.RunAt in invalid) nativeString("Choose a future date and time.") else null,
      enabled = enabled,
      earliest = LocalDate.now(),
      onChange = { date, time -> onChange(job.copy(date = date, time = time)) },
    )
  } else {
    WorkFieldGroup {
      WorkTimeField(nativeString("Time"), job.time, { onChange(job.copy(time = it)) }, enabled = enabled)
    }
  }
  WorkRow(nativeString("Time zone"), value = cronZoneLabel(ZoneId.systemDefault().id))
}

internal fun cronRepeatLabel(repeat: CronRepeat): String =
  when (repeat) {
    CronRepeat.Once -> nativeString("Once")
    CronRepeat.Hourly -> nativeString("Hourly")
    CronRepeat.Daily -> nativeString("Daily")
    CronRepeat.Weekdays -> nativeString("Weekdays")
    CronRepeat.Weekly -> nativeString("Weekly")
  }

internal fun cronRepeatSummary(job: CronNewJob): String = job.expression?.let { cronExpressionLabel(it).resolveNativeText() } ?: cronRepeatLabel(job.repeat)
