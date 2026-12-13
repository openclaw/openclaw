package ai.openclaw.wear

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.wear.compose.material3.Dialog
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.TimeText
import androidx.wear.compose.material3.minimumInteractiveComponentSize

@Composable
internal fun WearMessageRecoveryDialog(
  edited: Boolean,
  onDismiss: () -> Unit,
  content: @Composable () -> Unit,
) {
  Dialog(visible = true, onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
    Box(Modifier.fillMaxSize().background(OpenClawWearTheme.canvasColors.canvas)) {
      Box(
        Modifier.fillMaxSize().padding(top = if (edited) 28.dp else 24.dp, bottom = if (edited) 22.dp else 0.dp),
        contentAlignment = Alignment.Center,
      ) {
        Box(Modifier.fillMaxWidth(.79f).verticalScroll(rememberScrollState())) { content() }
      }
      TimeText()
    }
  }
}

@Composable
internal fun WearMessageRecoveryActions(
  original: String,
  draft: String,
  editing: Boolean,
  originalUnconfirmed: Boolean,
  enabled: Boolean,
  onStartEdit: () -> Unit,
  onEdit: (String) -> Unit,
  onSend: (String) -> Unit,
) {
  val changed = editing && (!originalUnconfirmed || draft.trim() != original)
  val colors = OpenClawWearTheme.colors
  val messageSurface = Modifier.fillMaxWidth().background(colors.surfaceRaised, RoundedCornerShape(13.dp))
  val compact = LocalConfiguration.current.screenHeightDp <= 200
  val previewHeight = if (compact) 20.dp else 38.dp
  val editLabel = stringResource(R.string.recovery_edit_copy)

  Column(
    modifier = Modifier.fillMaxWidth(),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(3.dp),
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
      Text(
        stringResource(
          when {
            !originalUnconfirmed -> R.string.recovery_new_message
            changed -> R.string.recovery_first_may_arrive
            else -> R.string.recovery_maybe
          },
        ),
        color = colors.text,
        textAlign = TextAlign.Center,
        fontWeight = FontWeight.Medium,
        fontSize = 15.sp,
        lineHeight = 17.sp,
      )
      if (changed && originalUnconfirmed) {
        Text(
          original,
          modifier = Modifier.heightIn(max = 34.dp).verticalScroll(rememberScrollState()),
          color = colors.textMuted,
          textAlign = TextAlign.Center,
          fontSize = 13.sp,
          lineHeight = 16.sp,
        )
      }
    }
    if (editing) {
      val focus = LocalFocusManager.current
      val keyboard = LocalSoftwareKeyboardController.current
      val requester = remember { FocusRequester() }
      val label = stringResource(R.string.recovery_new_message)
      BasicTextField(
        value = draft,
        onValueChange = onEdit,
        modifier = Modifier.fillMaxWidth().focusRequester(requester).semantics { contentDescription = label },
        textStyle = TextStyle(color = colors.text, fontSize = 15.sp, lineHeight = 18.sp),
        cursorBrush = SolidColor(colors.text),
        maxLines = 4,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions =
          KeyboardActions(onDone = {
            focus.clearFocus()
            keyboard?.hide()
          }),
        decorationBox = { input ->
          Column(
            messageSurface.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
          ) {
            if (changed && originalUnconfirmed) Text(label, color = colors.textMuted, fontSize = 12.sp, lineHeight = 14.sp)
            input()
          }
        },
      )
      LaunchedEffect(requester) {
        requester.requestFocus()
        keyboard?.show()
      }
    } else {
      Text(
        original,
        modifier =
          messageSurface
            .padding(horizontal = 10.dp, vertical = if (compact) 1.dp else 5.dp)
            .heightIn(max = previewHeight)
            .verticalScroll(rememberScrollState()),
        color = colors.text,
        textAlign = TextAlign.Center,
        fontSize = 15.sp,
        lineHeight = 18.sp,
      )
    }

    val message = if (editing) draft else original
    WearButton(
      primary = true,
      label = stringResource(if (changed) R.string.recovery_send_new else R.string.recovery_send_again),
      enabled = enabled && message.isNotBlank(),
      onClick = { onSend(message) },
      modifier = Modifier.fillMaxWidth(if (changed) .94f else .84f),
    )
    if (!editing) {
      Box(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onStartEdit).minimumInteractiveComponentSize(),
        contentAlignment = Alignment.Center,
      ) {
        Text(
          editLabel,
          modifier = Modifier.padding(bottom = 20.dp),
          color = colors.text,
          textAlign = TextAlign.Center,
          fontSize = 13.sp,
          lineHeight = 15.sp,
        )
      }
    }
  }
}
