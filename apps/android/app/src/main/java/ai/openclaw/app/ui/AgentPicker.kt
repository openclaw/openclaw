package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.selectableAgents
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.agentAvatarSource
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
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
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal data class AgentPickerState(
  val agents: List<GatewayAgentSummary>,
  val selectedAgentId: String?,
) {
  val selected: GatewayAgentSummary?
    get() = agents.firstOrNull { it.id == selectedAgentId }
}

internal fun agentPickerState(
  agents: List<GatewayAgentSummary>,
  selectedAgentId: String?,
  fallbackToFirst: Boolean = true,
): AgentPickerState {
  val selectable = agents.selectableAgents().distinctBy(GatewayAgentSummary::id)
  val requestedAgentId = selectedAgentId?.trim()?.takeIf(String::isNotEmpty)
  val effectiveAgentId =
    selectable
      .firstOrNull { it.id == requestedAgentId }
      ?.id
      ?: if (fallbackToFirst) selectable.firstOrNull()?.id else requestedAgentId
  return AgentPickerState(
    agents = selectable,
    selectedAgentId = effectiveAgentId,
  )
}

internal fun agentPickerName(agent: GatewayAgentSummary): String = agent.name?.trim()?.takeIf(String::isNotEmpty) ?: agent.id

internal fun agentPickerLabel(state: AgentPickerState): String? = state.selected?.let(::agentPickerName) ?: state.selectedAgentId

@Composable
internal fun AgentPicker(
  state: AgentPickerState,
  onSelectAgent: (String) -> Unit,
  modifier: Modifier = Modifier,
  onManageAgents: (() -> Unit)? = null,
  trigger: @Composable (open: () -> Unit) -> Unit = { open -> AgentPickerButton(state, open) },
) {
  val selectedAgentId = state.selectedAgentId ?: return
  var expanded by rememberSaveable { mutableStateOf(false) }

  Box(modifier = modifier) {
    trigger { expanded = true }
  }
  if (expanded) {
    ClawSheet(
      title = nativeString("Agent"),
      onDismissRequest = { expanded = false },
      footer =
        onManageAgents?.let { manage ->
          {
            ClawTextButton(nativeString("Manage agents"), onClick = {
              expanded = false
              manage()
            })
          }
        },
    ) {
      state.agents.forEach { agent ->
        val current = agent.id == selectedAgentId
        ClawRow(
          title = agentPickerName(agent),
          modifier = Modifier.semantics { selected = current },
          horizontalPadding = 16.dp,
          leading = { AgentPickerAvatar(agent, size = 32) },
          trailing =
            if (current) {
              { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) }
            } else {
              null
            },
          onClick = {
            expanded = false
            onSelectAgent(agent.id)
          },
        )
      }
    }
  }
}

@Composable
private fun AgentPickerButton(
  state: AgentPickerState,
  open: () -> Unit,
) {
  val label = agentPickerLabel(state) ?: return
  Row(
    modifier =
      Modifier
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clip(RoundedCornerShape(ClawTheme.radii.button))
        .clickable(role = Role.Button, onClick = open)
        .padding(horizontal = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    state.selected?.let { selected -> AgentPickerAvatar(agent = selected, size = 34) }
    Text(
      text = label,
      modifier = Modifier.weight(1f, fill = false),
      style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold),
      color = ClawTheme.colors.text,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    Icon(
      imageVector = ImageVector.vectorResource(R.drawable.ic_symbol_arrow_drop_down),
      contentDescription = null,
      modifier = Modifier.size(20.dp),
      tint = ClawTheme.colors.text,
    )
  }
}

@Composable
internal fun AgentPickerAvatar(
  agent: GatewayAgentSummary,
  size: Int,
) {
  val avatarSize = size.dp
  ClawAgentAvatar(source = agentAvatarSource(agent), size = avatarSize) {
    Box(
      modifier = Modifier.size(avatarSize).clip(CircleShape).background(ClawTheme.colors.userMessageSurface),
      contentAlignment = Alignment.Center,
    ) {
      Text(
        text = agent.emoji?.trim()?.takeIf(String::isNotEmpty) ?: agentPickerName(agent).take(1).uppercase(),
        style = ClawTheme.type.body.copy(fontSize = 15.sp, lineHeight = 22.5.sp, fontWeight = FontWeight.Bold),
        color = ClawTheme.colors.text,
      )
    }
  }
}
