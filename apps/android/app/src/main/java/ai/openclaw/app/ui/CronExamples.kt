package ai.openclaw.app.ui

import ai.openclaw.app.CronNewJob
import ai.openclaw.app.CronRepeat
import ai.openclaw.app.R
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.time.LocalTime

internal enum class CronExample(
  val icon: Int,
  val title: NativeText,
  val instructions: NativeText,
  val repeat: CronRepeat,
  val hour: Int,
  private val requiredTool: Regex?,
  val needsAddress: Boolean = false,
) {
  MorningBriefing(
    icon = R.drawable.ic_symbol_light_mode,
    title = nativeText("Morning briefing"),
    instructions = nativeText("Check my calendar for meetings and flag any overlaps."),
    repeat = CronRepeat.Weekdays,
    hour = 9,
    requiredTool = Regex("calendar", RegexOption.IGNORE_CASE),
  ),
  InboxDigest(
    icon = R.drawable.ic_symbol_inbox,
    title = nativeText("Inbox digest"),
    instructions = nativeText("Summarize new email and flag anything that needs a reply."),
    repeat = CronRepeat.Daily,
    hour = 18,
    requiredTool = Regex("mail", RegexOption.IGNORE_CASE),
  ),
  WeeklyReview(
    icon = R.drawable.ic_symbol_event_note,
    title = nativeText("Weekly review"),
    instructions = nativeText("Summarize the week’s decisions, open tasks and priorities for next week."),
    repeat = CronRepeat.Weekly,
    hour = 17,
    requiredTool = null,
  ),
  WebsiteCheck(
    icon = R.drawable.ic_symbol_language,
    title = nativeText("Website check"),
    instructions = nativeText("Check this page for broken links and report any failures."),
    repeat = CronRepeat.Hourly,
    hour = 9,
    requiredTool = Regex("web|browser|fetch", RegexOption.IGNORE_CASE),
    needsAddress = true,
  ),
  ;

  fun newJob(): CronNewJob =
    CronNewJob(
      instructions = instructions.resolveNativeText(),
      name = title.resolveNativeText(),
      address = if (needsAddress) "" else null,
      repeat = repeat,
      time = LocalTime.of(hour, 0),
    )

  fun availableWith(tools: List<String>?): Boolean = requiredTool == null || tools == null || tools.any { requiredTool.containsMatchIn(it) || commandTool.containsMatchIn(it) }
}

private val commandTool = Regex("^(exec|bash|shell)\\b", RegexOption.IGNORE_CASE)

@Composable
internal fun CronExampleList(
  tools: List<String>?,
  onCreate: () -> Unit,
  onOpenExample: (CronExample) -> Unit,
) {
  Column(
    Modifier.fillMaxWidth().padding(start = 16.dp, top = 32.dp, end = 16.dp, bottom = 22.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_schedule), contentDescription = null, modifier = Modifier.size(36.dp), tint = ClawTheme.colors.textMuted)
    Text(nativeString("No automations yet"), Modifier.semantics { heading() }, style = ClawTheme.type.section, color = ClawTheme.colors.text, textAlign = TextAlign.Center)
    ClawSecondaryButton(nativeString("New automation"), onCreate, icon = ImageVector.vectorResource(R.drawable.ic_symbol_add))
  }
  WorkSectionLabel(nativeString("Start from an example"))
  CronExample.entries.filter { it.availableWith(tools) }.forEach { example ->
    WorkRow(
      title = example.title.resolveNativeText(),
      detail = cronRepeatSummary(example.newJob()),
      icon = ImageVector.vectorResource(example.icon),
      onClick = { onOpenExample(example) },
    )
  }
}
