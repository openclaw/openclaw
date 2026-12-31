package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.systemagent.SystemAgentChatAccess
import ai.openclaw.app.systemagent.SystemAgentChatMessage
import ai.openclaw.app.systemagent.SystemAgentChatQuestion
import ai.openclaw.app.systemagent.SystemAgentChatQuestionOption
import ai.openclaw.app.systemagent.SystemAgentChatState
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

@Composable
internal fun SystemAgentSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenGateway: () -> Unit = {},
  onOpenGatewayAccess: () -> Unit = onOpenGateway,
  onOpenDashboard: () -> Unit = {},
) {
  val state by viewModel.systemAgentChatState.collectAsState()
  val lifecycleOwner = LocalLifecycleOwner.current
  LaunchedEffect(state.access, state.sessionId) { viewModel.refreshSystemAgentChat() }
  DisposableEffect(lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) viewModel.clearSystemAgentChatInput()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      viewModel.clearSystemAgentChatInput()
    }
  }

  when {
    state.access != SystemAgentChatAccess.Ready -> {
      SystemAgentAccessPage(
        viewModel = viewModel,
        access = state.access,
        onOpenGateway = onOpenGateway,
        onOpenGatewayAccess = onOpenGatewayAccess,
        onOpenDashboard = onOpenDashboard,
        onBack = onBack,
      )
    }

    state.expectsSensitiveReply && state.handoff == null -> {
      key(state.sessionId) {
        PrivateSetupAnswer(
          state = state,
          onInputChange = viewModel::setSystemAgentChatInput,
          onSend = viewModel::sendSystemAgentChatInput,
          onCancelSetup = viewModel::cancelSystemAgentPrivateAnswer,
          onRestart = viewModel::restartSystemAgentChat,
          onBack = onBack,
        )
      }
    }

    else -> {
      ClawScaffold(contentPadding = PaddingValues()) {
        Column(Modifier.fillMaxSize()) {
          ClawTopBar(
            title = nativeString("Setup assistant"),
            onNavigate = onBack,
            actions = {
              if (state.handoff == null) {
                ClawPlainIconButton(
                  icon = ImageVector.vectorResource(R.drawable.ic_symbol_restart_alt),
                  contentDescription = nativeString("Restart setup assistant"),
                  onClick = viewModel::restartSystemAgentChat,
                )
              }
            },
          )
          Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
            key(state.sessionId) {
              SystemAgentConversation(
                state = state,
                onInputChange = viewModel::setSystemAgentChatInput,
                onSend = viewModel::sendSystemAgentChatInput,
                onAnswer = viewModel::answerSystemAgentQuestion,
                onSkip = viewModel::skipSystemAgentQuestion,
                onRestart = viewModel::restartSystemAgentChat,
                onOpenChat = viewModel::openSystemAgentChatHandoff,
              )
            }
          }
        }
      }
    }
  }
}

/** Says what is missing and opens the page that can fix it. Limited access is never reported as an old Gateway. */
@Composable
private fun SystemAgentAccessPage(
  viewModel: MainViewModel,
  access: SystemAgentChatAccess,
  onOpenGateway: () -> Unit,
  onOpenGatewayAccess: () -> Unit,
  onOpenDashboard: () -> Unit,
  onBack: () -> Unit,
) {
  val gatewayName = rememberActiveGatewayName(viewModel)
  var showUpdate by rememberSaveable { mutableStateOf(false) }
  if (showUpdate && access == SystemAgentChatAccess.GatewayUpdateRequired) {
    BackHandler { showUpdate = false }
    SetupUpdateRequiredPage(viewModel, gatewayName, onOpenDashboard = onOpenDashboard, onBack = { showUpdate = false })
    return
  }
  SettingsPage(title = nativeString("Setup assistant"), onBack = onBack) {
    when (access) {
      SystemAgentChatAccess.Disconnected -> {
        ClawEmptyState(
          title = nativeString("Connect to a Gateway"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          action = { ClawSecondaryButton(text = nativeString("Gateway"), onClick = onOpenGateway) },
        )
      }

      SystemAgentChatAccess.MissingAdminScope -> {
        ClawEmptyState(
          title = nativeString("Full access required"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
          action = { ClawSecondaryButton(text = nativeString("Review access"), onClick = onOpenGatewayAccess) },
        )
      }

      SystemAgentChatAccess.CheckingGateway -> {
        ClawStatusStrip(
          text = nativeString("Checking \$gatewayName", gatewayName),
          modifier = Modifier.settingsPageStrip(),
        )
      }

      SystemAgentChatAccess.GatewayUpdateRequired -> {
        ClawEmptyState(
          title = nativeString("Gateway update required"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_system_update),
          action = { ClawSecondaryButton(text = nativeString("View details"), onClick = { showUpdate = true }) },
        )
      }

      SystemAgentChatAccess.Ready -> {}
    }
  }
}

@Composable
private fun SetupUpdateRequiredPage(
  viewModel: MainViewModel,
  gatewayName: String,
  onOpenDashboard: () -> Unit,
  onBack: () -> Unit,
) {
  val gatewayVersion by viewModel.gatewayVersion.collectAsState()
  val update by viewModel.gatewayUpdateAvailable.collectAsState()
  val current = update?.currentVersion?.takeIf(String::isNotBlank) ?: gatewayVersion
  val latest = update?.latestVersion?.takeIf(String::isNotBlank)
  SettingsPage(title = nativeString("Update required"), onBack = onBack) {
    SettingsCopy(nativeString("Update \$gatewayName to use the setup assistant.", gatewayName))
    SettingsGroup(gatewayName) {
      SettingsRow(title = nativeString("Runtime"), value = current ?: nativeString("Unknown"))
      latest?.let { SettingsRow(title = nativeString("Update"), value = nativeString("\$version available", it)) }
    }
    SettingsList {
      SettingsRow(
        title = nativeString("Open dashboard"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_dashboard),
        onClick = onOpenDashboard,
      )
    }
  }
}

private sealed class SystemAgentConversationRow(
  val key: String,
) {
  data object LiveEdge : SystemAgentConversationRow("system-agent-live-edge")

  data object Working : SystemAgentConversationRow("system-agent-working")

  data class Message(
    val message: SystemAgentChatMessage,
  ) : SystemAgentConversationRow(message.id)

  data class Question(
    val messageId: String,
    val question: SystemAgentChatQuestion,
  ) : SystemAgentConversationRow("question:$messageId")
}

@Composable
private fun SystemAgentConversation(
  state: SystemAgentChatState,
  onInputChange: (String) -> Unit,
  onSend: () -> Unit,
  onAnswer: (String, String) -> Unit,
  onSkip: (String) -> Unit,
  onRestart: () -> Unit,
  onOpenChat: () -> Unit,
) {
  val listState = rememberLazyListState()
  val scope = rememberCoroutineScope()
  val showJumpToLatest by remember { derivedStateOf { listState.canScrollBackward } }
  val rows =
    buildList<SystemAgentConversationRow> {
      add(SystemAgentConversationRow.LiveEdge)
      if (state.sending) add(SystemAgentConversationRow.Working)
      // Separate keys keep a retiring question from resizing its immutable message.
      // Reversed item order keeps each question visually below its reply.
      state.messages.asReversed().forEach { message ->
        val approval = message.question?.takeIf { it.id == "operation-approval" }
        message.question?.takeIf { message.id !in state.retiredQuestionIds || approval != null }?.let { question ->
          add(SystemAgentConversationRow.Question(message.id, question))
        }
        val text =
          when {
            approval == null -> message.text
            message.text == approval.question -> ""
            else -> message.text.removeSuffix("\n\n${approval.question}")
          }
        if (text.isNotEmpty()) add(SystemAgentConversationRow.Message(message.copy(text = text)))
      }
    }
  // Preserve a visible message when its preceding transient anchor retires.
  // Keep active navigation in charge; native requests can cancel a scroll.
  SideEffect(rows) {
    if (listState.isScrollInProgress) return@SideEffect
    val visibleItems = listState.layoutInfo.visibleItemsInfo
    val firstKey = visibleItems.firstOrNull { it.index == listState.firstVisibleItemIndex }?.key ?: return@SideEffect
    if (rows.any { it.key == firstKey }) return@SideEffect
    for (item in visibleItems) {
      val index = rows.indexOfFirst { it is SystemAgentConversationRow.Message && it.key == item.key }
      if (index >= 0) {
        listState.requestScrollToItem(index, -item.offset)
        break
      }
    }
  }
  Column(modifier = Modifier.widthIn(max = 660.dp).fillMaxSize().padding(horizontal = 12.dp)) {
    LazyColumn(
      state = listState,
      // Short conversations keep the reply field right below the last answer.
      modifier = Modifier.weight(1f, fill = false),
      reverseLayout = true,
      contentPadding = PaddingValues(top = 16.dp),
      verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
      items(rows, key = { it.key }) { row ->
        when (row) {
          SystemAgentConversationRow.LiveEdge -> {
            // A positive-size live edge stays at index zero; native measurement skips zero-size items.
            // Its stable key follows replies, while readers away from it keep their own message key.
            Spacer(Modifier.height(1.dp))
          }

          SystemAgentConversationRow.Working -> {
            ClawStatusStrip(text = nativeString("OpenClaw is working…"))
          }

          is SystemAgentConversationRow.Message -> {
            SystemAgentMessage(message = row.message)
          }

          is SystemAgentConversationRow.Question -> {
            SystemAgentQuestionCard(
              question = row.question,
              enabled = !state.sending && state.errorText == null && row.messageId !in state.retiredQuestionIds,
              onAnswer = { option -> onAnswer(row.messageId, option.label) },
              onSkip = { onSkip(row.messageId) },
            )
          }
        }
      }
    }
    if (showJumpToLatest) {
      ClawSecondaryButton(
        text = nativeString("Jump to latest"),
        onClick = { scope.launch { listState.animateScrollToItem(0) } },
        modifier = Modifier.padding(top = 8.dp).align(Alignment.CenterHorizontally),
      )
    }

    state.errorText?.let { SystemAgentError(it, onRestart) }

    if (state.handoff == null) {
      SystemAgentComposer(
        state = state,
        onInputChange = onInputChange,
        onSend = onSend,
      )
    } else {
      SystemAgentHandoffActions(onOpenChat = onOpenChat, onRestart = onRestart)
    }
  }
}

@Composable
internal fun SystemAgentError(
  text: String,
  onRestart: () -> Unit,
) {
  ClawStatusStrip(
    text = text,
    modifier = Modifier.settingsPageStrip(),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Restart"),
    onAction = onRestart,
  )
}

@Composable
private fun SystemAgentHandoffActions(
  onOpenChat: () -> Unit,
  onRestart: () -> Unit,
) {
  Row(Modifier.fillMaxWidth().padding(start = 12.dp, top = 6.dp, end = 12.dp, bottom = 12.dp), horizontalArrangement = Arrangement.End) {
    ClawSecondaryButton(text = nativeString("Open chat"), onClick = onOpenChat, icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat))
  }
  SettingsList {
    SettingsRow(
      title = nativeString("Restart setup assistant"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_restart_alt),
      onClick = onRestart,
    )
  }
}

@Composable
private fun SystemAgentMessage(message: SystemAgentChatMessage) {
  if (message.role == SystemAgentChatMessage.Role.User) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
      Box(Modifier.offset(x = (-8).dp).fillMaxWidth(0.88f), contentAlignment = Alignment.CenterEnd) {
        Text(
          text = message.text,
          style = ClawTheme.type.body,
          color = ClawTheme.colors.selectedText,
          modifier =
            Modifier
              .padding(vertical = 4.dp)
              .background(ClawTheme.colors.userMessageSurface, RoundedCornerShape(ClawTheme.radii.message))
              .padding(horizontal = 16.dp, vertical = 12.dp),
        )
      }
    }
  } else {
    Text(
      text = message.text,
      style = ClawTheme.type.body.copy(lineHeight = 24.8.sp),
      color = ClawTheme.colors.text,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
    )
  }
}

@Composable
private fun SystemAgentQuestionCard(
  question: SystemAgentChatQuestion,
  enabled: Boolean,
  onAnswer: (SystemAgentChatQuestionOption) -> Unit,
  onSkip: () -> Unit,
) {
  Column(Modifier.fillMaxWidth()) {
    ClawSectionLabel(question.header, Modifier.padding(horizontal = 12.dp))
    Text(
      text = question.question,
      style = ClawTheme.type.body.copy(lineHeight = 24.8.sp),
      color = ClawTheme.colors.text,
      modifier = Modifier.fillMaxWidth().padding(start = 12.dp, top = 6.dp, end = 12.dp, bottom = 14.dp),
    )
    SettingsGroup {
      question.options.forEach { option ->
        SettingsRow(
          title = option.label,
          detail = listOfNotNull(nativeString("Recommended").takeIf { option.recommended }, option.description).joinToString(" · ").ifEmpty { null },
          enabled = enabled,
          onClick = { onAnswer(option) },
        )
      }
      SettingsRow(
        title = nativeString("Skip"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_skip_next),
        enabled = enabled,
        onClick = onSkip,
      )
    }
  }
}

@Composable
private fun SystemAgentComposer(
  state: SystemAgentChatState,
  onInputChange: (String) -> Unit,
  onSend: () -> Unit,
) {
  val canAnswer = !state.sending && state.errorText == null
  Column(Modifier.padding(start = 8.dp, top = 1.dp, end = 8.dp, bottom = 8.dp), horizontalAlignment = Alignment.End) {
    ClawTextField(
      value = state.input,
      onValueChange = onInputChange,
      placeholder = nativeString("Ask about setup"),
      label = nativeString("Your answer"),
      maxLines = 5,
      enabled = canAnswer,
    )
    SetupSendButton(enabled = canAnswer && state.input.isNotBlank(), sending = false, onSend = onSend, modifier = Modifier.padding(top = 8.dp))
  }
}

@Composable
internal fun SetupSendButton(
  enabled: Boolean,
  sending: Boolean,
  onSend: () -> Unit,
  modifier: Modifier = Modifier,
) {
  if (enabled) {
    ClawPrimaryButton(text = nativeString("Send"), onClick = onSend, modifier = modifier)
  } else {
    ClawSecondaryButton(text = nativeString("Send"), onClick = onSend, modifier = modifier, enabled = false, loading = sending)
  }
}
