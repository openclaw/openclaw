package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.chat.desktopSourceID
import ai.openclaw.app.ui.AppDialog
import ai.openclaw.app.ui.ControlUiScreenFrame
import ai.openclaw.app.ui.DesktopViewer
import ai.openclaw.app.ui.LocalHostedPageExits
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.desktopTitle
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties

/** The shared renderer owns Take control; the existing question owns explicit settlement. */
@Composable
internal fun ChatDesktopHandoff(
  prompt: ChatQuestionPrompt,
  page: GatewayControlPage?,
  connected: Boolean,
  foreground: Boolean,
  onDismiss: () -> Unit,
  onDraftChanged: (ChatQuestionPrompt, (ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
  onSubmit: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onSkip: (ChatQuestionPrompt) -> Unit,
) {
  val question = prompt.desktopHandoffQuestion() ?: return
  val sourceID = question.desktopSourceID() ?: return
  var documentTitle by remember(page, sourceID) { mutableStateOf<String?>(null) }
  AppDialog(
    onDismissRequest = onDismiss,
    properties =
      DialogProperties(
        usePlatformDefaultWidth = false,
        dismissOnClickOutside = false,
        decorFitsSystemWindows = false,
      ),
  ) {
    BoxWithConstraints(
      Modifier
        .fillMaxSize()
        .background(ClawTheme.colors.canvas)
        .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
      // A header, touch toolbar, small image and one question action need about 240dp.
      // Below that, use the width rather than collapsing the desktop above the IME.
      val compact = maxHeight < 240.dp
      ControlUiScreenFrame(
        title = desktopTitle(documentTitle.takeIf { connected }),
        onBack = onDismiss,
        modifier = Modifier.imePadding(),
        compact = compact,
        fullWidthContent = true,
      ) {
        // Measure the same viewer/card children in either arrangement: resizing must not
        // replace the WebView, lose keyboard focus, or create a new desktop observation.
        Layout(
          modifier = Modifier.fillMaxSize(),
          content = {
            Box {
              CompositionLocalProvider(LocalHostedPageExits provides null) {
                DesktopViewer(
                  page = page,
                  isConnected = connected,
                  source = sourceID,
                  interactive = foreground,
                  onDocumentTitle = { documentTitle = it },
                  onBack = onDismiss,
                )
              }
            }
            Box {
              ChatQuestionCard(
                prompt = prompt,
                onDraftChanged = onDraftChanged,
                onSubmit = onSubmit,
                onSkip = onSkip,
                enabled = connected && foreground,
                scrollBody = true,
              )
            }
          },
        ) { measurables, constraints ->
          val width = constraints.maxWidth
          val height = constraints.maxHeight
          val gap = if (compact) 8.dp.roundToPx() else 0
          val viewerWidth = if (compact) ((width - gap).coerceAtLeast(0) * 0.6f).toInt() else width
          val questionWidth = if (compact) (width - viewerWidth - gap).coerceAtLeast(0) else width
          val questionHeight = if (compact) height else (height * 0.45f).toInt()
          val card = measurables[1].measure(Constraints(minWidth = questionWidth, maxWidth = questionWidth, maxHeight = questionHeight))
          val viewerHeight = if (compact) height else (height - card.height).coerceAtLeast(0)
          val viewer = measurables[0].measure(Constraints.fixed(viewerWidth, viewerHeight))
          layout(width, height) {
            viewer.placeRelative(0, 0)
            card.placeRelative(if (compact) viewerWidth + gap else 0, if (compact) 0 else viewerHeight)
          }
        }
      }
    }
  }
}

/** An explicit viewer request has no question or task-completion side effect. */
@Composable
internal fun ChatDesktopCommand(
  sourceID: String,
  page: GatewayControlPage?,
  connected: Boolean,
  foreground: Boolean,
  onDismiss: () -> Unit,
) {
  var documentTitle by remember(page, sourceID) { mutableStateOf<String?>(null) }
  AppDialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false, decorFitsSystemWindows = false),
  ) {
    BoxWithConstraints(
      Modifier.fillMaxSize().background(ClawTheme.colors.canvas).windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
      ControlUiScreenFrame(
        title = desktopTitle(documentTitle.takeIf { connected }),
        onBack = onDismiss,
        modifier = Modifier.imePadding(),
        compact = maxHeight < 240.dp,
        fullWidthContent = true,
      ) {
        CompositionLocalProvider(LocalHostedPageExits provides null) {
          DesktopViewer(page = page, isConnected = connected, source = sourceID, interactive = foreground, onDocumentTitle = { documentTitle = it }, onBack = onDismiss)
        }
      }
    }
  }
}
