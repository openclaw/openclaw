package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

private const val LARGE_TEXT = 1.6f

@Composable
internal fun connectUsesLargeText(): Boolean = LocalDensity.current.fontScale >= LARGE_TEXT

/**
 * One step of connecting to a Gateway: title, scrolling body and the actions pinned below it.
 * A lone [primary] action fills the width; with [secondary] they sit at opposite ends and stack in large text.
 */
@Composable
internal fun ConnectPage(
  title: String?,
  modifier: Modifier = Modifier,
  onBack: () -> Unit = {},
  actions: @Composable RowScope.() -> Unit = {},
  contentWidth: Dp = 560.dp,
  centered: Boolean = false,
  primary: (@Composable (Modifier) -> Unit)? = null,
  secondary: (@Composable (Modifier) -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  BoxWithConstraints(
    modifier
      .fillMaxSize()
      .background(ClawTheme.colors.canvas)
      .windowInsetsPadding(WindowInsets.safeDrawing),
  ) {
    // With a keyboard or a folded half open there is no room to pin anything, so the title and actions scroll too.
    val pinned = maxHeight >= 360.dp
    val bar: @Composable () -> Unit = {
      title?.let { ClawTopBar(title = it, onNavigate = onBack, titleMaxLines = Int.MAX_VALUE, actions = actions) }
    }
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      if (pinned) bar()
      Column(
        Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
        verticalArrangement = if (centered) Arrangement.Center else Arrangement.Top,
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        if (!pinned) bar()
        SettingsStack(
          Modifier
            .widthIn(max = contentWidth)
            .fillMaxWidth()
            .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
          content = content,
        )
        if (primary != null && !pinned) ConnectActions(primary, secondary)
      }
      if (primary != null && pinned) ConnectActions(primary, secondary)
    }
  }
}

@Composable
private fun ConnectActions(
  primary: @Composable (Modifier) -> Unit,
  secondary: (@Composable (Modifier) -> Unit)?,
) {
  val padding = Modifier.widthIn(max = 560.dp).fillMaxWidth().padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 16.dp)
  when {
    secondary == null -> {
      Box(padding) { primary(Modifier.fillMaxWidth()) }
    }

    connectUsesLargeText() -> {
      Column(padding, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        primary(Modifier.fillMaxWidth())
        secondary(Modifier.fillMaxWidth())
      }
    }

    else -> {
      FlowRow(padding, horizontalArrangement = Arrangement.SpaceBetween, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        secondary(Modifier)
        primary(Modifier)
      }
    }
  }
}

/** What this step is about. Leave [icon] out while something is still in progress. */
@Composable
internal fun ConnectHeading(
  icon: ImageVector?,
  title: String,
  body: String? = null,
  tint: Color = ClawTheme.colors.accent,
  titleColor: Color = ClawTheme.colors.text,
  centered: Boolean = false,
) {
  val margin = if (connectUsesLargeText()) 16.dp else 24.dp
  val align = if (centered) TextAlign.Center else TextAlign.Start
  Column(
    SettingsMargin(top = margin, bottom = margin).then(Modifier.fillMaxWidth().padding(horizontal = 12.dp)),
    horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start,
  ) {
    if (icon == null) {
      ClawSpinner(contentDescription = title, size = 32.dp)
    } else {
      Icon(icon, contentDescription = null, modifier = Modifier.size(36.dp), tint = tint)
    }
    Text(title, Modifier.padding(top = 16.dp).semantics { heading() }, style = connectTitleStyle(), color = titleColor, textAlign = align)
    body?.let { Text(it, Modifier.padding(top = 8.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted, textAlign = align) }
  }
}

@Composable
internal fun connectTitleStyle() = ClawTheme.type.title.copy(fontSize = 24.sp, lineHeight = 30.sp, letterSpacing = (-0.6).sp)

@Composable
internal fun ConnectLabel(
  text: String,
  inset: Dp = 12.dp,
) {
  ClawSectionLabel(text, SettingsMargin(top = 18.dp, bottom = 6.dp).then(Modifier.padding(horizontal = inset)))
}

@Composable
internal fun ConnectNote(
  text: String,
  color: Color = ClawTheme.colors.textMuted,
) {
  Text(text, SettingsMargin(top = 12.dp, bottom = 12.dp).then(Modifier.fillMaxWidth().padding(horizontal = 12.dp)), style = ClawTheme.type.body, color = color)
}

@Composable
private fun commandStyle(
  command: String,
  maxWidth: Int,
): TextStyle {
  val style = ClawTheme.type.mono.copy(lineHeight = 21.7.sp)
  val measurer = rememberTextMeasurer()
  val longest = command.split(' ').maxBy { it.length }
  for (step in 0..4) {
    val candidate = style.copy(fontSize = style.fontSize * (1f - step * 0.05f))
    if (measurer.measure(longest, candidate, softWrap = false).size.width <= maxWidth) return candidate
  }
  return style
}

/** A command to run on the Gateway computer, with a button that copies it. */
@Composable
internal fun ConnectCommand(command: String) {
  val context = LocalContext.current
  val colors = ClawTheme.colors
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    SettingsMargin(top = 8.dp, bottom = 8.dp)
      .then(Modifier.fillMaxWidth())
      .padding(horizontal = 12.dp)
      .background(colors.codeBg, shape)
      .border(1.dp, colors.codeBorder, shape)
      .padding(start = 16.dp, top = 4.dp, end = 4.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    BoxWithConstraints(Modifier.weight(1f)) {
      val style = commandStyle(command, constraints.maxWidth)
      SelectionContainer { Text(command, style = style, color = colors.codeText) }
    }
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
      contentDescription = nativeString("Copy command"),
      onClick = { context.copyTextWithConfirmation("OpenClaw command", command, nativeString("Command copied")) },
      iconSize = 20.dp,
      tint = colors.textMuted,
    )
  }
}

@Composable
internal fun ConnectField(
  label: String,
  value: String,
  onValueChange: (String) -> Unit,
  modifier: Modifier = Modifier,
  placeholder: String = "",
  secret: Boolean = false,
  filled: Boolean = false,
  enabled: Boolean = true,
  keyboardOptions: KeyboardOptions = if (secret) KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false) else KeyboardOptions(autoCorrectEnabled = false),
) {
  val colors = ClawTheme.colors
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  val frame = SettingsMargin(top = 16.dp, bottom = if (filled) 0.dp else 8.dp).then(Modifier.fillMaxWidth())
  Column(
    if (filled) frame.padding(horizontal = 12.dp) else frame.padding(horizontal = 4.dp, vertical = 2.dp),
    verticalArrangement = Arrangement.spacedBy(if (filled) 6.dp else 5.dp),
  ) {
    Text(label, if (filled) Modifier else Modifier.padding(horizontal = 8.dp), style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = colors.textMuted)
    // A String editor keeps its first password semantics, so sensitivity changes need a new one.
    key(secret) {
      val interactionSource = remember { MutableInteractionSource() }
      BasicTextField(
        value = value,
        onValueChange = onValueChange,
        enabled = enabled,
        modifier = modifier.fillMaxWidth().alpha(if (enabled) 1f else 0.5f).semantics { contentDescription = label },
        singleLine = true,
        textStyle = ClawTheme.type.body.copy(color = colors.text),
        cursorBrush = SolidColor(colors.accent),
        keyboardOptions = keyboardOptions,
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        interactionSource = interactionSource,
        decorationBox = { field ->
          Box(
            Modifier
              .fillMaxWidth()
              .heightIn(min = 56.dp)
              .background(if (filled) colors.surface else colors.canvas, shape)
              .then(if (filled) Modifier else Modifier.border(1.dp, colors.textMuted, shape))
              .clawFocusRing(interactionSource, shape)
              .padding(horizontal = if (filled) 14.dp else 16.dp, vertical = 12.dp),
            contentAlignment = Alignment.CenterStart,
          ) {
            if (value.isEmpty()) Text(placeholder, style = ClawTheme.type.body, color = colors.textMuted)
            field()
          }
        },
      )
    }
  }
}

/** What happened, for someone helping with the connection. [report] is copied and must not carry credentials. */
@Composable
internal fun ConnectDetails(
  summary: String,
  report: String,
) {
  val context = LocalContext.current
  var open by rememberSaveable { mutableStateOf(false) }
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  val state = if (open) nativeString("Expanded") else nativeString("Collapsed")
  Column(SettingsMargin(top = 8.dp, bottom = 8.dp).then(Modifier.fillMaxWidth())) {
    Row(
      Modifier
        .fillMaxWidth()
        .clip(shape)
        .clawFocusRing(interactionSource, shape)
        .clickable(interactionSource, LocalIndication.current, role = Role.Button) { open = !open }
        .semantics { stateDescription = state }
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .padding(horizontal = 12.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(nativeString("Connection details"), Modifier.weight(1f), style = ClawTheme.type.label, color = ClawTheme.colors.text)
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(20.dp).rotate(if (open) 180f else 0f), tint = ClawTheme.colors.text)
    }
    if (open) {
      SettingsStack {
        ConnectNote(summary)
        ClawTextButton(
          text = nativeString("Copy details"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
          onClick = { context.copyTextWithConfirmation("OpenClaw gateway diagnostics", report, nativeString("Details copied")) },
        )
      }
    }
  }
}

/** Full-window steps opened over the app. Back and dismissal are the same decision. */
@Composable
internal fun ConnectDialog(
  onDismissRequest: () -> Unit,
  title: String,
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  FoldAwareDialog(onDismissRequest = onDismissRequest, title = title, page = true) {
    val view = LocalView.current
    val light = ClawTheme.colors.canvas.luminance() > 0.5f
    SideEffect {
      val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
      WindowCompat.getInsetsController(window, view).apply {
        isAppearanceLightStatusBars = light
        isAppearanceLightNavigationBars = light
      }
    }
    Box(modifier.fillMaxSize()) { content() }
  }
}

@Composable
internal fun ConnectPanelGroup(content: @Composable () -> Unit) {
  Column(
    SettingsMargin(top = 8.dp, bottom = 8.dp).then(
      Modifier.fillMaxWidth().padding(horizontal = 4.dp).background(ClawTheme.colors.surface, RoundedCornerShape(ClawTheme.radii.panel)),
    ),
  ) { content() }
}

/** One fact on its own surface, such as the address about to be used. */
@Composable
internal fun ConnectPanel(
  icon: ImageVector,
  title: String,
  modifier: Modifier = Modifier,
  detail: String? = null,
) {
  ConnectPanelGroup {
    ClawRow(title, modifier = modifier.padding(vertical = if (detail == null) 0.dp else 0.5.dp), detail = detail, icon = icon, horizontalPadding = 16.dp, spacing = 14.dp)
  }
}

internal class ConnectChoice(
  val title: String,
  val selected: Boolean,
  val detail: String? = null,
  val enabled: Boolean = true,
  val onSelect: () -> Unit,
)

@Composable
internal fun ConnectChoices(choices: List<ConnectChoice>) {
  val colors = ClawTheme.colors
  Column(
    SettingsMargin(top = 8.dp, bottom = 8.dp).then(
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 4.dp)
        .clip(RoundedCornerShape(ClawTheme.radii.panel))
        .background(colors.surface)
        .selectableGroup(),
    ),
  ) {
    choices.forEachIndexed { index, choice ->
      Box {
        val interactionSource = remember { MutableInteractionSource() }
        val large = connectUsesLargeText()
        Row(
          Modifier
            .fillMaxWidth()
            .background(if (choice.selected) colors.accentSoft else Color.Transparent)
            .clawFocusRing(interactionSource, RectangleShape)
            .selectable(choice.selected, interactionSource, LocalIndication.current, choice.enabled, Role.RadioButton, choice.onSelect)
            .alpha(if (choice.enabled) 1f else 0.5f)
            .heightIn(min = ClawTheme.spacing.row)
            .padding(horizontal = if (large) 12.dp else 16.dp, vertical = 13.dp),
          horizontalArrangement = Arrangement.spacedBy(if (large) 8.dp else 14.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(choice.title, style = ClawTheme.type.body, color = if (choice.selected) colors.selectedText else colors.text)
            choice.detail?.let { Text(it, style = ClawTheme.type.caption, color = if (choice.selected) colors.selectedTextMuted else colors.textMuted) }
          }
          Icon(
            ImageVector.vectorResource(if (choice.selected) R.drawable.ic_symbol_radio_button_checked else R.drawable.ic_symbol_radio_button_unchecked),
            contentDescription = null,
            modifier = Modifier.size(22.dp),
            tint = if (choice.selected) colors.selectedAccent else colors.textMuted,
          )
        }
        if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 16.dp), color = colors.border.copy(alpha = colors.border.alpha * 0.64f))
      }
    }
  }
}

/** Every byte of a SHA-256 fingerprint in groups of four, so two copies can be compared without losing the place. */
@Composable
internal fun ConnectFingerprint(
  title: String,
  fingerprint: String,
) {
  val bytes = fingerprint.filter(Char::isLetterOrDigit).uppercase().chunked(2)
  val value = bytes.joinToString(":")
  val groups = bytes.chunked(4).map { it.joinToString(":") }
  ConnectLabel(title)
  Column(
    SettingsMargin(top = 8.dp, bottom = 8.dp).then(
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .background(ClawTheme.colors.codeBg, RoundedCornerShape(ClawTheme.radii.card))
        .padding(12.dp)
        .clearAndSetSemantics { contentDescription = value },
    ),
  ) {
    groups.chunked(2).forEachIndexed { line, pair ->
      FlowRow {
        pair.forEachIndexed { index, group ->
          val last = line * 2 + index == groups.lastIndex
          Text(if (last) group else "$group:", style = ClawTheme.type.mono.copy(lineHeight = 21.7.sp), color = ClawTheme.colors.codeText, softWrap = false)
        }
      }
    }
  }
}

@Composable
internal fun ConnectError(
  text: String,
  modifier: Modifier = Modifier,
) {
  ClawStatusStrip(
    text = text,
    modifier = SettingsMargin(top = 12.dp, bottom = 4.dp).then(modifier.padding(horizontal = 8.dp)),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    status = ClawStatus.Danger,
  )
}
