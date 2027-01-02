package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatNodePermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** The refusal in the current turn. The next message from the person retires it. */
internal fun currentNodePermission(messages: List<ChatMessage>): ChatNodePermission? {
  for (message in messages.asReversed()) {
    val refusal = message.content.asReversed().firstNotNullOfOrNull { it.toolActivity?.nodePermission }
    if (refusal != null) return refusal
    if (message.startsUserTurn()) return null
  }
  return null
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatNodePermissionNotice(
  permission: ChatNodePermission,
  canRetry: Boolean,
  onRetry: (String) -> Unit,
) {
  var instructionsOpen by rememberSaveable(permission.nodeId, permission.command) { mutableStateOf(false) }
  val node = permission.nodeName ?: permission.nodeId
  val access = permission.capabilities.map { nodeCapabilityName(it) }.joinToString()
  val capture = permission.command == "screen.snapshot"
  Surface(modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp), color = ClawTheme.colors.surface, contentColor = ClawTheme.colors.text) {
    Column(Modifier.padding(16.dp)) {
      ClawRow(
        title = if (capture) nativeString("Screenshot blocked on \$node", node) else nativeString("\$access blocked on \$node", access, node),
        detail = nativeString("OpenClaw needs \$access access.", access),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_computer),
      )
      ClawSecondaryButton(nativeString("How to allow"), { instructionsOpen = true }, Modifier.align(Alignment.End).padding(top = 4.dp))
    }
  }
  if (instructionsOpen) {
    val confirmation = nativeString("I allowed \$access on \$node. Please try again.", access, node)
    ClawSheet(
      title = access,
      onDismissRequest = { instructionsOpen = false },
      footer = {
        ClawPrimaryButton(
          text = if (capture) nativeString("Retry screenshot") else nativeString("Try again"),
          onClick = {
            instructionsOpen = false
            onRetry(confirmation)
          },
          enabled = canRetry,
        )
      },
    ) {
      ClawRow(
        title = nativeString("On \$node", node),
        detail = nodePermissionInstructions(permission, access),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_computer),
        horizontalPadding = 16.dp,
      )
    }
  }
}

private fun nodePermissionInstructions(
  permission: ChatNodePermission,
  access: String,
): String =
  when {
    permission.state == "restart-required" -> nativeString("Quit OpenClaw and open it again.")
    permission.state == "disabled-in-openclaw" && permission.capabilities.any { it != "location" } -> nativeString("In OpenClaw, open Settings, This Mac, then Capabilities. Turn on \$access.", access)
    permission.capabilities == listOf("screenRecording") -> nativeString("In System Settings, open Privacy & Security, then Screen & System Audio Recording. Allow OpenClaw to record the screen.")
    else -> nativeString("In OpenClaw, open Settings, This Mac, then Permissions. Allow \$access.", access)
  }

private fun nodeCapabilityName(capability: String): String =
  when (capability) {
    "notifications" -> nativeString("Notifications")
    "accessibility" -> nativeString("Accessibility")
    "eventPosting" -> nativeString("Event Posting")
    "screenRecording" -> nativeString("Screen Recording")
    "camera", "cameraEnabled" -> nativeString("Camera")
    "microphone" -> nativeString("Microphone")
    "speechRecognition" -> nativeString("Speech Recognition")
    "location" -> nativeString("Location")
    "computerControl" -> nativeString("Computer Control")
    "canvas" -> nativeString("Canvas")
    else -> capability
  }
