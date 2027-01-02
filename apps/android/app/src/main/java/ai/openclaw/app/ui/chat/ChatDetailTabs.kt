package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Plain text tabs that scroll sideways. Weight and color mark the current one, without an underline. */
@Composable
internal fun <T> ChatDetailTabs(
  tabs: List<T>,
  selected: T,
  onSelect: (T) -> Unit,
  modifier: Modifier = Modifier,
  label: (T) -> String,
) {
  Row(
    modifier
      .fillMaxWidth()
      .padding(bottom = 12.dp)
      .selectableGroup()
      .horizontalScroll(rememberScrollState())
      .padding(horizontal = 10.dp),
    horizontalArrangement = Arrangement.spacedBy(20.dp),
  ) {
    tabs.forEach { tab ->
      val current = tab == selected
      key(tab) {
        val reveal = remember { BringIntoViewRequester() }
        LaunchedEffect(current) { if (current) reveal.bringIntoView() }
        Box(
          Modifier
            .bringIntoViewRequester(reveal)
            .heightIn(min = 48.dp)
            .widthIn(min = 48.dp, max = 240.dp)
            .selectable(current, role = Role.Tab, onClick = { onSelect(tab) }),
          contentAlignment = Alignment.Center,
        ) {
          Text(
            label(tab),
            style = ClawTheme.type.label.copy(fontWeight = if (current) FontWeight.Bold else FontWeight.Medium, lineHeight = 18.sp),
            color = if (current) ClawTheme.colors.text else ClawTheme.colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
  }
}
