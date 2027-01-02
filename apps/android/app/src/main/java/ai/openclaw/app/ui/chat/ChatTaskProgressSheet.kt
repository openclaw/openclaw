package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatPlanStep
import ai.openclaw.app.chat.ChatPlanStepStatus
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.FoldAwareDropdownMenu
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Which progress this phone shows. Hiding never changes the saved plan. */
internal class ChatTaskProgressVisibility(
  val enabled: StateFlow<Boolean>,
  val setEnabled: (Boolean) -> Unit,
) {
  private val _hidden = MutableStateFlow(emptySet<ChatProgressCard>())
  val hidden: StateFlow<Set<ChatProgressCard>> = _hidden.asStateFlow()

  /** Hides this update only. The next one has a new revision and appears. */
  fun hide(card: ChatProgressCard) = _hidden.update { it + card }

  fun show(card: ChatProgressCard) = _hidden.update { it - card }
}

internal class ChatTaskProgressActions(
  val refreshing: Boolean,
  val onRefresh: (() -> Unit)?,
  val onClear: ((ChatProgressCard) -> Unit)?,
  val onHide: () -> Unit,
  val onTurnOff: () -> Unit,
  val snackbar: SnackbarHostState,
)

/** The progress pill, or null when there is nothing to show on this phone. */
@Composable
internal fun rememberChatTaskProgress(
  viewModel: MainViewModel,
  running: Boolean,
  writable: Boolean,
  snackbar: SnackbarHostState,
): (@Composable () -> Unit)? {
  val saved by viewModel.chatProgressCard.collectAsState()
  val enabled by viewModel.chatTaskProgress.enabled.collectAsState()
  val hidden by viewModel.chatTaskProgress.hidden.collectAsState()
  val refreshing by viewModel.chatProgressCardRefreshing.collectAsState()
  val scope = rememberCoroutineScope()
  val card = saved?.takeIf { enabled && it !in hidden } ?: return null

  fun hide(
    message: String,
    undo: () -> Unit,
  ) {
    scope.launch {
      if (snackbar.showSnackbar(message, nativeString("Undo"), duration = SnackbarDuration.Short) == SnackbarResult.ActionPerformed) undo()
    }
  }
  val actions =
    ChatTaskProgressActions(
      refreshing = refreshing,
      onRefresh = if (writable && viewModel.canChangeChatProgressCard("progressCard.refresh")) viewModel::refreshChatProgressCard else null,
      onClear = if (writable && viewModel.canChangeChatProgressCard("progressCard.put")) viewModel::clearSavedChatProgressCard else null,
      onHide = {
        viewModel.chatTaskProgress.hide(card)
        hide(nativeString("This update is hidden")) { viewModel.chatTaskProgress.show(card) }
      },
      onTurnOff = {
        viewModel.chatTaskProgress.setEnabled(false)
        hide(nativeString("Task progress turned off")) { viewModel.chatTaskProgress.setEnabled(true) }
      },
      snackbar = snackbar,
    )
  return { ChatTaskProgress(card, running, actions) }
}

@Composable
internal fun ChatTaskProgress(
  card: ChatProgressCard,
  running: Boolean,
  actions: ChatTaskProgressActions,
) {
  val completed = card.steps.count { it.status == ChatPlanStepStatus.Completed }
  val current =
    card.steps.firstOrNull { it.status == ChatPlanStepStatus.InProgress }
      ?: card.steps.firstOrNull { it.status == ChatPlanStepStatus.Pending }
      ?: card.steps.lastOrNull()
  val label = current?.step ?: nativeString("Progress note")
  val active = running && completed < card.steps.size
  var sheetOpen by rememberSaveable { mutableStateOf(false) }
  var confirmingClear by remember(card, sheetOpen) { mutableStateOf(false) }
  var menu by remember { mutableStateOf(false) }
  val hide = {
    sheetOpen = false
    actions.onHide()
  }

  val menuItems =
    listOfNotNull(
      FoldAwareMenuItem("hide", nativeString("Hide"), hide, symbol(R.drawable.ic_symbol_visibility_off)),
      actions.onRefresh?.let { FoldAwareMenuItem("refresh", nativeString("Refresh"), it, symbol(R.drawable.ic_symbol_refresh), enabled = !actions.refreshing) },
      FoldAwareMenuItem("off", nativeString("Don’t show again"), {
        sheetOpen = false
        actions.onTurnOff()
      }, symbol(R.drawable.ic_symbol_notifications_off)),
    )

  Box {
    val count = nativeString("\$completed of \$total completed", completed, card.steps.size)
    val state =
      when {
        active -> nativeString("Running")
        current?.status == ChatPlanStepStatus.InProgress -> nativeString("Paused")
        else -> null
      }
    ChatActivityPill(
      onClick = { sheetOpen = true },
      contentDescription = listOfNotNull(nativeString("Task progress"), label, stepCount(card, completed), state).joinToString(", "),
      onLongClick = { menu = true },
      onLongClickLabel = nativeString("Task options"),
    ) {
      TaskProgressMark(active, Modifier.padding(end = 3.dp))
      ChatActivityPillLabel(label, Modifier.widthIn(max = 176.dp * LocalDensity.current.fontScale))
      if (card.steps.isNotEmpty()) ChatActivityPillDetail(nativeString("\$completed/\$total", completed, card.steps.size))
    }
    FoldAwareDropdownMenu(menu && !sheetOpen, { menu = false }, menuItems)
  }

  val feedback = if (sheetOpen) remember { SnackbarHostState() } else actions.snackbar
  var refreshingCard by remember { mutableStateOf<ChatProgressCard?>(null) }
  LaunchedEffect(actions.refreshing, feedback) {
    if (actions.refreshing) {
      refreshingCard = card
    } else {
      val previous = refreshingCard ?: return@LaunchedEffect
      refreshingCard = null
      if (card.revision > previous.revision && card.steps == previous.steps && card.markdown == previous.markdown) {
        feedback.showSnackbar(nativeString("Progress is up to date."))
      }
    }
  }

  when {
    !sheetOpen -> {}

    !confirmingClear -> {
      ChatTaskSheet(
        title = nativeString("Task progress"),
        onDismissRequest = { sheetOpen = false },
        subtitle = stepCount(card, completed),
        headerAction = {
          Box {
            ClawPlainIconButton(symbol(R.drawable.ic_symbol_more_vert), nativeString("More actions"), { menu = true })
            FoldAwareDropdownMenu(menu, { menu = false }, menuItems)
          }
        },
        leadingAction =
          actions.onClear?.let {
            {
              ChatTaskSheetIconButton(
                symbol(R.drawable.ic_symbol_delete_outline),
                nativeString("Clear saved plan for everyone"),
                { confirmingClear = true },
                tint = ClawTheme.colors.danger,
              )
            }
          },
        actions = {
          actions.onRefresh?.let { ChatTaskSheetButton(nativeString("Refresh"), symbol(R.drawable.ic_symbol_refresh), it, enabled = !actions.refreshing) }
          ChatTaskSheetButton(nativeString("Hide"), symbol(R.drawable.ic_symbol_visibility_off), hide)
        },
      ) {
        SnackbarHost(feedback)
        if (card.steps.isNotEmpty()) {
          ChatTaskCard {
            card.steps.forEachIndexed { index, step ->
              if (index > 0) ChatTaskCardDivider(startIndent = 49.dp)
              TaskStepRow(step, active)
            }
          }
        }
        card.markdown?.let {
          Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
            ChatMarkdown(text = it, textColor = ClawTheme.colors.textMuted, isStreaming = false, progressBars = true)
          }
        }
      }
    }

    else -> {
      ChatTaskSheet(
        title = nativeString("Clear saved plan?"),
        onDismissRequest = { sheetOpen = false },
        actions = {
          ClawTextButton(nativeString("Cancel"), { confirmingClear = false })
          ClawPrimaryButton(
            nativeString("Clear plan"),
            onClick = {
              sheetOpen = false
              actions.onClear?.invoke(card)
            },
            destructive = true,
          )
        },
      ) {
        Text(nativeString("It will be cleared for everyone in this chat."), Modifier.padding(horizontal = 12.dp, vertical = 8.dp), style = ClawTheme.type.body)
      }
    }
  }
}

private fun stepCount(
  card: ChatProgressCard,
  completed: Int,
): String? = if (card.steps.isEmpty()) null else nativeString("\$completed of \$total completed", completed, card.steps.size)

@Composable
private fun symbol(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)

@Composable
private fun TaskStepRow(
  step: ChatPlanStep,
  running: Boolean,
) {
  val current = step.status == ChatPlanStepStatus.InProgress
  val state =
    when (step.status) {
      ChatPlanStepStatus.Completed -> nativeString("Completed")
      ChatPlanStepStatus.InProgress -> nativeString("Current step")
      ChatPlanStepStatus.Pending -> nativeString("Pending")
    }
  Row(
    Modifier
      .fillMaxWidth()
      .semantics(mergeDescendants = true) { stateDescription = state }
      .heightIn(min = 50.dp)
      .padding(horizontal = 16.dp, vertical = 9.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Box(Modifier.width(21.dp), contentAlignment = Alignment.Center) {
      if (current && running) {
        ClawSpinner(contentDescription = null, size = 17.dp, strokeWidth = 1.75.dp, color = ClawTheme.colors.text)
      } else {
        val icon = if (step.status == ChatPlanStepStatus.Completed) R.drawable.ic_symbol_check_circle else R.drawable.ic_symbol_radio_button_unchecked
        Icon(symbol(icon), contentDescription = null, modifier = Modifier.size(21.dp), tint = ClawTheme.colors.textMuted)
      }
    }
    Text(
      step.step,
      style = ClawTheme.type.body.copy(lineHeight = 22.4.sp, fontWeight = if (current) FontWeight.SemiBold else FontWeight.Medium),
      color = if (step.status == ChatPlanStepStatus.Completed) ClawTheme.colors.textMuted else ClawTheme.colors.text,
    )
  }
}

/** The checklist glyph, cut away around its running mark. */
@Composable
private fun TaskProgressMark(
  running: Boolean,
  modifier: Modifier = Modifier,
) {
  val color = ClawTheme.colors.textMuted
  Box(modifier.size(20.dp)) {
    Canvas(Modifier.size(20.dp).graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }) {
      scale(size.width / 24f, pivot = Offset.Zero) {
        val line = Stroke(1.7f, cap = StrokeCap.Round)
        drawCircle(color, 3.7f, Offset(5.7f, 6.8f))
        drawPath(
          Path().apply {
            moveTo(4f, 6.9f)
            relativeLineTo(1.2f, 1.3f)
            relativeLineTo(2.2f, -2.7f)
          },
          Color.Black,
          style = Stroke(1.4f, cap = StrokeCap.Round, join = StrokeJoin.Round),
          blendMode = BlendMode.Clear,
        )
        drawCircle(color, 2.9f, Offset(5.7f, 17.2f), style = line)
        drawLine(color, Offset(12.6f, 6.8f), Offset(21.2f, 6.8f), 1.7f, StrokeCap.Round)
        drawLine(color, Offset(12.6f, 17.2f), Offset(21.2f, 17.2f), 1.7f, StrokeCap.Round)
      }
      if (running) drawCircle(Color.Black, 6.7.dp.toPx(), Offset(size.width - 1.dp.toPx(), size.height - 1.5.dp.toPx()), blendMode = BlendMode.Clear)
    }
    if (running) {
      ClawSpinner(contentDescription = null, modifier = Modifier.offset(14.dp, 13.5.dp), size = 10.dp, strokeWidth = 1.5.dp, color = ClawTheme.colors.text)
    }
  }
}
