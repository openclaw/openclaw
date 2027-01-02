package ai.openclaw.app.ui.design

import ai.openclaw.app.uppercaseFirstGraphemeOrNull
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchColors
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.LayoutModifier
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class ClawStatus {
  Neutral,
  Success,
  Warning,
  Danger,
}

internal fun ClawColors.statusColors(
  status: ClawStatus,
  neutral: Color = textMuted,
): Pair<Color, Color> =
  when (status) {
    ClawStatus.Neutral -> neutral to surfaceRaised
    ClawStatus.Success -> success to successSoft
    ClawStatus.Warning -> warning to warningSoft
    ClawStatus.Danger -> danger to dangerSoft
  }

@Composable
internal fun ClawScaffold(
  modifier: Modifier = Modifier,
  contentPadding: PaddingValues = PaddingValues(horizontal = ClawTheme.spacing.sm, vertical = ClawTheme.spacing.xxs),
  contentWindowInsets: WindowInsets = WindowInsets.safeDrawing,
  content: @Composable () -> Unit,
) {
  Box(
    modifier =
      modifier
        .fillMaxSize()
        .background(ClawTheme.colors.canvas)
        .windowInsetsPadding(contentWindowInsets)
        .padding(contentPadding),
  ) {
    content()
  }
}

@Composable
internal fun ClawSectionLabel(
  title: String,
  modifier: Modifier = Modifier,
  action: (@Composable () -> Unit)? = null,
) {
  Row(
    modifier = modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(
      text = title,
      modifier = Modifier.weight(1f, fill = false).semantics { heading() },
      style = ClawTheme.type.groupLabel,
      color = ClawTheme.colors.textMuted,
    )
    action?.invoke()
  }
}

private val buttonPadding = PaddingValues(horizontal = 20.dp, vertical = 8.dp)
private const val DISABLED_ALPHA = 0.5f

@Composable
internal fun Modifier.clawFocusRing(
  interactionSource: InteractionSource,
  shape: Shape,
  color: Color = ClawTheme.colors.accent,
): Modifier {
  val focused by interactionSource.collectIsFocusedAsState()
  return if (focused) border(3.dp, color, shape) else this
}

@Composable
private fun ClawButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier,
  enabled: Boolean,
  icon: ImageVector?,
  loading: Boolean,
  containerColor: Color,
  contentColor: Color,
  contentPadding: PaddingValues,
  edge: Color = Color.Transparent,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.button)
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier =
      modifier
        .semantics { role = Role.Button }
        .alpha(if (enabled) 1f else DISABLED_ALPHA)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clawFocusRing(interactionSource, shape, if (containerColor.alpha == 1f) contentColor else ClawTheme.colors.accent),
    shape = shape,
    color = containerColor,
    contentColor = contentColor,
    border = if (edge == Color.Transparent) null else BorderStroke(1.dp, edge),
    interactionSource = interactionSource,
  ) {
    Row(
      modifier = Modifier.padding(contentPadding),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
      if (loading) {
        ClawSpinner(contentDescription = null, color = contentColor)
      } else if (icon != null) {
        Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(20.dp))
      }
      Text(text = text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), textAlign = TextAlign.Center)
    }
  }
}

@Composable
internal fun ClawPrimaryButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  icon: ImageVector? = null,
  loading: Boolean = false,
  destructive: Boolean = false,
  contentPadding: PaddingValues = buttonPadding,
) {
  val colors = ClawTheme.colors
  ClawButton(
    text = text,
    onClick = onClick,
    modifier = modifier,
    enabled = enabled,
    icon = icon,
    loading = loading,
    containerColor = if (destructive) colors.dangerFill else colors.primary,
    contentColor = if (destructive) colors.onDangerFill else colors.primaryText,
    contentPadding = contentPadding,
    edge = if (destructive) Color.Transparent else colors.primaryEdge,
  )
}

@Composable
internal fun ClawSecondaryButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  icon: ImageVector? = null,
  loading: Boolean = false,
  contentPadding: PaddingValues = buttonPadding,
) {
  ClawButton(text, onClick, modifier, enabled, icon, loading, ClawTheme.colors.accentSoft, ClawTheme.colors.selectedText, contentPadding)
}

@Composable
internal fun ClawTextButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  icon: ImageVector? = null,
  color: Color = ClawTheme.colors.text,
  contentPadding: PaddingValues = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
) {
  ClawButton(text, onClick, modifier, enabled, icon, loading = false, Color.Transparent, color, contentPadding)
}

@Composable
internal fun ClawIconButton(
  icon: ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
) {
  ClawIconTouchTarget(onClick = onClick, enabled = enabled, modifier = modifier) {
    Box(
      modifier =
        Modifier
          .size(ClawTheme.spacing.iconSlot)
          .background(ClawTheme.colors.surfaceRaised, CircleShape)
          .border(1.dp, ClawTheme.colors.border, CircleShape),
      contentAlignment = Alignment.Center,
    ) {
      Icon(icon, contentDescription, Modifier.size(20.dp), tint = ClawTheme.colors.text)
    }
  }
}

@Composable
internal fun ClawPlainIconButton(
  icon: ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  iconSize: Dp = ClawTheme.spacing.icon,
  tint: Color = ClawTheme.colors.text,
) {
  ClawIconTouchTarget(onClick = onClick, enabled = enabled, modifier = modifier) {
    Icon(icon, contentDescription, Modifier.size(iconSize), tint = tint)
  }
}

@Composable
internal fun ClawActionButton(
  icon: ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  neutral: Boolean = false,
  loading: Boolean = false,
  onLongClickLabel: String? = null,
  onLongClick: (() -> Unit)? = null,
) {
  val colors = ClawTheme.colors
  val container =
    when {
      neutral -> colors.text
      enabled -> colors.primary
      else -> colors.surfacePressed
    }
  val content =
    when {
      neutral -> colors.canvas
      enabled -> colors.primaryText
      else -> colors.textMuted
    }
  val edge = if (neutral || !enabled) Color.Transparent else colors.primaryEdge
  ClawIconTouchTarget(onClick = onClick, enabled = enabled, modifier = modifier, disabledAlpha = 1f, onLongClickLabel = onLongClickLabel, onLongClick = onLongClick) {
    Box(Modifier.size(ClawTheme.spacing.control).background(container, CircleShape).border(1.dp, edge, CircleShape), contentAlignment = Alignment.Center) {
      if (loading) {
        ClawSpinner(contentDescription = contentDescription, color = content)
      } else {
        Icon(icon, contentDescription, Modifier.size(if (neutral) 20.dp else 23.dp), tint = content)
      }
    }
  }
}

@Composable
private fun ClawIconTouchTarget(
  onClick: () -> Unit,
  enabled: Boolean,
  modifier: Modifier = Modifier,
  disabledAlpha: Float = DISABLED_ALPHA,
  onLongClickLabel: String? = null,
  onLongClick: (() -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  Box(
    modifier =
      modifier
        .alpha(if (enabled) 1f else disabledAlpha)
        .size(ClawTheme.spacing.touchTarget)
        .clip(CircleShape)
        .clawFocusRing(interactionSource, CircleShape)
        .combinedClickable(
          interactionSource = interactionSource,
          indication = LocalIndication.current,
          enabled = enabled,
          role = Role.Button,
          onLongClickLabel = onLongClickLabel,
          onLongClick = onLongClick,
          onClick = onClick,
        ),
    contentAlignment = Alignment.Center,
    content = { content() },
  )
}

/** Health and readiness labels flow above their status when both cannot fit beside each other. */
@Composable
internal fun ClawStatusRow(
  title: String,
  value: String,
  healthy: Boolean,
  modifier: Modifier = Modifier,
) {
  FlowRow(
    modifier = modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).padding(vertical = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs, Alignment.End),
    verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      text = title,
      style = ClawTheme.type.body,
      color = ClawTheme.colors.text,
      modifier = Modifier.weight(1f),
    )
    ClawStatusPill(
      text = value,
      status = if (healthy) ClawStatus.Success else ClawStatus.Warning,
    )
  }
}

@Composable
internal fun ClawStatusPill(
  text: String,
  status: ClawStatus,
  modifier: Modifier = Modifier,
) {
  val colors = ClawTheme.colors
  val (accentColor, backgroundColor) = colors.statusColors(status)

  Surface(
    modifier = modifier,
    shape = RoundedCornerShape(ClawTheme.radii.row),
    color = backgroundColor,
    border = BorderStroke(1.dp, if (status == ClawStatus.Neutral) colors.border else accentColor.copy(alpha = 0.35f)),
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      Box(
        modifier =
          Modifier
            .size(5.dp)
            .clip(CircleShape)
            .background(accentColor),
      )
      Text(text = text, style = ClawTheme.type.caption, color = colors.text)
    }
  }
}

@Composable
internal fun ClawPill(
  text: String,
  modifier: Modifier = Modifier,
  selected: Boolean = false,
  icon: ImageVector? = null,
  onClick: (() -> Unit)? = null,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  val color = if (selected) ClawTheme.colors.selectedAccent else ClawTheme.colors.textMuted
  Box(
    modifier =
      if (onClick == null) {
        modifier
      } else {
        modifier
          .heightIn(min = ClawTheme.spacing.touchTarget)
          .selectable(selected = selected, interactionSource = interactionSource, indication = null, role = Role.Button, onClick = onClick)
      },
    contentAlignment = Alignment.Center,
    propagateMinConstraints = false,
  ) {
    Row(
      modifier =
        Modifier
          .heightIn(min = ClawTheme.spacing.control)
          .clip(shape)
          .background(if (selected) ClawTheme.colors.accentSoft else Color.Transparent)
          .border(1.dp, if (selected) Color.Transparent else ClawTheme.colors.border, shape)
          .clawFocusRing(interactionSource, shape)
          .indication(interactionSource, LocalIndication.current)
          .padding(horizontal = 14.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      icon?.let { Icon(it, contentDescription = null, modifier = Modifier.size(18.dp), tint = color) }
      Text(text = text, style = ClawTheme.type.label, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
  }
}

@Composable
internal fun ClawSwitch(
  checked: Boolean,
  onCheckedChange: ((Boolean) -> Unit)?,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
) {
  val colors = ClawTheme.colors
  Switch(
    checked = checked,
    onCheckedChange = onCheckedChange,
    modifier = modifier.alpha(if (enabled) 1f else 0.42f),
    enabled = enabled,
    colors = clawSwitchColors(colors),
  )
}

private fun clawSwitchColors(colors: ClawColors) =
  SwitchColors(
    checkedThumbColor = colors.primaryText,
    checkedTrackColor = colors.primary,
    checkedBorderColor = colors.accent,
    checkedIconColor = colors.primary,
    uncheckedThumbColor = colors.textMuted,
    uncheckedTrackColor = Color.Transparent,
    uncheckedBorderColor = colors.textMuted,
    uncheckedIconColor = Color.Transparent,
    disabledCheckedThumbColor = colors.primaryText,
    disabledCheckedTrackColor = colors.primary,
    disabledCheckedBorderColor = colors.accent,
    disabledCheckedIconColor = colors.primary,
    disabledUncheckedThumbColor = colors.textMuted,
    disabledUncheckedTrackColor = Color.Transparent,
    disabledUncheckedBorderColor = colors.textMuted,
    disabledUncheckedIconColor = Color.Transparent,
  )

@Composable
internal fun <T> ClawListPanel(
  items: List<T>,
  modifier: Modifier = Modifier,
  contentPadding: PaddingValues = PaddingValues(horizontal = 16.dp),
  dividerColor: Color = ClawTheme.colors.border.copy(alpha = 0.64f),
  dividerInset: Dp = 0.dp,
  row: @Composable (T) -> Unit,
) {
  ClawPanel(modifier = modifier, contentPadding = contentPadding) {
    ClawSeparatedColumn(items = items, dividerColor = dividerColor, dividerInset = dividerInset, row = row)
  }
}

@Composable
internal fun <T> ClawSeparatedColumn(
  items: List<T>,
  modifier: Modifier = Modifier,
  dividerColor: Color = ClawTheme.colors.border.copy(alpha = 0.64f),
  dividerInset: Dp = 0.dp,
  row: @Composable (T) -> Unit,
) {
  Column(modifier = modifier) {
    items.forEachIndexed { index, item ->
      row(item)
      if (index != items.lastIndex) {
        HorizontalDivider(Modifier.padding(start = dividerInset), color = dividerColor, thickness = 1.dp)
      }
    }
  }
}

internal fun badgeInitials(
  value: String,
  fallback: String,
): String =
  value
    .split(' ', '-', '_')
    .filter { it.isNotBlank() }
    .take(2)
    .mapNotNull { it.uppercaseFirstGraphemeOrNull() }
    .joinToString("")
    .ifBlank { fallback }

@Composable
internal fun ClawTextBadge(
  text: String,
  modifier: Modifier = Modifier,
) {
  Surface(
    modifier = modifier.size(28.dp),
    shape = CircleShape,
    color = ClawTheme.colors.surfacePressed,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    contentColor = ClawTheme.colors.text,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Text(text = text, style = ClawTheme.type.label, color = ClawTheme.colors.text, maxLines = 1)
    }
  }
}

@Composable
internal fun ClawIconBadge(
  icon: ImageVector,
  modifier: Modifier = Modifier,
  size: Dp = 28.dp,
  iconSize: Dp = 14.dp,
  color: Color = ClawTheme.colors.surfacePressed,
  borderColor: Color = ClawTheme.colors.border,
) {
  Surface(
    modifier = modifier.size(size),
    shape = CircleShape,
    color = color,
    border = BorderStroke(1.dp, borderColor),
    contentColor = ClawTheme.colors.text,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(iconSize), tint = ClawTheme.colors.text)
    }
  }
}

private data object BreakableText : LayoutModifier {
  override fun MeasureScope.measure(
    measurable: Measurable,
    constraints: Constraints,
  ): MeasureResult {
    val placeable = measurable.measure(constraints)
    return layout(placeable.width, placeable.height) { placeable.place(0, 0) }
  }

  override fun IntrinsicMeasureScope.minIntrinsicWidth(
    measurable: IntrinsicMeasurable,
    height: Int,
  ): Int = minOf(measurable.minIntrinsicWidth(height), 120.sp.roundToPx())
}

/** Keeps labels together and flows controls below when their intrinsic widths cannot fit. */
@Composable
internal fun ClawListItem(
  title: String,
  modifier: Modifier = Modifier,
  subtitle: String? = null,
  metadata: String? = null,
  maxLines: Int = Int.MAX_VALUE,
  leading: (@Composable () -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
  onClick: (() -> Unit)? = null,
) {
  val rowModifier =
    if (onClick == null) {
      modifier
    } else {
      modifier.clickable(onClick = onClick)
    }

  FlowRow(
    modifier =
      rowModifier
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.row)
        .padding(vertical = 12.dp),
    horizontalArrangement = Arrangement.spacedBy(14.dp, Alignment.End),
    verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
    itemVerticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier = Modifier.weight(1f),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
      leading?.invoke()
      Column(modifier = Modifier.weight(1f).then(BreakableText), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = title,
          style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold),
          color = ClawTheme.colors.text,
          maxLines = maxLines,
          overflow = TextOverflow.Ellipsis,
        )
        listOfNotNull(subtitle, metadata).forEach { detail ->
          Text(
            text = detail,
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
            maxLines = maxLines,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
    trailing?.invoke()
  }
}

@Composable
internal fun ClawRow(
  title: String,
  modifier: Modifier = Modifier,
  detail: CharSequence? = null,
  icon: ImageVector? = null,
  value: String? = null,
  emphasized: Boolean = false,
  selected: Boolean = false,
  enabled: Boolean = true,
  horizontalPadding: Dp = 12.dp,
  spacing: Dp = 16.dp,
  detailSpacing: Dp = 1.dp,
  verticalAlignment: Alignment.Vertical = Alignment.CenterVertically,
  titleFontFamily: FontFamily? = null,
  titleMaxLines: Int = Int.MAX_VALUE,
  leading: (@Composable () -> Unit)? = icon?.let { { ClawRowIcon(it) } },
  trailing: (@Composable () -> Unit)? = value?.let { { ClawRowValue(it) } },
  onClick: (() -> Unit)? = null,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    modifier =
      modifier
        .fillMaxWidth()
        .alpha(if (enabled) 1f else DISABLED_ALPHA)
        .clip(shape)
        .background(if (selected) ClawTheme.colors.accentSoft else Color.Transparent)
        .clawFocusRing(interactionSource, shape)
        .then(
          if (onClick == null) {
            Modifier
          } else {
            Modifier.clickable(interactionSource, LocalIndication.current, enabled = enabled, role = Role.Button, onClick = onClick)
          },
        ).heightIn(min = ClawTheme.spacing.row)
        .padding(horizontal = horizontalPadding, vertical = 12.dp),
    verticalAlignment = verticalAlignment,
    horizontalArrangement = Arrangement.spacedBy(spacing),
  ) {
    leading?.invoke()
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(detailSpacing)) {
      Text(
        text = title,
        style = if (emphasized) ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold) else ClawTheme.type.body,
        fontFamily = titleFontFamily,
        color = if (selected) ClawTheme.colors.selectedText else ClawTheme.colors.text,
        maxLines = titleMaxLines,
        overflow = TextOverflow.Ellipsis,
      )
      detail?.let { Text(it as? AnnotatedString ?: AnnotatedString(it.toString()), style = ClawTheme.type.caption, color = if (selected) ClawTheme.colors.selectedTextMuted else ClawTheme.colors.textMuted) }
    }
    trailing?.invoke()
  }
}

@Composable
internal fun ClawRowIcon(
  icon: ImageVector,
  modifier: Modifier = Modifier,
  tint: Color = ClawTheme.colors.textMuted,
) {
  Box(modifier.width(24.dp), contentAlignment = Alignment.Center) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(ClawTheme.spacing.rowIcon), tint = tint)
  }
}

@Composable
internal fun ClawRowValue(
  text: String,
  modifier: Modifier = Modifier,
  color: Color = ClawTheme.colors.textMuted,
) {
  Text(text, modifier, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), color = color)
}

/** Keeps segmented options on one row unless a caller explicitly opts into wrapping. */
internal fun <T> segmentedControlRows(
  options: List<T>,
  maxOptionsPerRow: Int? = null,
): List<List<T>> {
  if (options.isEmpty()) return emptyList()
  if (maxOptionsPerRow == null || options.size <= maxOptionsPerRow) return listOf(options)
  require(maxOptionsPerRow > 0) { "maxOptionsPerRow must be positive" }

  val rowCount = (options.size + maxOptionsPerRow - 1) / maxOptionsPerRow
  val minimumRowSize = options.size / rowCount
  val largerRowCount = options.size % rowCount
  return List(rowCount) { rowIndex ->
    val startIndex = rowIndex * minimumRowSize + minOf(rowIndex, largerRowCount)
    val rowSize = minimumRowSize + if (rowIndex < largerRowCount) 1 else 0
    options.subList(startIndex, startIndex + rowSize).toList()
  }
}

@Composable
internal fun <T> ClawSegmentedControl(
  options: List<T>,
  selected: T,
  onSelect: (T) -> Unit,
  modifier: Modifier = Modifier,
  enabledOptions: Set<T> = options.toSet(),
  maxOptionsPerRow: Int? = null,
  optionLabel: (T) -> String = { it.toString() },
) {
  val textMeasurer = rememberTextMeasurer()
  val density = LocalDensity.current
  BoxWithConstraints(modifier = modifier) {
    val rowLimit =
      maxOptionsPerRow?.let { limit ->
        val labelWidth = options.maxOfOrNull { textMeasurer.measure(optionLabel(it), ClawTheme.type.label, softWrap = false).size.width } ?: 0
        val optionWidth = labelWidth + with(density) { 27.dp.roundToPx() }
        minOf(limit, (constraints.maxWidth / optionWidth).coerceAtLeast(1))
      }
    val stacked = density.fontScale >= LARGE_FONT_SCALE && maxWidth < 540.dp
    val rows = segmentedControlRows(options, if (stacked) 1 else rowLimit)
    Column(modifier = Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      rows.forEach { rowOptions ->
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
          rowOptions.forEachIndexed { index, option ->
            val active = option == selected
            val enabled = option in enabledOptions
            val interactionSource = remember { MutableInteractionSource() }
            val shape = segmentShape(active, first = index == 0, last = index == rowOptions.lastIndex, stacked = rows.size > 1)
            Box(
              modifier =
                Modifier
                  .weight(1f)
                  .alpha(if (enabled) 1f else DISABLED_ALPHA)
                  .heightIn(min = ClawTheme.spacing.touchTarget)
                  .clip(shape)
                  .background(if (active) ClawTheme.colors.accentSoft else ClawTheme.colors.surface)
                  .clawFocusRing(interactionSource, shape)
                  .selectable(active, interactionSource, LocalIndication.current, enabled, Role.RadioButton) { onSelect(option) }
                  .padding(horizontal = 12.dp, vertical = 8.dp),
              contentAlignment = Alignment.Center,
            ) {
              Text(
                text = optionLabel(option),
                modifier = Modifier.fillMaxWidth(),
                style = ClawTheme.type.label,
                color = if (active) ClawTheme.colors.selectedText else ClawTheme.colors.text,
                textAlign = TextAlign.Center,
              )
            }
          }
        }
      }
    }
  }
}

private fun segmentShape(
  active: Boolean,
  first: Boolean,
  last: Boolean,
  stacked: Boolean,
): RoundedCornerShape {
  val round = if (stacked) 28.dp else 26.dp
  val inner = if (stacked) 12.dp else 8.dp
  val start = if (active || (first && !stacked)) round else inner
  val end = if (active || (last && !stacked)) round else inner
  return RoundedCornerShape(topStart = start, topEnd = end, bottomEnd = end, bottomStart = start)
}

internal val LocalClawFieldOutlined = staticCompositionLocalOf { false }

@Composable
internal fun ClawTextField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  modifier: Modifier = Modifier,
  minLines: Int = 1,
  label: String? = null,
  enabled: Boolean = true,
  secret: Boolean = false,
  maxLines: Int = Int.MAX_VALUE,
  keyboardOptions: KeyboardOptions? = null,
  outlined: Boolean = LocalClawFieldOutlined.current,
) {
  // Compose 1.12's String editor retains its initial password semantics.
  // Recreate it when sensitivity changes; the caller still owns the text.
  key(secret) {
    val fieldModifier =
      if (label == null) modifier else modifier.semantics { contentDescription = label }
    val interactionSource = remember { MutableInteractionSource() }
    BasicTextField(
      value = value,
      onValueChange = onValueChange,
      enabled = enabled,
      interactionSource = interactionSource,
      modifier =
        fieldModifier
          .fillMaxWidth()
          .alpha(if (enabled) 1f else DISABLED_ALPHA),
      textStyle =
        ClawTheme.type.body.copy(
          color = ClawTheme.colors.text,
        ),
      cursorBrush = SolidColor(ClawTheme.colors.accent),
      keyboardOptions =
        keyboardOptions ?: if (secret) KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false) else KeyboardOptions.Default,
      visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
      minLines = minLines,
      maxLines = maxLines,
      decorationBox = { innerTextField ->
        val shape = RoundedCornerShape(ClawTheme.radii.control)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          label?.let {
            Text(text = it, style = ClawTheme.type.label, color = ClawTheme.colors.textMuted)
          }
          Box(
            modifier =
              Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .background(if (outlined) ClawTheme.colors.canvas else ClawTheme.colors.surface, shape)
                .border(1.dp, if (outlined) ClawTheme.colors.textMuted else Color.Transparent, shape)
                .clawFocusRing(interactionSource, shape)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            contentAlignment = if (minLines > 1) Alignment.TopStart else Alignment.CenterStart,
          ) {
            if (value.isEmpty()) {
              Text(text = placeholder, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
            }
            innerTextField()
          }
        }
      },
    )
  }
}

@Composable
internal fun ClawComponentShowcase(modifier: Modifier = Modifier) {
  var selected by rememberSaveable { mutableStateOf("Chat") }
  var prompt by rememberSaveable { mutableStateOf("") }

  ClawScaffold(modifier = modifier) {
    Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.sm)) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(text = "OpenClaw", style = ClawTheme.type.display, color = ClawTheme.colors.text)
          Text(text = "Design system prototype", style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
        }
        ClawStatusPill(text = "Connected", status = ClawStatus.Success)
      }

      ClawSegmentedControl(
        options = listOf("Chat", "Voice", "Threads"),
        selected = selected,
        onSelect = { selected = it },
        modifier = Modifier.fillMaxWidth(),
      )

      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        ClawSectionLabel(title = "Threads")
        ClawListItem(
          title = "Testing testing 1 2 3",
          subtitle = "14 messages · Android",
          metadata = "now",
        )
        ClawListItem(
          title = "Provider setup",
          subtitle = "OpenClaw gateway",
          metadata = "8m",
        )
      }

      ClawTextField(value = prompt, onValueChange = { prompt = it }, placeholder = "Ask OpenClaw anything", minLines = 3)

      Row(horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        ClawPrimaryButton(text = "Start Chat", onClick = {}, modifier = Modifier.weight(1f))
        ClawSecondaryButton(text = "Voice", onClick = {}, modifier = Modifier.weight(1f))
      }

      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawPill(text = "Realtime", selected = true)
        ClawPill(text = "Dictation")
        ClawPill(text = "Screen")
      }

      ClawEmptyState(
        title = "Nothing needs your attention",
        body = "OpenClaw will surface approvals, failed jobs, and channel issues here.",
      )
    }
  }
}
