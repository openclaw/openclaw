package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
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
  maxWidth: Dp = 560.dp,
  centered: Boolean = false,
  primary: (@Composable (Modifier) -> Unit)? = null,
  secondary: (@Composable (Modifier) -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  Column(
    modifier
      .fillMaxSize()
      .background(ClawTheme.colors.canvas)
      .windowInsetsPadding(WindowInsets.safeDrawing)
      .imePadding(),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    title?.let { ClawTopBar(title = it, onNavigate = onBack, titleMaxLines = Int.MAX_VALUE, actions = actions) }
    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
      val viewport = maxHeight
      Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        Box(
          Modifier.widthIn(max = maxWidth).fillMaxWidth().then(if (centered) Modifier.heightIn(min = viewport) else Modifier),
          contentAlignment = Alignment.Center,
        ) {
          SettingsStack(Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, bottom = 12.dp), content = content)
        }
      }
    }
    if (primary != null) ConnectActions(primary, secondary)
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
internal fun ConnectLabel(text: String) {
  ClawSectionLabel(text, SettingsMargin(top = 18.dp, bottom = 6.dp).then(Modifier.padding(horizontal = 12.dp)))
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
        modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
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
