package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.systemagent.SystemAgentChatMessage
import ai.openclaw.app.systemagent.SystemAgentChatState
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Answers one private question on its own page. The value stays masked and never joins the conversation. */
@Composable
internal fun PrivateSetupAnswer(
  state: SystemAgentChatState,
  onInputChange: (String) -> Unit,
  onSend: () -> Unit,
  onCancelSetup: () -> Unit,
  onRestart: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val prompt = state.messages.lastOrNull { it.role == SystemAgentChatMessage.Role.Assistant }
  val canAnswer = !state.sending && state.errorText == null
  SettingsPage(
    title = prompt?.privateTitle ?: nativeString("Private answer"),
    onBack = onBack,
    maxWidth = 560.dp,
    footer = {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        ClawTextButton(text = nativeString("Cancel setup"), onClick = onCancelSetup, enabled = canAnswer)
        SetupSendButton(enabled = canAnswer && state.input.isNotBlank(), sending = state.sending, onSend = onSend)
      }
    },
  ) {
    state.errorText?.let { SystemAgentError(it, onRestart) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
      Text(
        text = prompt?.text.orEmpty(),
        style = ClawTheme.type.body.copy(lineHeight = 24.8.sp),
        color = ClawTheme.colors.text,
        modifier = Modifier.padding(top = 12.dp),
      )
      ClawTextField(
        value = state.input,
        onValueChange = onInputChange,
        placeholder = "",
        label = nativeString("Your answer"),
        modifier = Modifier.padding(top = 16.dp),
        secret = true,
        maxLines = 1,
        enabled = canAnswer,
      )
      if (state.input.isEmpty()) {
        ClawTextButton(
          text = nativeString("Paste"),
          onClick = { context.readClipboardText()?.let(onInputChange) },
          modifier = Modifier.offset(x = (-12).dp),
          enabled = canAnswer,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_paste),
        )
      } else {
        ClawTextButton(
          text = nativeString("Clear"),
          onClick = { onInputChange("") },
          modifier = Modifier.offset(x = (-12).dp),
          enabled = canAnswer,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_close),
        )
      }
    }
  }
}

/** Copied tokens often end with a line break, which is never part of the token. */
private fun Context.readClipboardText(): String? =
  getSystemService(ClipboardManager::class.java)
    ?.primaryClip
    ?.takeIf { it.itemCount > 0 }
    ?.getItemAt(0)
    ?.coerceToText(this)
    ?.toString()
    ?.trim('\n', '\r')
    ?.takeIf(String::isNotEmpty)
