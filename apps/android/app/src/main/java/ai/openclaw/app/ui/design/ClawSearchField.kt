package ai.openclaw.app.ui.design

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ClawSearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  modifier: Modifier = Modifier,
  containerColor: Color = ClawTheme.colors.surface,
  onSearch: () -> Unit = {},
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(30.dp)
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    modifier = modifier.fillMaxWidth().semantics { contentDescription = placeholder },
    textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
    singleLine = true,
    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
    keyboardActions = KeyboardActions(onSearch = { onSearch() }),
    interactionSource = interactionSource,
    cursorBrush = SolidColor(ClawTheme.colors.accent),
    decorationBox = { innerTextField ->
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .background(containerColor, shape)
            .then(if (LocalInputModeManager.current.inputMode == InputMode.Keyboard) Modifier.clawFocusRing(interactionSource, shape) else Modifier)
            .padding(start = 18.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_search), contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.textMuted)
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
          if (value.isEmpty()) Text(placeholder, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
          innerTextField()
        }
        if (value.isNotEmpty()) ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Clear"), { onValueChange("") })
      }
    },
  )
}
