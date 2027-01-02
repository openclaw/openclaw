package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Sheet for work attached to the chat: cards on the canvas, with the state under the title. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatTaskSheet(
  title: String,
  onDismissRequest: () -> Unit,
  subtitle: String? = null,
  onBack: (() -> Unit)? = null,
  headerAction: (@Composable () -> Unit)? = null,
  leadingAction: (@Composable () -> Unit)? = null,
  actions: (@Composable () -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  AppModalBottomSheet(
    onDismissRequest = onDismissRequest,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.canvas,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
    dragHandle = { ClawSheetHandle() },
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = if (onBack == null) 16.dp else 8.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      onBack?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), it) }
      Column(Modifier.weight(1f).padding(horizontal = 8.dp).semantics(mergeDescendants = true) { heading() }, verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(title, style = ClawTheme.type.title)
        subtitle?.let { Text(it, style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium, lineHeight = 17.sp), color = ClawTheme.colors.textMuted) }
      }
      headerAction?.invoke()
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Close"), onDismissRequest)
    }
    Column(
      Modifier
        .fillMaxWidth()
        .weight(1f, fill = false)
        .verticalScroll(rememberScrollState())
        .padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
      content = content,
    )
    if (leadingAction != null || actions != null) {
      Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        leadingAction?.invoke()
        FlowRow(
          modifier = Modifier.weight(1f).padding(start = 8.dp),
          horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
          verticalArrangement = Arrangement.spacedBy(8.dp),
          itemVerticalAlignment = Alignment.CenterVertically,
        ) { actions?.invoke() }
      }
    }
  }
}

@Composable
internal fun ChatTaskCard(
  modifier: Modifier = Modifier,
  content: @Composable ColumnScope.() -> Unit,
) {
  val shape = RoundedCornerShape(18.dp)
  Column(
    modifier
      .fillMaxWidth()
      .clip(shape)
      .background(ClawTheme.colors.surface)
      .border(1.dp, ClawTheme.colors.hairline, shape),
    content = content,
  )
}

/** Separates two rows of a [ChatTaskCard], starting under their text and taking no height. */
@Composable
internal fun ChatTaskCardDivider(startIndent: Dp = 54.dp) {
  val color = ClawTheme.colors.hairline
  Spacer(
    Modifier
      .padding(start = startIndent)
      .fillMaxWidth()
      .drawBehind { drawRect(color, size = size.copy(height = 1.dp.toPx())) },
  )
}

@Composable
internal fun ChatTaskSheetButton(
  text: String,
  icon: ImageVector,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
) {
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.heightIn(min = ClawTheme.spacing.touchTarget),
    shape = RoundedCornerShape(ClawTheme.radii.button),
    color = ClawTheme.colors.surface,
    contentColor = if (enabled) ClawTheme.colors.text else ClawTheme.colors.textMuted,
    border = BorderStroke(1.dp, ClawTheme.colors.hairline),
  ) {
    Row(
      Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
      Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp))
      Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.SemiBold))
    }
  }
}

@Composable
internal fun ChatTaskSheetIconButton(
  icon: ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
  enabled: Boolean = true,
  tint: Color = ClawTheme.colors.text,
) {
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget).semantics { this.contentDescription = contentDescription },
    shape = CircleShape,
    color = ClawTheme.colors.surface,
    contentColor = if (enabled) tint else ClawTheme.colors.textMuted,
    border = BorderStroke(1.dp, ClawTheme.colors.hairline),
  ) {
    Box(contentAlignment = Alignment.Center) { Icon(icon, contentDescription = null, modifier = Modifier.size(24.dp)) }
  }
}
