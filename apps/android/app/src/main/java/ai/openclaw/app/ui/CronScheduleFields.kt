package ai.openclaw.app.ui

import ai.openclaw.app.CronClock
import ai.openclaw.app.CronEditField
import ai.openclaw.app.CronIntervalUnit
import ai.openclaw.app.GatewayCronScheduleEdit
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

@Composable
internal fun CronIntervalFields(
  schedule: GatewayCronScheduleEdit.Every,
  invalid: Set<CronEditField>,
  enabled: Boolean,
  onChange: (GatewayCronScheduleEdit.Every) -> Unit,
) {
  WorkSectionLabel(nativeString("Repeat"))
  WorkFieldGroup(top = 4.dp) {
    WorkField(
      label = nativeString("Every"),
      value = schedule.amount,
      onValueChange = { value -> onChange(schedule.copy(amount = value.filter(Char::isDigit))) },
      enabled = enabled,
      error = if (CronEditField.Interval in invalid) nativeString("Choose a valid interval.") else null,
      keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
    )
  }
  WorkPicker(
    label = nativeString("Unit"),
    options = CronIntervalUnit.entries.filter { it.ms >= CronIntervalUnit.Seconds.ms || it == schedule.unit },
    selected = schedule.unit,
    onSelect = { onChange(schedule.copy(unit = it)) },
    enabled = enabled,
    optionLabel = ::cronIntervalUnitLabel,
  )
  CronClockFields(
    clock = schedule.anchor,
    dateLabel = nativeString("Start date"),
    timeLabel = nativeString("Start time"),
    error = if (CronEditField.Start in invalid) nativeString("Choose a valid start time.") else null,
    enabled = enabled,
    onChange = { onChange(schedule.copy(anchor = it)) },
  )
  WorkRow(nativeString("Time zone"), value = cronZoneLabel(ZoneId.systemDefault().id))
}

@Composable
internal fun CronOnceFields(
  clock: CronClock,
  invalid: Boolean,
  enabled: Boolean,
  onChange: (CronClock) -> Unit,
) {
  CronClockFields(
    clock = clock,
    dateLabel = nativeString("Date"),
    timeLabel = nativeString("Time"),
    error = if (invalid) nativeString("Choose a future date and time.") else null,
    enabled = enabled,
    earliest = LocalDate.now(),
    onChange = onChange,
  )
}

@Composable
private fun CronClockFields(
  clock: CronClock,
  dateLabel: String,
  timeLabel: String,
  error: String?,
  enabled: Boolean,
  onChange: (CronClock) -> Unit,
  earliest: LocalDate? = null,
) {
  WorkClockFields(
    date = clock.value.toLocalDate(),
    time = clock.value.toLocalTime(),
    dateLabel = dateLabel,
    timeLabel = timeLabel,
    error = error,
    enabled = enabled,
    earliest = earliest,
    onChange = { date, time -> onChange(clock.copy(value = date.atTime(time))) },
  )
}

@Composable
internal fun WorkClockFields(
  date: LocalDate,
  time: LocalTime,
  dateLabel: String,
  timeLabel: String,
  error: String?,
  enabled: Boolean,
  onChange: (LocalDate, LocalTime) -> Unit,
  earliest: LocalDate? = null,
) {
  BoxWithConstraints(Modifier.padding(8.dp)) {
    val columnMinWidth = with(LocalDensity.current) { 152.dp * fontScale }
    val sideBySide = maxWidth >= columnMinWidth * 2 + 8.dp
    val dateField: @Composable (Modifier) -> Unit = { modifier ->
      WorkDateField(dateLabel, date, { onChange(it, time) }, modifier.padding(horizontal = 8.dp, vertical = 10.dp), enabled = enabled, invalid = error != null, earliest = earliest)
    }
    val timeField: @Composable (Modifier) -> Unit = { modifier ->
      WorkTimeField(timeLabel, time, { onChange(date, it) }, modifier.padding(horizontal = 8.dp, vertical = 10.dp), enabled = enabled, invalid = error != null)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      if (sideBySide) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          dateField(Modifier.weight(1f))
          timeField(Modifier.weight(1f))
        }
      } else {
        dateField(Modifier)
        timeField(Modifier)
      }
      error?.let {
        Text(
          it,
          Modifier.padding(horizontal = 6.dp).semantics { liveRegion = LiveRegionMode.Polite },
          style = ClawTheme.type.label,
          color = ClawTheme.colors.warning,
        )
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkDateField(
  label: String,
  value: LocalDate,
  onValueChange: (LocalDate) -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  invalid: Boolean = false,
  earliest: LocalDate? = null,
  latest: LocalDate? = null,
) {
  var open by remember { mutableStateOf(false) }
  WorkPickerField(label, value.format(shortPattern("yyyyMMdd")), modifier, enabled, invalid, R.drawable.ic_symbol_calendar_today) { open = true }
  if (open) {
    val state =
      rememberDatePickerState(
        initialSelectedDateMillis = value.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
        selectableDates = WorkSelectableDates(earliest, latest),
      )
    DatePickerDialog(
      onDismissRequest = { open = false },
      confirmButton = {
        ClawTextButton(
          nativeString("OK"),
          onClick = {
            open = false
            state.selectedDateMillis?.let { onValueChange(Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate()) }
          },
          enabled = state.selectedDateMillis != null,
        )
      },
      dismissButton = { ClawTextButton(nativeString("Cancel"), { open = false }) },
    ) {
      DatePicker(state)
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
private class WorkSelectableDates(
  private val earliest: LocalDate?,
  private val latest: LocalDate?,
) : SelectableDates {
  override fun isSelectableDate(utcTimeMillis: Long): Boolean {
    val date = Instant.ofEpochMilli(utcTimeMillis).atZone(ZoneOffset.UTC).toLocalDate()
    return (earliest == null || date >= earliest) && (latest == null || date <= latest)
  }

  override fun isSelectableYear(year: Int): Boolean = (earliest == null || year >= earliest.year) && (latest == null || year <= latest.year)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkTimeField(
  label: String,
  value: LocalTime,
  onValueChange: (LocalTime) -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  invalid: Boolean = false,
) {
  var open by remember { mutableStateOf(false) }
  WorkPickerField(label, value.format(shortPattern("jjmm")), modifier, enabled, invalid, R.drawable.ic_symbol_schedule) { open = true }
  if (open) {
    val state = rememberTimePickerState(value.hour, value.minute, is24Hour = DateFormat.is24HourFormat(LocalContext.current))
    AppAlertDialog(
      onDismissRequest = { open = false },
      confirmButton = {
        ClawTextButton(nativeString("OK"), {
          open = false
          if (state.hour != value.hour || state.minute != value.minute) onValueChange(LocalTime.of(state.hour, state.minute))
        })
      },
      dismissButton = { ClawTextButton(nativeString("Cancel"), { open = false }) },
      text = { TimePicker(state) },
      containerColor = ClawTheme.colors.surfaceRaised,
    )
  }
}

@Composable
private fun WorkPickerField(
  label: String,
  value: String,
  modifier: Modifier,
  enabled: Boolean,
  invalid: Boolean,
  icon: Int,
  onOpen: () -> Unit,
) {
  WorkFieldFrame(
    label = label,
    modifier =
      modifier
        .clip(RoundedCornerShape(14.dp))
        .clickable(enabled = enabled, role = Role.Button, onClick = onOpen)
        .semantics(mergeDescendants = true) {},
    invalid = invalid,
    horizontalPadding = 10.dp,
  ) {
    Row(Modifier.fillMaxWidth().heightIn(min = 28.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(value, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.text)
    }
  }
}

private fun shortPattern(skeleton: String): DateTimeFormatter {
  val locale = Locale.getDefault()
  return DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, skeleton), locale)
}

internal fun cronIntervalUnitLabel(unit: CronIntervalUnit): String =
  when (unit) {
    CronIntervalUnit.Milliseconds -> nativeString("Milliseconds")
    CronIntervalUnit.Seconds -> nativeString("Seconds")
    CronIntervalUnit.Minutes -> nativeString("Minutes")
    CronIntervalUnit.Hours -> nativeString("Hours")
    CronIntervalUnit.Days -> nativeString("Days")
  }

internal fun cronZoneLabel(zoneId: String): String = zoneId.substringAfterLast('/').replace('_', ' ')
