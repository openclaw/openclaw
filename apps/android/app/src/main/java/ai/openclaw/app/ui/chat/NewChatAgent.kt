package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.R
import ai.openclaw.app.ui.AgentPicker
import ai.openclaw.app.ui.AgentPickerAvatar
import ai.openclaw.app.ui.AgentPickerState
import ai.openclaw.app.ui.agentPickerLabel
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun NewChatAgent(
  state: AgentPickerState,
  canChange: Boolean,
  onSelectAgent: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val agent = state.selected ?: state.selectedAgentId?.let { GatewayAgentSummary(id = it, name = null, emoji = null) } ?: return
  Column(modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
    AgentPickerAvatar(agent, size = 64)
    if (canChange && state.agents.size > 1) {
      AgentPicker(state, onSelectAgent) { open -> NewChatAgentName(state, Modifier.clickable(role = Role.Button, onClick = open), expandable = true) }
    } else {
      NewChatAgentName(state, expandable = false)
    }
  }
}

@Composable
private fun NewChatAgentName(
  state: AgentPickerState,
  modifier: Modifier = Modifier,
  expandable: Boolean,
) {
  Row(
    modifier =
      Modifier
        .clip(RoundedCornerShape(ClawTheme.radii.button))
        .then(modifier)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      text = agentPickerLabel(state).orEmpty(),
      modifier = Modifier.weight(1f, fill = false),
      style = ClawTheme.type.title.copy(fontSize = 22.sp, lineHeight = 25.3.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.66).sp),
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
    )
    if (expandable) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.textMuted)
    }
  }
}
