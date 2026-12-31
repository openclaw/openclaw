package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The quiet card that sets a table, code or a diagram apart from the text of a reply. */
@Composable
internal fun ChatBlock(
  modifier: Modifier = Modifier,
  content: @Composable ColumnScope.() -> Unit,
) {
  Column(
    modifier =
      modifier
        .widthIn(max = 540.dp)
        .fillMaxWidth()
        .clip(RoundedCornerShape(14.dp))
        .background(ClawTheme.colors.block),
    content = content,
  )
}

/** Names the content of a [ChatBlock] and copies all of it. */
@Composable
internal fun ChatBlockHeader(
  title: String,
  copyLabel: String,
  copyText: String,
) {
  val context = LocalContext.current
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).padding(start = 14.dp, end = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(title, Modifier.weight(1f), color = ClawTheme.colors.textMuted, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium))
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
      contentDescription = copyLabel,
      onClick = { copyChatText(context, copyText) },
      iconSize = 18.dp,
      tint = ClawTheme.colors.textMuted,
    )
  }
}

/** Opens the whole of something a reply shows only in part. */
@Composable
internal fun ChatMoreButton(
  text: String,
  modifier: Modifier = Modifier.fillMaxWidth(),
  contentPadding: PaddingValues = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
  onClick: () -> Unit,
) {
  Row(
    modifier = modifier.heightIn(min = ClawTheme.spacing.touchTarget).clickable(role = Role.Button, onClick = onClick).padding(contentPadding),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(text, Modifier.weight(1f, fill = false), color = ClawTheme.colors.textMuted, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 18.9.sp))
    Icon(
      imageVector = ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right),
      contentDescription = null,
      modifier = Modifier.padding(start = 3.4.dp).size(with(LocalDensity.current) { 16.8.sp.toDp() }),
      tint = ClawTheme.colors.textMuted.copy(alpha = 0.72f),
    )
  }
}
