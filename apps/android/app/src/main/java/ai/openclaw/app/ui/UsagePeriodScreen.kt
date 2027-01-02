package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.USAGE_PERIOD_DAYS
import ai.openclaw.app.UsagePeriod
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.time.LocalDate

@Composable
internal fun UsagePeriodScreen(
  selected: UsagePeriod,
  onSelect: (UsagePeriod) -> Unit,
  onBack: () -> Unit,
) {
  var custom by rememberSaveable { mutableStateOf(false) }
  if (custom) {
    UsageCustomRangeScreen(selected, onApply = onSelect, onCancel = { custom = false })
    return
  }
  BackHandler(onBack = onBack)
  WorkPage(title = nativeString("Period"), onNavigate = onBack) {
    item {
      USAGE_PERIOD_DAYS.forEach { days ->
        WorkRow(
          title = nativeString("Last \${days} days", days),
          trailing = usageSelectedMark(selected == UsagePeriod.Last(days)),
          onClick = { onSelect(UsagePeriod.Last(days)) },
        )
      }
      val range = selected as? UsagePeriod.Custom
      WorkRow(
        title = nativeString("Custom range"),
        detail = range?.let { formatUsageRange(it.query()) },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_date_range),
        trailing = usageSelectedMark(range != null),
        onClick = { custom = true },
      )
    }
  }
}

private fun usageSelectedMark(selected: Boolean): (@Composable () -> Unit)? =
  if (selected) {
    { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = nativeString("Selected"), modifier = Modifier.size(24.dp), tint = ClawTheme.colors.textMuted) }
  } else {
    null
  }

@Composable
private fun UsageCustomRangeScreen(
  selected: UsagePeriod,
  onApply: (UsagePeriod) -> Unit,
  onCancel: () -> Unit,
) {
  val today = LocalDate.now()
  val initial = (selected as? UsagePeriod.Custom)?.query() ?: UsagePeriod.Last(10L).query(today)
  var startText by rememberSaveable { mutableStateOf(initial.start.toString()) }
  var endText by rememberSaveable { mutableStateOf(initial.end.toString()) }
  val start = LocalDate.parse(startText)
  val end = LocalDate.parse(endText)
  val earliest = today.minusDays(USAGE_PERIOD_DAYS.last() - 1L)
  val reversed = start > end
  val outside = start < earliest || end > today
  BackHandler(onBack = onCancel)
  WorkPage(
    title = nativeString("Custom range"),
    onNavigate = onCancel,
    footer = {
      WorkActionBar {
        ClawTextButton(nativeString("Cancel"), onCancel, contentPadding = rangeButtonPadding)
        ClawPrimaryButton(nativeString("Apply"), { onApply(UsagePeriod.Custom(start, end)) }, enabled = !reversed && !outside, contentPadding = rangeButtonPadding)
      }
    },
  ) {
    item {
      WorkFieldGroup {
        WorkDateField(nativeString("Start date"), start, { startText = it.toString() }, invalid = reversed, earliest = earliest, latest = today)
        WorkDateField(nativeString("End date"), end, { endText = it.toString() }, invalid = reversed, earliest = earliest, latest = today)
      }
      if (reversed || outside) {
        Text(
          if (reversed) nativeString("End date must be on or after the start date.") else nativeString("Choose dates from \${start} through \${end}.", formatUsageDay(earliest), formatUsageDay(today)),
          Modifier.padding(horizontal = 10.dp, vertical = 6.dp).semantics { liveRegion = LiveRegionMode.Polite },
          style = ClawTheme.type.label,
          color = ClawTheme.colors.warning,
        )
      }
    }
  }
}

private val rangeButtonPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)
