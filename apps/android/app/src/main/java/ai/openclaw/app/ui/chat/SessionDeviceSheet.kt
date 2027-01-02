package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatDeviceStop
import ai.openclaw.app.chat.ChatSessionDevice
import ai.openclaw.app.chat.loadChatDeviceName
import ai.openclaw.app.chat.stopChatOnDevice
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json

private val deviceJson = Json { ignoreUnknownKeys = true }

internal enum class ChatDeviceProgress {
  Idle,
  Stopping,
  Stopped,
}

@Composable
internal fun rememberChatDeviceName(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  device: ChatSessionDevice?,
  connected: Boolean,
): String? {
  val id = device?.id ?: return null
  return key(owner, id) {
    val name by produceState<String?>(null, connected) {
      if (connected) viewModel.chatRequestLease(owner)?.let { value = loadChatDeviceName(it, deviceJson, id) ?: value }
    }
    name
  }
}

internal fun chatDeviceStatus(
  device: ChatSessionDevice,
  connected: Boolean,
): String = if (connected && device.online) nativeString("Connected") else nativeString("Disconnected")

/** Where the chat runs, and a way to stop it there without touching the Gateway or other chats. */
@Composable
internal fun SessionDeviceSheet(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  device: ChatSessionDevice?,
  name: String?,
  connected: Boolean,
  canStop: Boolean,
  replying: Boolean,
  onDismiss: () -> Unit,
) {
  // The device leaves the chat once it stops, but the sheet still names what was stopped.
  var shown by remember { mutableStateOf(device) }
  if (device != null && device != shown) shown = device
  val target = shown ?: return
  var confirming by remember(owner, device) { mutableStateOf<ChatSessionDevice?>(null) }
  var progress by remember { mutableStateOf(ChatDeviceProgress.Idle) }
  var failure by remember { mutableStateOf<ChatDeviceStop?>(null) }
  val scope = rememberCoroutineScope()
  val currentDevice by rememberUpdatedState(device)
  val currentReplying by rememberUpdatedState(replying)

  fun stop(expected: ChatSessionDevice) {
    if (progress != ChatDeviceProgress.Idle) return
    confirming = null
    failure = null
    progress = ChatDeviceProgress.Stopping
    scope.launch {
      val result =
        viewModel.chatRequestLease(owner)?.let { lease ->
          stopChatOnDevice(lease, owner.sessionKey, owner.agentId, expected) {
            currentDevice == expected && expected.online && !currentReplying && viewModel.isCurrentChatComposerOwner(owner)
          }
        } ?: ChatDeviceStop.Failed
      if (result == ChatDeviceStop.Stopped) {
        progress = ChatDeviceProgress.Stopped
        viewModel.refreshChatSessions(limit = 100)
      } else {
        progress = ChatDeviceProgress.Idle
        failure = result
      }
    }
  }

  if (device == null && progress == ChatDeviceProgress.Idle) {
    LaunchedEffect(owner) { onDismiss() }
    return
  }
  val confirm = confirming
  if (confirm != null) {
    SessionDeviceConfirmation(name, onCancel = { confirming = null }, onStop = { stop(confirm) }, onDismiss = onDismiss)
  } else {
    SessionDeviceContent(
      name = name,
      device = target,
      connected = connected,
      canStop = canStop,
      replying = replying,
      progress = progress,
      failure = failure,
      onStop = { confirming = target },
      onRetry = {
        failure = null
        viewModel.refreshChatSessions(limit = 100)
      },
      onDismiss = onDismiss,
    )
  }
}

@Composable
internal fun SessionDeviceContent(
  name: String?,
  device: ChatSessionDevice,
  connected: Boolean,
  canStop: Boolean,
  replying: Boolean,
  progress: ChatDeviceProgress,
  failure: ChatDeviceStop?,
  onStop: () -> Unit,
  onRetry: () -> Unit,
  onDismiss: () -> Unit,
) {
  val available = connected && device.online
  ClawSheet(title = nativeString("Session device"), onDismissRequest = onDismiss, onBack = onDismiss) {
    ClawRow(
      title = name ?: nativeString("Device"),
      detail = if (progress == ChatDeviceProgress.Stopped) nativeString("Session stopped") else chatDeviceStatus(device, connected),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_computer),
      horizontalPadding = 16.dp,
      trailing =
        if (available && progress != ChatDeviceProgress.Stopped) {
          {
            Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
          }
        } else {
          null
        },
    )
    when {
      progress == ChatDeviceProgress.Stopped -> {}

      progress == ChatDeviceProgress.Stopping -> {
        ClawStatusStrip(nativeString("Stopping session"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
      }

      !available -> {
        ClawStatusStrip(
          text = nativeString("Waiting for the device to reconnect."),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          actionLabel = nativeString("Retry"),
          onAction = onRetry,
        )
      }

      !canStop || failure == ChatDeviceStop.NotAllowed -> {
        SessionDeviceNote(nativeString("Only the owner can stop this session."))
      }

      replying -> {
        SessionDeviceNote(nativeString("Stop the current reply in chat first."))
      }

      else -> {
        ClawRow(
          title = nativeString("Stop session on device"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_stop_circle),
          horizontalPadding = 16.dp,
          onClick = onStop,
        )
      }
    }
    if (progress == ChatDeviceProgress.Idle && (failure == ChatDeviceStop.Changed || failure == ChatDeviceStop.Failed)) {
      ClawStatusStrip(
        text = if (failure == ChatDeviceStop.Changed) nativeString("This session changed. Check it and try again.") else nativeString("Couldn’t stop the session"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
  }
}

@Composable
private fun SessionDeviceNote(text: String) {
  Text(
    text,
    Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 12.dp),
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
    color = ClawTheme.colors.textMuted,
  )
}

@Composable
internal fun SessionDeviceConfirmation(
  name: String?,
  onCancel: () -> Unit,
  onStop: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = if (name == null) nativeString("Stop session on this device?") else nativeString("Stop session on \${name}?", name),
    onDismissRequest = onDismiss,
    onBack = onCancel,
    footer = {
      ClawTextButton(nativeString("Cancel"), onCancel)
      ClawSecondaryButton(nativeString("Stop session"), onStop)
    },
  ) {
    Text(
      nativeString("Workspace changes are saved first. Other sessions on this device keep running."),
      Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 12.dp),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.text,
    )
  }
}
