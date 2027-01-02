package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal class ShellLinks(
  val openMenu: (() -> Unit)? = null,
  val openGateway: () -> Unit = {},
  val openFiles: () -> Unit = {},
  val openChat: (sessionKey: String, agentId: String?) -> Unit = { _, _ -> },
  val automationJobId: String? = null,
  val openAutomationFromList: (jobId: String) -> Unit = {},
)

internal val LocalShellLinks = staticCompositionLocalOf { ShellLinks() }

private const val ROW_VALUE_WIDTH = 0.42f
private val pageMaxWidth = 780.dp
private val pairMinWidth = 600.dp

@Composable
internal fun WorkPage(
  title: String,
  onNavigate: () -> Unit,
  modifier: Modifier = Modifier,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  listState: LazyListState = rememberLazyListState(),
  actions: @Composable RowScope.() -> Unit = {},
  floatingAction: (@Composable () -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
  content: LazyListScope.() -> Unit,
) {
  ClawScaffold(modifier = modifier, contentPadding = PaddingValues(0.dp)) {
    Column {
      ClawTopBar(title = title, navigation = navigation, onNavigate = onNavigate, actions = actions)
      BoxWithConstraints(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
        val gutter = if (maxWidth >= pairMinWidth) 24.dp else ClawTheme.spacing.pageGutter
        LazyColumn(
          state = listState,
          modifier = Modifier.widthIn(max = pageMaxWidth + gutter * 2).fillMaxWidth(),
          contentPadding =
            PaddingValues(
              start = gutter,
              end = gutter,
              bottom =
                when {
                  floatingAction != null -> 106.dp
                  footer != null -> 8.dp
                  else -> 12.dp
                },
            ),
          content = content,
        )
        floatingAction?.let { action ->
          Box(
            Modifier
              .align(Alignment.BottomCenter)
              .fillMaxWidth()
              .background(Brush.verticalGradient(0f to Color.Transparent, 0.98f to ClawTheme.colors.canvas))
              .padding(start = 16.dp, top = 14.dp, end = 16.dp, bottom = 16.dp),
            contentAlignment = Alignment.BottomEnd,
          ) { action() }
        }
      }
      footer?.let { WorkFooter(it) }
    }
  }
}

@Composable
private fun WorkFooter(content: @Composable () -> Unit) {
  Column(
    Modifier.fillMaxWidth().padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 16.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) { content() }
}

@Composable
internal fun WorkPair(
  first: @Composable ColumnScope.() -> Unit,
  second: @Composable ColumnScope.() -> Unit,
) {
  BoxWithConstraints {
    if (maxWidth >= pairMinWidth) {
      Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Column(Modifier.weight(1f), content = first)
        Column(Modifier.weight(1f), content = second)
      }
    } else {
      Column {
        first()
        second()
      }
    }
  }
}

@Composable
internal fun WorkRow(
  title: String,
  modifier: Modifier = Modifier,
  detail: CharSequence? = null,
  icon: ImageVector? = null,
  value: String? = null,
  valueColor: Color = ClawTheme.colors.textMuted,
  valueWeight: FontWeight = FontWeight.Medium,
  horizontalPadding: Dp = 12.dp,
  leading: (@Composable () -> Unit)? = icon?.let { { ClawRowIcon(it) } },
  verticalAlignment: Alignment.Vertical = Alignment.CenterVertically,
  trailing: (@Composable () -> Unit)? = value?.let { { WorkRowValue(it, valueColor, valueWeight, top = if (verticalAlignment == Alignment.Top) 2.dp else 0.dp) } },
  onClick: (() -> Unit)? = null,
) {
  ClawRow(
    title = title,
    modifier = modifier,
    detail = detail,
    emphasized = true,
    spacing = 12.dp,
    detailSpacing = 2.dp,
    horizontalPadding = horizontalPadding,
    leading = leading,
    trailing = trailing,
    verticalAlignment = verticalAlignment,
    onClick = onClick,
  )
}

@Composable
private fun WorkRowValue(
  text: String,
  color: Color,
  weight: FontWeight,
  top: Dp,
) {
  Text(
    text,
    Modifier.padding(top = top).layout { measurable, constraints ->
      val width = if (constraints.hasBoundedWidth) (constraints.maxWidth * ROW_VALUE_WIDTH).toInt() else constraints.maxWidth
      val placeable = measurable.measure(constraints.copy(minWidth = 0, maxWidth = width))
      layout(placeable.width, placeable.height) { placeable.place(0, 0) }
    },
    style = ClawTheme.type.label.copy(fontWeight = weight, lineHeight = 21.sp),
    color = color,
    textAlign = TextAlign.End,
  )
}

@Composable
internal fun workDetail(
  text: String,
  warning: String? = null,
): AnnotatedString {
  val color = ClawTheme.colors.warning
  return buildAnnotatedString {
    append(text)
    if (warning != null) {
      if (text.isNotEmpty()) append(" · ")
      withStyle(SpanStyle(color = color, fontWeight = FontWeight.SemiBold)) { append(warning) }
    }
  }
}

@Composable
internal fun WorkSectionLabel(
  title: String,
  top: Dp = 20.dp,
) {
  ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = top, end = 12.dp, bottom = 6.dp))
}

@Composable
internal fun WorkHeading(
  title: String,
  action: @Composable () -> Unit,
) {
  ClawSectionLabel(title, Modifier.padding(start = 12.dp).heightIn(min = ClawTheme.spacing.touchTarget), action = action)
}

@Composable
internal fun WorkBox(content: @Composable () -> Unit) {
  ClawPanel(Modifier.padding(start = 6.dp, top = 6.dp, end = 6.dp, bottom = 12.dp), contentPadding = PaddingValues(4.dp), content = content)
}

@Composable
internal fun WorkBodyText(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(text, modifier.padding(12.dp), style = ClawTheme.type.body, color = ClawTheme.colors.text)
}

@Composable
internal fun WorkNote(text: String) {
  WorkNote(text, Modifier.padding(12.dp))
}

@Composable
internal fun WorkNote(
  text: String,
  modifier: Modifier,
) {
  Text(text, modifier, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
}

@Composable
internal fun WorkCopyRow(
  title: String,
  value: String,
  onCopy: () -> Unit,
) {
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    Modifier
      .fillMaxWidth()
      .clip(shape)
      .background(ClawTheme.colors.codeBg)
      .border(1.dp, ClawTheme.colors.codeBorder, shape)
      .clickable(onClickLabel = nativeString("Copy \${title}", title), onClick = onCopy)
      .heightIn(min = ClawTheme.spacing.row)
      .padding(12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Column(Modifier.weight(1f)) {
      Text(title, style = ClawTheme.type.body, color = ClawTheme.colors.text)
      Text(value, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
    }
    Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_content_copy), contentDescription = null, modifier = Modifier.size(19.dp), tint = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
internal fun WorkSearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
) {
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    modifier = Modifier.fillMaxWidth().padding(8.dp).semantics { contentDescription = placeholder },
    singleLine = true,
    textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
    cursorBrush = SolidColor(ClawTheme.colors.accent),
    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
    decorationBox = { field ->
      Row(
        Modifier
          .heightIn(min = 56.dp)
          .background(ClawTheme.colors.surface, RoundedCornerShape(30.dp))
          .padding(start = 18.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_search), contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.textMuted)
        Box(Modifier.weight(1f)) {
          if (value.isEmpty()) Text(placeholder, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          field()
        }
        if (value.isNotEmpty()) {
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Clear"), { onValueChange("") })
        }
      }
    },
  )
}

@Composable
internal fun WorkActionBar(content: @Composable RowScope.() -> Unit) {
  Surface(
    shape = RoundedCornerShape(30.dp),
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shadowElevation = 3.dp,
  ) {
    Row(Modifier.padding(5.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically, content = content)
  }
}

internal fun ShellLinks.rootNavigation(): ClawTopBarNavigation? = ClawTopBarNavigation.Menu.takeIf { openMenu != null }
