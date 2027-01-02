package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.ParentDataModifier
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private const val LARGE_TEXT = 1.6f

/** How much room rows have. Large text stacks values under titles; narrow panes tighten padding. */
private data class SettingsDensity(
  val large: Boolean = false,
  val narrow: Boolean = false,
  val hideIcons: Boolean = false,
  val stackSegments: Boolean = false,
  val plain: Boolean = false,
) {
  val rowInset: Dp get() = if (plain || large || narrow) 12.dp else 16.dp
  val rowGap: Dp
    get() =
      when {
        large || narrow -> 10.dp
        plain -> 16.dp
        else -> 14.dp
      }
  val dividerInset: Dp get() = if (hideIcons) 12.dp else 16.dp
  val iconDividerInset: Dp get() = if (large || narrow) 46.dp else 54.dp
}

private val LocalSettingsDensity = compositionLocalOf { SettingsDensity() }

internal data class SettingsMargin(
  val top: Dp,
  val bottom: Dp = 0.dp,
  val firstTop: Dp = top,
) : ParentDataModifier {
  override fun Density.modifyParentData(parentData: Any?): Any = this@SettingsMargin
}

private data class SettingsRowSlot(
  val icon: Boolean,
) : ParentDataModifier {
  override fun Density.modifyParentData(parentData: Any?): Any = this@SettingsRowSlot
}

/** A settings page: title bar, one scrolling column up to 660 dp wide, and optional actions pinned below it. */
@Composable
internal fun SettingsPage(
  title: String,
  onBack: () -> Unit,
  modifier: Modifier = Modifier,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  navigationModifier: Modifier = Modifier,
  actions: @Composable RowScope.() -> Unit = {},
  footer: (@Composable () -> Unit)? = null,
  maxWidth: Dp = 660.dp,
  notice: SettingsNotice? = null,
  scrollState: ScrollState = rememberScrollState(),
  content: @Composable () -> Unit,
) {
  Box(
    modifier
      .fillMaxSize()
      .background(ClawTheme.colors.canvas)
      .windowInsetsPadding(WindowInsets.safeDrawing),
  ) {
    Column(Modifier.fillMaxSize()) {
      ClawTopBar(title = title, navigation = navigation, navigationModifier = navigationModifier, onNavigate = onBack, titleMaxLines = Int.MAX_VALUE, actions = actions)
      BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
        val fontScale = LocalDensity.current.fontScale
        val large = fontScale >= LARGE_TEXT
        val narrow = this.maxWidth <= 350.dp
        val density = SettingsDensity(large = large, narrow = narrow, hideIcons = large && this.maxWidth <= 450.dp, stackSegments = large && this.maxWidth <= 540.dp)
        val gutter =
          when {
            narrow -> 0.dp
            this.maxWidth >= 600.dp -> 16.dp
            else -> 4.dp
          }
        CompositionLocalProvider(LocalSettingsDensity provides density) {
          Column(Modifier.fillMaxSize().verticalScroll(scrollState), horizontalAlignment = Alignment.CenterHorizontally) {
            SettingsStack(
              Modifier
                .padding(horizontal = 8.dp)
                .widthIn(max = maxWidth)
                .fillMaxWidth()
                .padding(start = gutter, top = 4.dp, end = gutter, bottom = 36.dp),
              content = content,
            )
          }
        }
      }
      footer?.let { ClawFooter(content = it) }
    }
    notice?.let { SettingsNoticeBar(it, Modifier.align(Alignment.BottomCenter).padding(bottom = 88.dp)) }
  }
}

/** A short confirmation that floats above a [SettingsPage] and leaves on its own. */
internal class SettingsNotice {
  internal var current by mutableStateOf<Pair<Int, String>?>(null)
    private set

  fun show(text: String) {
    current = (current?.first ?: 0) + 1 to text
  }

  internal fun dismiss() {
    current = null
  }
}

@Composable
private fun SettingsNoticeBar(
  notice: SettingsNotice,
  modifier: Modifier = Modifier,
) {
  val shown = notice.current ?: return
  val accessibility = LocalAccessibilityManager.current
  LaunchedEffect(shown) {
    delay(accessibility?.calculateRecommendedTimeoutMillis(4_000L, containsIcons = false, containsText = true, containsControls = false) ?: 4_000L)
    notice.dismiss()
  }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Text(
    text = shown.second,
    modifier =
      modifier
        .padding(horizontal = 16.dp)
        .fillMaxWidth()
        .semantics { liveRegion = LiveRegionMode.Polite }
        .shadow(4.dp, shape)
        .background(ClawTheme.colors.text, shape)
        .padding(horizontal = 12.dp, vertical = 13.5.dp),
    style = settingsNoteStyle(),
    color = ClawTheme.colors.canvas,
  )
}

/** Stacks blocks so the larger of two neighboring margins wins instead of both adding up. */
@Composable
internal fun SettingsStack(
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  Layout(content, modifier) { measurables, constraints ->
    val children = measurables.map { it.margin() to it.measure(constraints.copy(minHeight = 0)) }.filter { it.second.height > 0 }
    var y = 0
    var pending = 0
    val tops =
      children.mapIndexed { index, (margin, placeable) ->
        y += if (index == 0) margin.firstTop.roundToPx() else maxOf(pending, margin.top.roundToPx())
        pending = margin.bottom.roundToPx()
        y.also { y += placeable.height }
      }
    layout(constraints.maxWidth, y + pending) {
      children.forEachIndexed { index, (_, placeable) -> placeable.placeRelative(0, tops[index]) }
    }
  }
}

private fun Measurable.margin(): SettingsMargin = parentData as? SettingsMargin ?: SettingsMargin(0.dp)

/** Two columns of groups on a wide pane, filled row by row; a single column everywhere else. */
@Composable
internal fun SettingsColumns(content: @Composable () -> Unit) {
  val single = LocalSettingsDensity.current.hideIcons
  Layout(content, SettingsMargin(top = 0.dp).then(Modifier)) { measurables, constraints ->
    val columns = if (!single && constraints.maxWidth >= 552.dp.roundToPx()) 2 else 1
    val gap = 16.dp.roundToPx()
    val width = (constraints.maxWidth - gap * (columns - 1)) / columns
    val placeables = measurables.map { it.measure(Constraints(minWidth = width, maxWidth = width)) }.filter { it.height > 0 }
    var y = 0
    val tops =
      placeables.chunked(columns).map { row ->
        y += 18.dp.roundToPx()
        y.also { y += row.maxOf(Placeable::height) }
      }
    layout(constraints.maxWidth, y) {
      placeables.forEachIndexed { index, placeable -> placeable.placeRelative((index % columns) * (width + gap), tops[index / columns]) }
    }
  }
}

/** Rows that belong together on one rounded surface. Set [exclusive] when they are the choices of one setting. */
@Composable
internal fun SettingsGroup(
  title: String? = null,
  exclusive: Boolean = false,
  content: @Composable () -> Unit,
) {
  val density = LocalSettingsDensity.current
  Column(SettingsMargin(top = if (title == null) 14.dp else 18.dp, firstTop = if (title == null) 0.dp else 6.dp).then(Modifier.fillMaxWidth())) {
    title?.let { ClawSectionLabel(it, Modifier.padding(start = if (density.narrow) 12.dp else 16.dp, end = if (density.narrow) 12.dp else 16.dp, bottom = 6.dp)) }
    SettingsRows(density, exclusive, content)
  }
}

/** Rows directly on the page, for a long list under a [SettingsSearchField]. */
@Composable
internal fun SettingsList(
  exclusive: Boolean = false,
  content: @Composable () -> Unit,
) {
  CompositionLocalProvider(LocalSettingsDensity provides LocalSettingsDensity.current.copy(plain = true)) {
    Column(if (exclusive) Modifier.fillMaxWidth().selectableGroup() else Modifier.fillMaxWidth()) { content() }
  }
}

@Composable
private fun SettingsRows(
  density: SettingsDensity,
  exclusive: Boolean,
  content: @Composable () -> Unit,
) {
  val shape = RoundedCornerShape(ClawTheme.radii.panel)
  val line = ClawTheme.colors.border.copy(alpha = ClawTheme.colors.border.alpha * 0.64f)
  var dividers by remember { mutableStateOf(emptyList<Pair<Int, Dp>>()) }
  Layout(
    content = content,
    modifier =
      Modifier
        .fillMaxWidth()
        .then(if (exclusive) Modifier.selectableGroup() else Modifier)
        .clip(shape)
        .background(ClawTheme.colors.surface)
        .drawWithContent {
          drawContent()
          dividers.forEach { (top, inset) ->
            val start = inset.toPx()
            val end = density.dividerInset.toPx()
            val left = if (layoutDirection == LayoutDirection.Ltr) start else end
            drawRect(line, Offset(left, top.toFloat()), Size(size.width - start - end, 1.dp.toPx()))
          }
        },
  ) { measurables, constraints ->
    val children = measurables.map { it.parentData to it.measure(constraints.copy(minHeight = 0)) }.filter { it.second.height > 0 }
    var y = 0
    val tops =
      children.map { (data, placeable) ->
        val margin = data as? SettingsMargin
        y += margin?.top?.roundToPx() ?: 0
        y.also { y += placeable.height + (margin?.bottom?.roundToPx() ?: 0) }
      }
    dividers =
      children.zipWithNext().mapIndexedNotNull { index, (above, below) ->
        val slot = above.first as? SettingsRowSlot ?: return@mapIndexedNotNull null
        val nextSlot = below.first as? SettingsRowSlot ?: return@mapIndexedNotNull null
        val aligned = !density.hideIcons && slot.icon && nextSlot.icon
        tops[index + 1] to if (aligned) density.iconDividerInset else density.dividerInset
      }
    layout(constraints.maxWidth, y) { children.forEachIndexed { index, (_, placeable) -> placeable.placeRelative(0, tops[index]) } }
  }
}

/** One setting. Give it a [value], the name of its [action] or a [trailing] mark, and [onClick] when it opens or changes something. */
@Composable
internal fun SettingsRow(
  title: String,
  modifier: Modifier = Modifier,
  icon: ImageVector? = null,
  detail: String? = null,
  value: String? = null,
  action: String? = null,
  enabled: Boolean = true,
  titleFontFamily: FontFamily? = null,
  onClick: (() -> Unit)? = null,
  leading: (@Composable () -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
) {
  val interactionSource = remember { MutableInteractionSource() }
  SettingsRowLayout(
    title = title,
    titleFontFamily = titleFontFamily,
    detail = detail,
    icon = icon,
    leading = leading,
    kind = if (trailing == null) SettingsRowKind.Value else SettingsRowKind.Mark,
    enabled = enabled,
    modifier =
      if (onClick == null) {
        modifier.semantics(mergeDescendants = true) {}
      } else {
        modifier
          .clawFocusRing(interactionSource, RoundedCornerShape(ClawTheme.radii.card))
          .clickable(interactionSource, LocalIndication.current, enabled = enabled, role = Role.Button, onClick = onClick)
      },
    trailing =
      trailing ?: (action ?: value)?.takeIf(String::isNotEmpty)?.let { text ->
        {
          Text(
            text,
            style = if (action == null) settingsValueStyle() else settingsValueStyle().copy(fontWeight = FontWeight.Bold),
            color = if (action == null) ClawTheme.colors.textMuted else ClawTheme.colors.text,
            textAlign = if (LocalSettingsDensity.current.large) TextAlign.Start else TextAlign.End,
          )
        }
      },
  )
}

/** A row that opens one thing, with a second [action] beside it. The action moves below when both cannot fit. */
@Composable
internal fun SettingsActionRow(
  title: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  detail: String? = null,
  trailing: (@Composable () -> Unit)? = null,
  action: (@Composable () -> Unit)? = null,
) {
  val interactionSource = remember { MutableInteractionSource() }
  Layout(
    modifier = SettingsRowSlot(icon = false).then(Modifier.fillMaxWidth().padding(end = if (action == null) 0.dp else 4.dp)),
    content = {
      SettingsRowLayout(
        title = title,
        detail = detail,
        icon = null,
        kind = SettingsRowKind.Mark,
        enabled = true,
        modifier =
          modifier
            .clawFocusRing(interactionSource, RoundedCornerShape(ClawTheme.radii.card))
            .clickable(interactionSource, LocalIndication.current, role = Role.Button, onClick = onClick),
        endInset = 8.dp.takeIf { action != null },
        trailing = trailing,
      )
      action?.invoke()
    },
  ) { measurables, constraints ->
    val width = constraints.maxWidth
    val button = measurables.getOrNull(1)?.measure(Constraints(maxWidth = width))
    val beside = button != null && width - button.width >= (208.dp * fontScale).roundToPx()
    val row = measurables.first().measure(Constraints.fixedWidth(if (beside) width - button.width else width))
    val height = if (beside) maxOf(row.height, button.height) else row.height + (button?.height ?: 0)
    layout(width, height) {
      row.placeRelative(0, if (beside) (height - row.height) / 2 else 0)
      button?.placeRelative(width - button.width, if (beside) (height - button.height) / 2 else row.height)
    }
  }
}

@Composable
private fun settingsValueStyle() = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 18.9.sp)

/** A setting that is on or off. The whole row toggles. */
@Composable
internal fun SettingsSwitchRow(
  title: String,
  checked: Boolean,
  onCheckedChange: (Boolean) -> Unit,
  modifier: Modifier = Modifier,
  icon: ImageVector? = null,
  detail: String? = null,
  enabled: Boolean = true,
  leading: (@Composable () -> Unit)? = null,
) {
  val interactionSource = remember { MutableInteractionSource() }
  SettingsRowLayout(
    title = title,
    detail = detail,
    icon = icon,
    leading = leading,
    kind = SettingsRowKind.Control,
    enabled = true,
    modifier =
      modifier
        .clawFocusRing(interactionSource, RoundedCornerShape(ClawTheme.radii.card))
        .toggleable(checked, interactionSource, LocalIndication.current, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange),
    trailing = { ClawSwitch(checked = checked, onCheckedChange = null, enabled = enabled) },
  )
}

/** One of several exclusive choices. Put the choices of one setting in a [SettingsGroup] of their own. */
@Composable
internal fun SettingsRadioRow(
  title: String,
  selected: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  detail: String? = null,
  icon: ImageVector? = null,
  enabled: Boolean = true,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val colors = ClawTheme.colors
  SettingsRowLayout(
    title = title,
    detail = detail,
    icon = icon,
    selected = selected,
    kind = SettingsRowKind.Control,
    enabled = enabled,
    modifier =
      modifier
        .background(if (selected && !LocalSettingsDensity.current.plain) colors.accentSoft else Color.Transparent)
        .clawFocusRing(interactionSource, RoundedCornerShape(ClawTheme.radii.card))
        .selectable(selected, interactionSource, LocalIndication.current, enabled = enabled, role = Role.RadioButton, onClick = onClick),
    trailing = {
      Icon(
        ImageVector.vectorResource(if (selected) R.drawable.ic_symbol_radio_button_checked else R.drawable.ic_symbol_radio_button_unchecked),
        contentDescription = null,
        modifier = Modifier.size(22.dp),
        tint = if (selected) colors.selectedAccent else colors.textMuted,
      )
    },
  )
}

private enum class SettingsRowKind { Value, Mark, Control }

private enum class SettingsRowPart { Icon, Title, Detail, Trailing }

@Composable
private fun SettingsRowLayout(
  title: String,
  detail: String?,
  icon: ImageVector?,
  kind: SettingsRowKind,
  enabled: Boolean,
  modifier: Modifier,
  selected: Boolean = false,
  titleFontFamily: FontFamily? = null,
  leading: (@Composable () -> Unit)? = null,
  endInset: Dp? = null,
  leadingIsIcon: Boolean = leading != null,
  trailing: (@Composable () -> Unit)?,
) {
  val density = LocalSettingsDensity.current
  val colors = ClawTheme.colors
  Layout(
    modifier =
      SettingsRowSlot(icon = icon != null || leadingIsIcon)
        .then(modifier)
        .fillMaxWidth()
        .alpha(if (enabled) 1f else 0.5f)
        .heightIn(min = ClawTheme.spacing.row)
        .padding(start = density.rowInset, end = endInset ?: density.rowInset)
        .padding(vertical = if (density.large) 16.dp else 12.dp),
    content = {
      if (!density.hideIcons) {
        if (leading != null) {
          Box(Modifier.layoutId(SettingsRowPart.Icon)) { leading() }
        } else if (icon != null) {
          ClawRowIcon(icon, Modifier.layoutId(SettingsRowPart.Icon), tint = if (selected) colors.selectedTextMuted else colors.textMuted)
        }
      }
      Text(
        text = title,
        modifier = Modifier.layoutId(SettingsRowPart.Title),
        style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold),
        fontFamily = titleFontFamily,
        color = if (selected) colors.selectedText else colors.text,
      )
      detail?.takeIf(String::isNotEmpty)?.let {
        Text(
          text = it,
          modifier = Modifier.layoutId(SettingsRowPart.Detail),
          style = ClawTheme.type.caption.copy(lineHeight = 18.2.sp),
          color = if (selected) colors.selectedTextMuted else colors.textMuted,
        )
      }
      trailing?.let { Box(Modifier.layoutId(SettingsRowPart.Trailing)) { it() } }
    },
  ) { measurables, constraints ->
    fun part(part: SettingsRowPart) = measurables.firstOrNull { it.layoutId == part }
    val loose = Constraints(maxWidth = constraints.maxWidth)
    val gap = density.rowGap.roundToPx()
    val iconPlaceable = part(SettingsRowPart.Icon)?.measure(loose)
    val start = iconPlaceable?.let { it.width + gap } ?: 0
    val available = (constraints.maxWidth - start).coerceAtLeast(0)
    val titlePart = checkNotNull(part(SettingsRowPart.Title))
    val detailPart = part(SettingsRowPart.Detail)
    val trailingPart = part(SettingsRowPart.Trailing)
    val detailGap = (if (density.plain) 1.dp else 2.dp).roundToPx()

    val below =
      trailingPart != null && kind == SettingsRowKind.Value &&
        (
          density.large ||
            (density.narrow && titlePart.minIntrinsicWidth(Constraints.Infinity) + gap + trailingPart.maxIntrinsicWidth(Constraints.Infinity) > available)
        )
    val trailingLimit =
      when {
        below -> available
        kind == SettingsRowKind.Value && !density.narrow -> (constraints.maxWidth * 0.42f).toInt()
        else -> available
      }
    // A value takes only the width it needs, so its end-aligned text never sits outside its own box.
    val trailingWidth = if (kind == SettingsRowKind.Value) trailingPart?.maxIntrinsicWidth(Constraints.Infinity)?.coerceAtMost(trailingLimit) else null
    val trailingPlaceable = trailingPart?.measure(if (trailingWidth == null) Constraints(maxWidth = trailingLimit) else Constraints(minWidth = trailingWidth, maxWidth = trailingWidth))
    val textWidth = if (below || trailingPlaceable == null) available else (available - trailingPlaceable.width - gap).coerceAtLeast(0)
    val detailAcross = density.hideIcons && kind == SettingsRowKind.Control
    val titlePlaceable = titlePart.measure(Constraints(maxWidth = textWidth))
    val detailPlaceable = detailPart?.measure(Constraints(maxWidth = if (detailAcross) constraints.maxWidth else textWidth))

    if (detailAcross && detailPlaceable != null) {
      val top = maxOf(titlePlaceable.height, trailingPlaceable?.height ?: 0)
      val height = maxOf(constraints.minHeight, top + 4.dp.roundToPx() + detailPlaceable.height)
      layout(constraints.maxWidth, height) {
        titlePlaceable.placeRelative(0, (top - titlePlaceable.height) / 2)
        trailingPlaceable?.placeRelative(constraints.maxWidth - trailingPlaceable.width, (top - trailingPlaceable.height) / 2)
        detailPlaceable.placeRelative(0, height - detailPlaceable.height)
      }
    } else {
      val textHeight = titlePlaceable.height + (detailPlaceable?.let { it.height + detailGap } ?: 0)
      val valueGap = 3.dp.roundToPx()
      val contentHeight = if (below && trailingPlaceable != null) textHeight + valueGap + trailingPlaceable.height else maxOf(textHeight, iconPlaceable?.height ?: 0, trailingPlaceable?.height ?: 0)
      val height = maxOf(constraints.minHeight, contentHeight)
      layout(constraints.maxWidth, height) {
        val blockTop = (height - contentHeight) / 2
        val textTop = if (below) blockTop else (height - textHeight) / 2
        val iconBand = if (below) textHeight else height
        iconPlaceable?.placeRelative(0, (if (below) blockTop else 0) + (iconBand - iconPlaceable.height) / 2)
        titlePlaceable.placeRelative(start, textTop)
        detailPlaceable?.placeRelative(start, textTop + titlePlaceable.height + detailGap)
        trailingPlaceable?.let {
          when {
            !below -> it.placeRelative(constraints.maxWidth - it.width, (height - it.height) / 2)
            density.large -> it.placeRelative(start, blockTop + textHeight + valueGap)
            else -> it.placeRelative(constraints.maxWidth - it.width, blockTop + textHeight + valueGap)
          }
        }
      }
    }
  }
}

/** Names a control that is not a [SettingsGroup]. */
@Composable
internal fun SettingsLabel(text: String) {
  ClawSectionLabel(text, SettingsMargin(top = 18.dp, bottom = 6.dp).then(Modifier.padding(horizontal = if (LocalSettingsDensity.current.narrow) 12.dp else 16.dp)))
}

/** Two or three short exclusive choices side by side, stacked when large text needs the width. */
@Composable
internal fun <T> SettingsSegments(
  options: List<T>,
  selected: T,
  onSelect: (T) -> Unit,
  label: (T) -> String,
) {
  val stacked = LocalSettingsDensity.current.stackSegments
  val margin = SettingsMargin(top = 2.dp, bottom = 2.dp).then(Modifier.fillMaxWidth().padding(horizontal = 4.dp).selectableGroup())
  if (stacked) {
    Column(margin, verticalArrangement = Arrangement.spacedBy(3.dp)) {
      options.forEach { SettingsSegment(label(it), it == selected, RoundedCornerShape(12.dp), Modifier.fillMaxWidth()) { onSelect(it) } }
    }
  } else {
    Row(margin.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
      options.forEachIndexed { index, option ->
        val start = if (index == 0) 26.dp else 8.dp
        val end = if (index == options.lastIndex) 26.dp else 8.dp
        SettingsSegment(label(option), option == selected, RoundedCornerShape(start, end, end, start), Modifier.weight(1f).fillMaxHeight()) { onSelect(option) }
      }
    }
  }
}

@Composable
private fun SettingsSegment(
  text: String,
  selected: Boolean,
  restingShape: Shape,
  modifier: Modifier,
  onClick: () -> Unit,
) {
  val colors = ClawTheme.colors
  val interactionSource = remember { MutableInteractionSource() }
  val shape = if (selected) RoundedCornerShape(26.dp) else restingShape
  val color = if (selected) colors.selectedText else colors.text
  Row(
    modifier
      .clip(shape)
      .background(if (selected) colors.accentSoft else colors.surface)
      .clawFocusRing(interactionSource, shape)
      .selectable(selected, interactionSource, LocalIndication.current, role = Role.RadioButton, onClick = onClick)
      .heightIn(min = ClawTheme.spacing.touchTarget)
      .padding(horizontal = if (LocalSettingsDensity.current.narrow) 4.dp else 12.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (selected) Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(18.dp), tint = color)
    Text(text, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = color, textAlign = TextAlign.Center)
  }
}

/** Quiet explanation under a group. Set [live] when it reports a state that changes while the page is open. */
@Composable
internal fun SettingsNote(
  text: String,
  modifier: Modifier = Modifier,
  live: Boolean = false,
  leading: (@Composable () -> Unit)? = null,
) {
  Row(
    SettingsMargin(top = 8.dp, bottom = 12.dp).then(modifier).fillMaxWidth().padding(horizontal = 12.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    leading?.invoke()
    Text(
      text = text,
      modifier = if (live) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier,
      style = settingsNoteStyle(),
      color = ClawTheme.colors.textMuted,
    )
  }
}

/** Places a status strip on the page or among the rows of a group. */
@Composable
internal fun SettingsStatus(content: @Composable () -> Unit) {
  Box(SettingsMargin(top = 4.dp, bottom = 4.dp).then(Modifier.fillMaxWidth().padding(horizontal = 8.dp))) { content() }
}

@Composable
private fun settingsNoteStyle() = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp)

/** Body text a person has to read before acting. */
@Composable
internal fun SettingsCopy(
  text: String,
  modifier: Modifier = Modifier,
) {
  Text(
    text = text,
    modifier = SettingsMargin(top = 12.dp, bottom = 12.dp).then(modifier).fillMaxWidth().padding(horizontal = 12.dp),
    style = ClawTheme.type.body.copy(lineHeight = 24.8.sp),
    color = ClawTheme.colors.text,
  )
}

/** Selectable monospace text, kept exactly as given. Use [plain] for long documents instead of commands. */
@Composable
internal fun SettingsCode(
  text: String,
  modifier: Modifier = Modifier,
  plain: Boolean = false,
) {
  val colors = ClawTheme.colors
  val shape = RoundedCornerShape(18.dp)
  SelectionContainer(
    SettingsMargin(top = 8.dp, bottom = 8.dp)
      .then(modifier)
      .fillMaxWidth()
      .background(if (plain) colors.surface else colors.codeBg, shape)
      .then(if (plain) Modifier else Modifier.border(1.dp, colors.codeBorder, shape))
      .padding(if (LocalSettingsDensity.current.hideIcons) 12.dp else 16.dp),
  ) {
    Text(text, style = ClawTheme.type.mono.copy(lineHeight = 22.4.sp), color = if (plain) colors.text else colors.codeText)
  }
}

/** The question a confirmation page asks, above its actions. */
@Composable
internal fun SettingsPrompt(
  icon: ImageVector,
  title: String,
  text: String,
) {
  Column(Modifier.fillMaxWidth().padding(start = 12.dp, top = if (LocalSettingsDensity.current.hideIcons) 8.dp else 24.dp, end = 12.dp, bottom = 22.dp)) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(32.dp), tint = ClawTheme.colors.accent)
    Text(
      text = title,
      modifier = Modifier.padding(top = 18.dp).semantics { heading() },
      style = ClawTheme.type.title.copy(lineHeight = 28.4.sp, letterSpacing = 0.sp),
      color = ClawTheme.colors.text,
    )
    Text(text, Modifier.padding(top = 10.dp), style = ClawTheme.type.body.copy(lineHeight = 24.8.sp), color = ClawTheme.colors.textMuted)
  }
}

/** Counts at the top of a page, each above its label. */
@Composable
internal fun SettingsMetrics(items: List<Pair<String, String>>) {
  val density = LocalSettingsDensity.current
  val number = ClawTheme.type.section.copy(fontSize = 26.sp, lineHeight = 33.3.sp, fontFeatureSettings = TABULAR_TEXT_FEATURES)
  if (density.hideIcons) {
    Column(SettingsMargin(top = 4.dp, bottom = 12.dp).then(Modifier.fillMaxWidth().padding(top = 10.dp, bottom = 4.dp)), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      items.forEach { (label, value) ->
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp).semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(label, Modifier.weight(1f).alignByBaseline(), style = settingsNoteStyle(), color = ClawTheme.colors.textMuted)
          Text(value, Modifier.alignByBaseline(), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        }
      }
    }
    return
  }
  val fontScale = LocalDensity.current.fontScale
  Layout(
    modifier = SettingsMargin(top = 4.dp, bottom = 12.dp).then(Modifier.fillMaxWidth().padding(start = 6.dp, top = 10.dp, end = 6.dp, bottom = 4.dp)),
    content = {
      items.forEach { (label, value) ->
        Column(Modifier.semantics(mergeDescendants = true) {}, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(3.dp)) {
          Text(value, style = number, color = ClawTheme.colors.text)
          Text(label, style = settingsNoteStyle(), color = ClawTheme.colors.textMuted, textAlign = TextAlign.Center)
        }
      }
    },
  ) { measurables, constraints ->
    val gap = 6.dp.roundToPx()
    val minimum = (74.dp * fontScale).roundToPx()
    val columns = if (density.large) 2 else ((constraints.maxWidth + gap) / (minimum + gap)).coerceIn(1, measurables.size.coerceAtLeast(1))
    val width = (constraints.maxWidth - gap * (columns - 1)) / columns
    val rows = measurables.map { it.measure(Constraints(minWidth = width, maxWidth = width)) }.chunked(columns)
    val rowGap = 12.dp.roundToPx()
    val height = rows.sumOf { row -> row.maxOf(Placeable::height) } + rowGap * (rows.size - 1).coerceAtLeast(0)
    layout(constraints.maxWidth, height) {
      var y = 0
      rows.forEach { row ->
        row.forEachIndexed { index, placeable -> placeable.placeRelative(index * (width + gap), y) }
        y += row.maxOf(Placeable::height) + rowGap
      }
    }
  }
}

/** Optional detail that starts closed. */
@Composable
internal fun SettingsDisclosure(
  title: String,
  content: @Composable () -> Unit,
) {
  var open by rememberSaveable(title) { mutableStateOf(false) }
  val turn by animateFloatAsState(if (open) 180f else 0f)
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  val state = nativeString(if (open) "Expanded" else "Collapsed")
  Column(SettingsMargin(top = 16.dp, bottom = 16.dp).then(Modifier.fillMaxWidth().padding(horizontal = 4.dp))) {
    Row(
      Modifier
        .fillMaxWidth()
        .clip(shape)
        .clawFocusRing(interactionSource, shape)
        .clickable(interactionSource, LocalIndication.current, role = Role.Button) { open = !open }
        .semantics { stateDescription = state }
        .heightIn(min = ClawTheme.spacing.row)
        .padding(12.dp),
      horizontalArrangement = Arrangement.spacedBy(16.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(title, Modifier.weight(1f), style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.text)
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(20.dp).rotate(turn), tint = ClawTheme.colors.textMuted)
    }
    if (open) SettingsStack(content = content)
  }
}

/** Filters the list below it. */
@Composable
internal fun SettingsSearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  modifier: Modifier = Modifier,
) {
  ClawSearchField(value, onValueChange, placeholder, SettingsMargin(top = 8.dp, bottom = 8.dp).then(modifier))
}

/** An editable value with its label above and any problem below. */
@Composable
internal fun SettingsField(
  label: String,
  value: String,
  onValueChange: (String) -> Unit,
  modifier: Modifier = Modifier,
  placeholder: String = "",
  error: String? = null,
  keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
  keyboardActions: KeyboardActions = KeyboardActions.Default,
) {
  val colors = ClawTheme.colors
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  Column(SettingsMargin(top = 16.dp, bottom = 8.dp).then(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp))) {
    Text(label, Modifier.padding(horizontal = 8.dp), style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = colors.textMuted)
    BasicTextField(
      value = value,
      onValueChange = onValueChange,
      modifier =
        modifier.padding(top = 5.dp).fillMaxWidth().semantics {
          contentDescription = label
          error?.let(::error)
        },
      singleLine = true,
      textStyle = ClawTheme.type.body.copy(color = colors.text),
      cursorBrush = SolidColor(colors.accent),
      keyboardOptions = keyboardOptions,
      keyboardActions = keyboardActions,
      interactionSource = interactionSource,
      decorationBox = { field ->
        Box(
          Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .background(colors.canvas, shape)
            .border(1.dp, if (error == null) colors.textMuted else colors.danger, shape)
            .clawFocusRing(interactionSource, shape)
            .padding(horizontal = 16.dp, vertical = 12.dp),
          contentAlignment = Alignment.CenterStart,
        ) {
          if (value.isEmpty()) Text(placeholder, style = ClawTheme.type.body, color = colors.textMuted)
          field()
        }
      },
    )
    error?.let {
      Text(it, Modifier.padding(start = 8.dp, top = 8.dp, end = 8.dp).semantics { liveRegion = LiveRegionMode.Assertive }, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp), color = colors.danger)
    }
  }
}

/** Version or copyright text that closes a page. */
@Composable
internal fun SettingsClosingLine(text: String) {
  Text(
    text = text,
    modifier = SettingsMargin(top = 20.dp, bottom = 4.dp).then(Modifier.fillMaxWidth()),
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal, lineHeight = 20.3.sp, fontFeatureSettings = TABULAR_TEXT_FEATURES),
    color = ClawTheme.colors.textMuted,
    textAlign = TextAlign.Center,
  )
}
