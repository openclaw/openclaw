package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawPageTitle
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measured
import androidx.compose.ui.layout.ParentDataModifier
import androidx.compose.ui.layout.VerticalAlignmentLine
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val catalogMaxWidth = 680.dp
private val catalogWideWidth = 520.dp
private val catalogCompactWidth = 340.dp
private val LocalCatalogWidth = compositionLocalOf { 374.dp }
private const val CATALOG_LARGE_FONT_SCALE = 1.6f

@Composable
private fun catalogCompact() = LocalCatalogWidth.current <= catalogCompactWidth

@Composable
private fun blankMargin() = LocalCatalogWidth.current * 0.12f

@Composable
internal fun CatalogPage(
  title: String,
  onNavigate: () -> Unit,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  scrollState: ScrollState = rememberScrollState(),
  actions: @Composable RowScope.() -> Unit = {},
  footer: (@Composable () -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column {
      ClawTopBar(title = title, navigation = navigation, onNavigate = onNavigate, titleMaxLines = 2, actions = actions)
      CatalogWidth(modifier = Modifier.weight(1f).fillMaxWidth()) {
        Column(
          modifier = Modifier.fillMaxSize().verticalScroll(scrollState).padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          CatalogColumn(modifier = Modifier.widthIn(max = catalogMaxWidth).fillMaxWidth(), content = content)
        }
      }
      footer?.let {
        Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
          ClawFooter(modifier = Modifier.widthIn(max = catalogMaxWidth + 32.dp), content = it)
        }
      }
    }
  }
}

@Composable
internal fun CatalogWidth(
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  BoxWithConstraints(modifier) {
    CompositionLocalProvider(LocalCatalogWidth provides minOf(maxWidth - 16.dp, catalogMaxWidth), content = content)
  }
}

private class CatalogMargin(
  val top: Dp,
  val bottom: Dp,
) : ParentDataModifier {
  override fun Density.modifyParentData(parentData: Any?): Any = this@CatalogMargin
}

internal fun Modifier.catalogMargin(
  top: Dp = 0.dp,
  bottom: Dp = 0.dp,
): Modifier = this then CatalogMargin(top, bottom)

private object CatalogColumnScope : ColumnScope {
  override fun Modifier.weight(
    weight: Float,
    fill: Boolean,
  ): Modifier = this

  override fun Modifier.align(alignment: Alignment.Horizontal): Modifier = this

  override fun Modifier.alignBy(alignmentLine: VerticalAlignmentLine): Modifier = this

  override fun Modifier.alignBy(alignmentLineBlock: (Measured) -> Int): Modifier = this
}

@Composable
internal fun CatalogColumn(
  modifier: Modifier,
  content: @Composable ColumnScope.() -> Unit,
) {
  Layout(content = { CatalogColumnScope.content() }, modifier = modifier) { measurables, constraints ->
    val childConstraints = constraints.copy(minWidth = 0, minHeight = 0)
    var y = 0
    var previousBottom = 0
    val placements =
      measurables.map { measurable ->
        val margin = measurable.parentData as? CatalogMargin
        y += maxOf(previousBottom, margin?.top?.roundToPx() ?: 0)
        val placeable = measurable.measure(childConstraints)
        val top = y
        y += placeable.height
        previousBottom = margin?.bottom?.roundToPx() ?: 0
        placeable to top
      }
    layout(constraints.maxWidth, y + previousBottom) { placements.forEach { (placeable, top) -> placeable.placeRelative(0, top) } }
  }
}

internal fun Modifier.catalogSoleAction(): Modifier =
  layout { measurable, constraints ->
    val narrow = constraints.hasBoundedWidth && constraints.maxWidth < catalogWideWidth.roundToPx()
    val placeable = measurable.measure(if (narrow) constraints.copy(minWidth = constraints.maxWidth) else constraints)
    layout(placeable.width, placeable.height) { placeable.place(0, 0) }
  }

@Composable
internal fun CatalogIntro(
  title: String,
  detail: String,
  icon: ImageVector? = null,
  leading: (@Composable () -> Unit)? =
    icon?.let {
      { Icon(it, contentDescription = null, modifier = Modifier.size(32.dp), tint = ClawTheme.colors.accent) }
    },
) {
  Row(
    // The title font is taller than its line, so its surplus comes out of the space around it.
    modifier = Modifier.fillMaxWidth().padding(start = 12.dp, top = 17.dp, end = 12.dp, bottom = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(if (catalogCompact()) 12.dp else 16.dp),
  ) {
    leading?.invoke()
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      ClawPageTitle(title, ClawTheme.type.title, maxLines = Int.MAX_VALUE)
      Text(text = detail, style = catalogDetailStyle(), color = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
private fun catalogDetailStyle() = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.sp)

@Composable
private fun catalogSmallStyle() = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp)

@Composable
internal fun CatalogProse(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(
    text = text,
    modifier = modifier.padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 16.dp).widthIn(max = 560.dp),
    style = ClawTheme.type.body.copy(lineHeight = 25.sp),
    color = ClawTheme.colors.text,
  )
}

@Composable
internal fun CatalogWarning(text: String) {
  Row(
    modifier =
      Modifier
        .catalogMargin(8.dp, 8.dp)
        .fillMaxWidth()
        .padding(horizontal = 8.dp)
        .background(ClawTheme.colors.surface, RoundedCornerShape(ClawTheme.radii.card))
        .padding(14.dp),
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_info), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.warning)
    Text(text = text, modifier = Modifier.weight(1f), style = catalogSmallStyle(), color = ClawTheme.colors.text)
  }
}

@Composable
internal fun CatalogFacts(
  items: List<Pair<String, String>>,
  nested: Boolean = false,
) {
  val large = LocalDensity.current.fontScale >= CATALOG_LARGE_FONT_SCALE
  val compact = catalogCompact()
  val rowPadding = if (nested) 4.dp else 8.dp
  val start =
    when {
      !nested || large -> 12.dp
      compact -> 44.dp
      else -> 52.dp
    }
  Column(modifier = Modifier.fillMaxWidth().padding(start = start, top = 4.dp, end = 12.dp, bottom = 12.dp)) {
    items.forEach { (label, value) ->
      if (large) {
        Column(modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(vertical = rowPadding)) {
          CatalogFactLabel(label)
          CatalogFactValue(value)
        }
      } else {
        Row(
          modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(vertical = rowPadding),
          horizontalArrangement = Arrangement.spacedBy(if (compact) 6.dp else 12.dp),
        ) {
          CatalogFactLabel(label, Modifier.fillMaxWidth(0.36f))
          CatalogFactValue(value, Modifier.weight(1f))
        }
      }
    }
  }
}

@Composable
private fun CatalogFactLabel(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(text = text, modifier = modifier, style = catalogSmallStyle(), color = ClawTheme.colors.textMuted)
}

@Composable
private fun CatalogFactValue(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(text = text, modifier = modifier, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.text)
}

@Composable
internal fun CatalogPanel(content: @Composable ColumnScope.() -> Unit) {
  Column(
    modifier =
      Modifier
        .catalogMargin(12.dp, 12.dp)
        .fillMaxWidth()
        .padding(horizontal = 8.dp)
        .background(ClawTheme.colors.surface, RoundedCornerShape(20.dp))
        .padding(4.dp),
    content = content,
  )
}

@Composable
internal fun CatalogRow(
  title: String,
  modifier: Modifier = Modifier,
  detail: CharSequence? = null,
  icon: ImageVector? = null,
  leading: (@Composable () -> Unit)? = icon?.let { { ClawRowIcon(it) } },
  trailing: (@Composable () -> Unit)? = null,
  onClick: (() -> Unit)? = null,
) {
  ClawRow(
    title = title,
    modifier = modifier,
    detail = detail,
    emphasized = true,
    horizontalPadding = catalogRowPadding(),
    spacing = catalogRowSpacing(),
    detailSpacing = 2.dp,
    leading = leading,
    trailing = trailing,
    onClick = onClick,
  )
}

@Composable
internal fun catalogRowPadding(): Dp = if (catalogCompact()) 10.dp else 12.dp

@Composable
internal fun catalogRowSpacing(): Dp = if (catalogCompact()) 10.dp else 16.dp

@Composable
internal fun CatalogSwitchRow(
  title: String,
  detail: String,
  checked: Boolean,
  enabled: Boolean,
  onCheckedChange: (Boolean) -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  CatalogRow(
    title = title,
    detail = detail,
    modifier =
      Modifier
        .clip(shape)
        .clawFocusRing(interactionSource, shape)
        .toggleable(checked, interactionSource, LocalIndication.current, enabled, Role.Switch, onCheckedChange),
    trailing = { ClawSwitch(checked = checked, onCheckedChange = null, enabled = enabled) },
  )
}

@Composable
internal fun CatalogTabs(
  options: List<String>,
  selectedIndex: Int,
  onSelect: (Int) -> Unit,
) {
  val line = ClawTheme.colors.border
  Row(
    modifier =
      Modifier
        .catalogMargin(bottom = 12.dp)
        .fillMaxWidth()
        .padding(horizontal = 8.dp)
        .drawBehind { drawRect(line, topLeft = Offset(0f, size.height - 1.dp.toPx()), size = Size(size.width, 1.dp.toPx())) }
        .padding(bottom = 1.dp)
        .selectableGroup(),
  ) {
    options.forEachIndexed { index, option ->
      val selected = index == selectedIndex
      val interactionSource = remember { MutableInteractionSource() }
      val indicator = if (selected) ClawTheme.colors.accent else Color.Transparent
      Box(
        modifier =
          Modifier
            .weight(1f)
            .heightIn(min = ClawTheme.spacing.touchTarget)
            .clawFocusRing(interactionSource, RoundedCornerShape(ClawTheme.radii.control))
            .selectable(selected, interactionSource, LocalIndication.current, role = Role.Tab) { onSelect(index) }
            .drawBehind {
              val height = 3.dp.toPx()
              val radius = 4.dp.toPx()
              clipRect {
                drawRoundRect(
                  color = indicator,
                  topLeft = Offset(size.width * 0.24f, size.height - height),
                  size = Size(size.width * 0.52f, height + radius),
                  cornerRadius = CornerRadius(radius),
                )
              }
            }.padding(horizontal = 12.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
      ) {
        Text(
          text = option,
          style = ClawTheme.type.label.copy(fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold, lineHeight = 21.sp),
          color = if (selected) ClawTheme.colors.text else ClawTheme.colors.textMuted,
          textAlign = TextAlign.Center,
        )
      }
    }
  }
}

@Composable
internal fun CatalogFilters(content: @Composable RowScope.() -> Unit) {
  Row(
    modifier =
      Modifier
        .catalogMargin(4.dp, 6.dp)
        .fillMaxWidth()
        .horizontalScroll(rememberScrollState())
        .padding(horizontal = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    content = content,
  )
}

@Composable
internal fun CatalogSearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  modifier: Modifier = Modifier,
  containerColor: Color = ClawTheme.colors.surface,
) {
  ClawSearchField(
    value = value,
    onValueChange = onValueChange,
    placeholder = placeholder,
    modifier = modifier.catalogMargin(8.dp, 12.dp).padding(horizontal = 8.dp),
    containerColor = containerColor,
  )
}

@Composable
internal fun CatalogFallback(
  icon: ImageVector?,
  title: String,
  detail: String? = null,
  actions: @Composable ColumnScope.() -> Unit = {},
) {
  Column(
    modifier =
      Modifier
        .catalogMargin(top = blankMargin())
        .fillMaxWidth()
        .heightIn(min = 260.dp)
        .padding(horizontal = 16.dp, vertical = 24.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.Center,
  ) {
    if (icon == null) {
      ClawSpinner(contentDescription = null)
    } else {
      Icon(icon, contentDescription = null, modifier = Modifier.size(36.dp), tint = ClawTheme.colors.textMuted)
    }
    Text(
      text = title,
      modifier = Modifier.padding(top = 12.dp).semantics { heading() },
      style = ClawTheme.type.title.copy(lineHeight = 30.sp, letterSpacing = 0.sp),
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
    )
    detail?.let {
      Text(text = it, modifier = Modifier.padding(top = 12.dp).widthIn(max = 300.dp), style = catalogDetailStyle(), color = ClawTheme.colors.textMuted, textAlign = TextAlign.Center)
    }
    Column(modifier = Modifier.padding(top = 12.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp), content = actions)
  }
}

@Composable
internal fun CatalogBlank(
  icon: ImageVector?,
  title: String,
  actionLabel: String? = null,
  onAction: () -> Unit = {},
) {
  Column(
    modifier =
      Modifier
        .catalogMargin(top = blankMargin())
        .fillMaxWidth()
        .heightIn(min = 260.dp)
        .padding(horizontal = 16.dp, vertical = 24.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
  ) {
    if (icon == null) {
      ClawSpinner(contentDescription = title)
    } else {
      Icon(icon, contentDescription = null, modifier = Modifier.size(38.dp), tint = ClawTheme.colors.textMuted)
      Text(
        text = title,
        modifier = Modifier.semantics { heading() },
        style = ClawTheme.type.section.copy(fontSize = 19.sp, lineHeight = 27.5.sp),
        color = ClawTheme.colors.text,
        textAlign = TextAlign.Center,
      )
      actionLabel?.let { ClawSecondaryButton(it, onAction) }
    }
  }
}

@Composable
internal fun CatalogDivider() {
  HorizontalDivider(modifier = Modifier.catalogMargin(10.dp, 10.dp).padding(horizontal = 12.dp), thickness = 1.dp, color = ClawTheme.colors.border)
}

@Composable
internal fun CatalogDisclosureRow(
  title: String,
  icon: ImageVector,
  expanded: Boolean,
  onToggle: () -> Unit,
) {
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  CatalogRow(
    title = title,
    icon = icon,
    modifier = Modifier.semantics { stateDescription = state },
    onClick = onToggle,
    trailing = {
      Icon(
        ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
        contentDescription = null,
        modifier = Modifier.size(20.dp),
        tint = ClawTheme.colors.textMuted,
      )
    },
  )
}

@Composable
internal fun CatalogSectionLabel(title: String) {
  ClawSectionLabel(title, modifier = Modifier.catalogMargin(20.dp, 6.dp).padding(horizontal = 12.dp))
}

@Composable
internal fun CatalogStatus(
  text: String,
  icon: ImageVector? = null,
  status: ClawStatus = ClawStatus.Neutral,
  actionLabel: String? = null,
  onAction: () -> Unit = {},
) {
  ClawStatusStrip(
    text = text,
    modifier = Modifier.catalogMargin(4.dp, 4.dp).padding(horizontal = 8.dp),
    icon = icon,
    status = status,
    actionLabel = actionLabel,
    onAction = onAction,
  )
}

@Composable
internal fun CatalogDisconnected(
  gatewayName: String,
  connection: GatewayConnectionDisplay,
  onRetry: () -> Unit,
  onOpenConnection: () -> Unit,
  detail: String? = null,
) {
  val reconnecting = connection.problem == null && connection.statusText in setOf("Connecting…", "Reconnecting…")
  CatalogFallback(
    icon = if (reconnecting) null else ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
    title = if (reconnecting) nativeString("Reconnecting to \$gateway", gatewayName) else nativeString("\$gateway is offline", gatewayName),
    detail = detail,
  ) {
    if (!reconnecting) ClawSecondaryButton(nativeString("Retry"), onRetry)
    ClawTextButton(nativeString("Connection settings"), onOpenConnection)
  }
}
