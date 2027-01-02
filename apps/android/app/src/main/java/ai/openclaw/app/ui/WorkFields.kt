package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties

private val fieldShape = RoundedCornerShape(14.dp)

@Composable
internal fun WorkFieldGroup(
  top: Dp = 10.dp,
  content: @Composable () -> Unit,
) {
  Column(Modifier.padding(start = 8.dp, top = top, end = 8.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { content() }
}

@Composable
internal fun WorkField(
  label: String,
  value: String,
  onValueChange: (String) -> Unit,
  modifier: Modifier = Modifier,
  placeholder: String = "",
  enabled: Boolean = true,
  readOnly: Boolean = false,
  error: String? = null,
  minLines: Int = 1,
  keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val style = ClawTheme.type.body.copy(color = ClawTheme.colors.text)
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    modifier =
      modifier.fillMaxWidth().semantics {
        contentDescription = label
        if (error != null) error(error)
      },
    enabled = enabled,
    readOnly = readOnly,
    textStyle = style,
    singleLine = minLines == 1,
    minLines = minLines,
    maxLines = if (minLines == 1) 1 else 7,
    keyboardOptions = keyboardOptions,
    cursorBrush = SolidColor(ClawTheme.colors.accent),
    interactionSource = interactionSource,
    decorationBox = { field ->
      WorkFieldFrame(
        label = label,
        modifier = Modifier.clawFocusRing(interactionSource, fieldShape),
        invalid = error != null,
      ) {
        Box(Modifier.heightIn(min = 28.dp), contentAlignment = if (minLines == 1) Alignment.CenterStart else Alignment.TopStart) {
          if (value.isEmpty()) Text(placeholder, style = style, color = ClawTheme.colors.textMuted)
          field()
        }
      }
    },
  )
}

@Composable
internal fun WorkFieldFrame(
  label: String,
  modifier: Modifier = Modifier,
  invalid: Boolean = false,
  horizontalPadding: Dp = 14.dp,
  content: @Composable () -> Unit,
) {
  Column(
    modifier
      .fillMaxWidth()
      .heightIn(min = 64.dp)
      .background(ClawTheme.colors.surface, fieldShape)
      .then(if (invalid) Modifier.border(1.dp, ClawTheme.colors.danger, fieldShape) else Modifier)
      .padding(horizontal = horizontalPadding, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
  ) {
    Text(label, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.textMuted)
    content()
  }
}

@Composable
internal fun <T> WorkPicker(
  label: String,
  options: List<T>,
  selected: T,
  onSelect: (T) -> Unit,
  enabled: Boolean = true,
  optionLabel: (T) -> String,
) {
  var open by remember { mutableStateOf(false) }
  val value = optionLabel(selected)
  Box {
    Row(
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(enabled = enabled) { open = true }
        .semantics {
          role = Role.DropdownList
          stateDescription = value
        }.heightIn(min = 56.dp)
        .padding(horizontal = 12.dp, vertical = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(label, style = ClawTheme.type.body, color = ClawTheme.colors.text)
      Text(value, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.accent, textAlign = TextAlign.End)
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.padding(end = 2.dp).size(20.dp), tint = ClawTheme.colors.textMuted)
    }
    Box(Modifier.align(Alignment.BottomEnd)) {
      AppDropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = ClawTheme.colors.surfaceRaised) {
        options.forEach { option ->
          WorkRow(
            title = optionLabel(option),
            modifier = Modifier.widthIn(min = 220.dp),
            trailing =
              if (option == selected) {
                { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = nativeString("Selected"), modifier = Modifier.size(20.dp), tint = ClawTheme.colors.accent) }
              } else {
                null
              },
            onClick = {
              open = false
              onSelect(option)
            },
          )
        }
      }
    }
  }
}

@Composable
internal fun WorkSwitchRow(
  label: String,
  checked: Boolean,
  onCheckedChange: (Boolean) -> Unit,
  enabled: Boolean = true,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange)
      .heightIn(min = 62.dp)
      .padding(horizontal = 12.dp, vertical = 4.dp),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(label, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
    ClawSwitch(checked = checked, onCheckedChange = null, enabled = enabled)
  }
}

@Composable
internal fun WorkDisclosure(
  title: String,
  expanded: Boolean,
  onToggle: () -> Unit,
  content: @Composable () -> Unit,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(onClick = onToggle)
      .semantics {
        role = Role.Button
        stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
      }.heightIn(min = 52.dp)
      .padding(horizontal = 12.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_tune), contentDescription = null, modifier = Modifier.size(21.dp), tint = ClawTheme.colors.text)
    Text(title, Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_expand_more), contentDescription = null, modifier = Modifier.size(20.dp).rotate(if (expanded) 180f else 0f), tint = ClawTheme.colors.text)
  }
  if (expanded) content()
}

@Composable
internal fun WorkDivider() {
  HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
}

@Composable
internal fun WorkCommitButton(
  text: String,
  enabled: Boolean,
  loading: Boolean,
  onClick: () -> Unit,
) {
  val size = Modifier.widthIn(min = 114.dp)
  if (enabled || loading) {
    ClawPrimaryButton(text, onClick = { if (!loading) onClick() }, modifier = size, loading = loading)
    return
  }
  Box(
    size
      .heightIn(min = ClawTheme.spacing.touchTarget)
      .background(ClawTheme.colors.surfacePressed, RoundedCornerShape(ClawTheme.radii.button))
      .semantics(mergeDescendants = true) {
        role = Role.Button
        disabled()
      }.padding(horizontal = 20.dp, vertical = 8.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(text, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.textMuted)
  }
}

@Composable
internal fun WorkDialog(
  title: String,
  text: String,
  dismissLabel: String,
  onDismiss: () -> Unit,
  detail: String? = null,
  confirmLabel: String? = null,
  onConfirm: () -> Unit = {},
) {
  AppDialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
    Surface(
      Modifier.padding(20.dp).widthIn(max = 390.dp).fillMaxWidth(),
      shape = RoundedCornerShape(28.dp),
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
    ) {
      Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 22.dp, top = 22.dp, end = 22.dp, bottom = 16.dp)) {
        Text(title, Modifier.semantics { heading() }, style = ClawTheme.type.title, color = ClawTheme.colors.text)
        Column(Modifier.padding(top = 16.dp, bottom = 22.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
          listOfNotNull(text, detail).forEach { Text(it, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), color = ClawTheme.colors.textMuted) }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
          ClawTextButton(dismissLabel, onDismiss)
          confirmLabel?.let { ClawTextButton(it, onConfirm, color = ClawTheme.colors.danger) }
        }
      }
    }
  }
}
