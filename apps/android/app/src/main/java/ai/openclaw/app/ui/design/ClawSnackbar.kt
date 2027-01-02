package ai.openclaw.app.ui.design

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties

/** A short confirmation over the content, with the way back beside it. */
@Composable
internal fun ClawSnackbarHost(
  state: SnackbarHostState,
  modifier: Modifier = Modifier,
) {
  SnackbarHost(state, modifier) { data ->
    Surface(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
      shape = RoundedCornerShape(ClawTheme.radii.card),
      color = ClawTheme.colors.text,
      contentColor = ClawTheme.colors.canvas,
      shadowElevation = 2.dp,
    ) {
      Row(Modifier.heightIn(min = 64.dp).padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(data.visuals.message, Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp))
        data.visuals.actionLabel?.let { ClawTextButton(it, data::performAction, color = ClawTheme.colors.canvas) }
      }
    }
  }
}

/** Floats the confirmation just above the control that called it, without moving anything. */
@Composable
internal fun ClawSnackbarAbove(
  state: SnackbarHostState,
  width: Dp,
) {
  if (state.currentSnackbarData == null) return
  Popup(AboveAnchor, properties = PopupProperties(focusable = false)) { ClawSnackbarHost(state, Modifier.width(width)) }
}

private object AboveAnchor : PopupPositionProvider {
  override fun calculatePosition(
    anchorBounds: IntRect,
    windowSize: IntSize,
    layoutDirection: LayoutDirection,
    popupContentSize: IntSize,
  ): IntOffset = IntOffset(anchorBounds.left, (anchorBounds.top - popupContentSize.height).coerceAtLeast(0))
}
