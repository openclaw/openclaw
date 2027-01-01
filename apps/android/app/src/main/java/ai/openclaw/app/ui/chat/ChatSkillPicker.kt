package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatCommandEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** Choosing a skill only edits the draft; sending stays a separate step. */
@Composable
internal fun ChatSkillSheet(
  commands: List<ChatCommandEntry>,
  onSelect: (ChatCommandEntry) -> Unit,
  onBack: () -> Unit,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var query by remember { mutableStateOf("") }
  val skills = remember(commands, query) { matchingSkills(query, commands) }
  ClawSheet(title = nativeString("Use a skill"), onDismissRequest = onDismiss, modifier = modifier, onBack = onBack) {
    BackHandler(onBack = onBack)
    ClawSearchField(query, { query = it }, nativeString("Search skills"), Modifier.padding(8.dp), containerColor = ClawTheme.colors.surfacePressed)
    if (skills.isEmpty()) ClawEmptyState(nativeString("No skills found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off))
    for (skill in skills) {
      ClawRow(
        slashCommandText(skill),
        detail = skill.description.takeIf(String::isNotBlank),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_code),
        horizontalPadding = 16.dp,
        onClick = { onSelect(skill) },
      )
    }
  }
}
