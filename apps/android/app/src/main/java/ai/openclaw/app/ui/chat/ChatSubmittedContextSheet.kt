package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSubmittedContext
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.net.URI

@Composable
internal fun ChatSubmittedContextCard(items: List<ChatSubmittedContext>) {
  if (items.isEmpty()) return
  var opened by rememberSaveable { mutableStateOf<Int?>(null) }
  Box(Modifier.fillMaxWidth().padding(bottom = 8.dp), contentAlignment = Alignment.CenterEnd) {
    Column(
      Modifier
        .widthIn(max = 440.dp)
        .width(IntrinsicSize.Max)
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .background(ClawTheme.colors.surface)
        .padding(top = 2.dp, bottom = 4.dp),
    ) {
      ClawSectionLabel(nativeString("Sent with your message"), Modifier.padding(start = 12.dp, top = 10.dp, end = 12.dp, bottom = 2.dp))
      items.forEachIndexed { index, item ->
        if (index > 0) HorizontalDivider(Modifier.padding(start = 48.dp, end = 14.dp), thickness = 1.dp, color = ClawTheme.colors.border)
        val row = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget)
        Row(
          modifier =
            (if (item.description == null) row.semantics(mergeDescendants = true) {} else row.clickable(role = Role.Button) { opened = index })
              .padding(horizontal = 12.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_description))
          Column(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(item.title, style = ClawTheme.type.body, color = ClawTheme.colors.text)
            item.description?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.text, maxLines = 2, overflow = TextOverflow.Ellipsis) }
          }
        }
      }
    }
  }
  opened?.let(items::getOrNull)?.let { item ->
    ClawSheet(title = nativeString("Sent with your message"), onDismissRequest = { opened = null }) {
      ClawRow(
        title = item.title,
        detail = item.uri?.let(::submittedContextSource),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_description),
        horizontalPadding = 16.dp,
      )
      SelectionContainer(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(item.description.orEmpty(), style = ClawTheme.type.body, color = ClawTheme.colors.text)
      }
    }
  }
}

internal fun submittedContextSource(uri: String): String? = runCatching { URI(uri).host }.getOrNull()?.takeIf(String::isNotBlank)
