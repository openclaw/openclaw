package ai.openclaw.app.ui.design

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppModalBottomSheet
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SheetState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ClawSheet(
  title: String,
  onDismissRequest: () -> Unit,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
  titleMaxLines: Int = 1,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawSheet(title, onDismissRequest, rememberModalBottomSheetState(skipPartiallyExpanded = true), modifier, onBack, footer, titleMaxLines, content)
}

@ExperimentalMaterial3Api
@Composable
internal fun ClawSheet(
  title: String,
  onDismissRequest: () -> Unit,
  sheetState: SheetState,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
  titleMaxLines: Int = 1,
  content: @Composable ColumnScope.() -> Unit,
) {
  AppModalBottomSheet(
    onDismissRequest = onDismissRequest,
    modifier = modifier,
    sheetState = sheetState,
    containerColor = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
    dragHandle = { ClawSheetHandle() },
  ) {
    onBack?.let { BackHandler(onBack = it) }
    ClawSheetHeader(title, onClose = onDismissRequest, onBack = onBack, titleMaxLines = titleMaxLines)
    Column(
      Modifier
        .fillMaxWidth()
        .weight(1f, fill = false)
        .verticalScroll(rememberScrollState())
        .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
      content = content,
    )
    footer?.let { ClawFooter(content = it) }
    Spacer(Modifier.height(4.dp))
  }
}

@Composable
internal fun ClawSheetHandle(modifier: Modifier = Modifier) {
  Box(modifier.fillMaxWidth().height(48.dp), contentAlignment = Alignment.Center) {
    Box(Modifier.size(width = 32.dp, height = 4.dp).background(ClawTheme.colors.textMuted.copy(alpha = 0.58f), RoundedCornerShape(8.dp)))
  }
}

@Composable
internal fun ClawSheetHeader(
  title: String,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
  titleMaxLines: Int = 1,
) {
  Row(
    modifier = modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = if (onBack == null) 16.dp else 8.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    onBack?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), it) }
    ClawPageTitle(title, ClawTheme.type.title, Modifier.weight(1f).padding(horizontal = 8.dp), titleMaxLines)
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Close"), onClose)
  }
}

@Composable
internal fun ClawFooter(
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  FlowRow(
    modifier = modifier.fillMaxWidth().padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 16.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
    verticalArrangement = Arrangement.spacedBy(8.dp),
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    content()
  }
}
