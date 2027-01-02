package ai.openclaw.app.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp

/** A labeled answer field for cards and sheets, outlined so it reads as editable on any surface. */
@Composable
internal fun ClawOutlinedField(
  label: String,
  value: String,
  onValueChange: (String) -> Unit,
  keyboardOptions: KeyboardOptions,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  placeholder: String = "",
  secret: Boolean = false,
  minLines: Int = 1,
) {
  val shape = RoundedCornerShape(ClawTheme.radii.control)
  val interactionSource = remember { MutableInteractionSource() }
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
    enabled = enabled,
    textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
    cursorBrush = SolidColor(ClawTheme.colors.accent),
    keyboardOptions = keyboardOptions,
    visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
    interactionSource = interactionSource,
    minLines = minLines,
    maxLines = if (secret) 1 else maxOf(4, minLines),
    decorationBox = { input ->
      Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
        Box(
          Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .background(ClawTheme.colors.canvas, shape)
            .border(1.dp, ClawTheme.colors.textMuted, shape)
            .clawFocusRing(interactionSource, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        ) {
          if (value.isEmpty()) Text(placeholder, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          input()
        }
      }
    },
  )
}
