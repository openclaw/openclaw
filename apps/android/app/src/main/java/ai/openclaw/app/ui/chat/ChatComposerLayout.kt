package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.chat.ChatCommandEntry
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.chat.ChatThinkingLevelOption
import ai.openclaw.app.chat.ChatThinkingLevelSelection
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.FoldAwareDropdownMenu
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.localizedUppercase
import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.interaction.Interaction
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AdminPanelSettings
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Policy
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderState
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.input.key.onPreInterceptKeyBeforeSoftKeyboard
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.sin

internal enum class ChatComposerPrimaryAction {
  None,
  Stop,
  Send,
  Talk,
}

/** New drafts can steer an active run; Talk retains its independent voice controls. */
internal fun resolveChatComposerPrimaryAction(
  talkActive: Boolean,
  runActive: Boolean,
  hasContent: Boolean,
): ChatComposerPrimaryAction =
  when {
    hasContent && !talkActive -> ChatComposerPrimaryAction.Send
    runActive -> ChatComposerPrimaryAction.Stop
    talkActive -> ChatComposerPrimaryAction.None
    else -> ChatComposerPrimaryAction.Talk
  }

internal enum class ComposerFocus { PreserveSelection, End }

private const val PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS = 700L

@Composable
private fun chatDraftStyle(): TextStyle = ClawTheme.type.body.copy(fontSize = 16.sp, lineHeight = 22.sp)

@Composable
internal fun minimumChatLineHeight(style: TextStyle): Int {
  // Android's nonlinear scaling resolves line height relative to the rendered font size.
  val measured = rememberTextMeasurer().measure("H", style = style, maxLines = 1, softWrap = false).size.height
  return maxOf(measured, with(LocalDensity.current) { ceil(style.lineHeight.toPx()).toInt() })
}

@Composable
internal fun minimumChatInputHeight(): Dp {
  val style = chatDraftStyle()
  val wrapped = rememberTextMeasurer().measure("H\nH", style = style)
  // Multiline paragraph rounding can make a line one pixel taller than a single-line measurement.
  val lineHeight = maxOf(minimumChatLineHeight(style), ceil(wrapped.getLineBottom(0) - wrapped.getLineTop(0)).toInt())
  return with(LocalDensity.current) {
    // Match each separately rounded editor/action padding and the text's full pixel line.
    (
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), lineHeight + 8.dp.roundToPx() + 4.dp.roundToPx()) +
        ClawTheme.spacing.touchTarget.roundToPx() + 4.dp.roundToPx() * 2
    ).toDp()
  }
}

@Composable
internal fun ChatComposer(
  owner: ChatComposerOwner,
  onInputPositioned: (LayoutCoordinates) -> Unit,
  agentName: String?,
  ownerReady: Boolean,
  compactHeight: Boolean,
  detailsExpanded: Boolean,
  onDetailsExpandedChange: (Boolean) -> Unit,
  conversationHeader: @Composable (() -> Unit) -> Unit,
  composerNotices: @Composable () -> Unit,
  progressCard: ChatProgressCard?,
  progressCardPaused: Boolean,
  workspaceBlocksSend: Boolean,
  focusRequest: ComposerFocus?,
  onFocusHandled: () -> Unit,
  onFocusEnd: () -> Unit,
  readValue: () -> String,
  onValueChange: (String) -> Unit,
  attachments: List<PendingAttachment>,
  thinkingLevel: String,
  thinkingOptions: List<ChatThinkingLevelOption>,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  selectedModelLabel: String,
  modelPickerEnabled: Boolean,
  offlineNotice: ChatOfflineNoticeKind,
  offlineStatus: String,
  activeRunCount: Int,
  shareStaging: Boolean,
  sendInFlight: Boolean,
  shareImportNotice: NativeText?,
  modelUnavailableMessage: NativeText?,
  onDismissShareImportNotice: () -> Unit,
  commands: List<ChatCommandEntry>,
  onOpenEffortPicker: () -> Unit,
  onOpenModelPicker: () -> Unit,
  onOpenAttachments: () -> Unit,
  onRemoveAttachment: (String) -> Unit,
  voiceNoteState: VoiceNoteRecorderState,
  voiceNoteElapsedMs: Long,
  voiceNoteLevel: Float,
  recordVoiceNoteEnabled: Boolean,
  onStartVoiceNote: () -> Unit,
  onCancelVoiceNote: () -> Unit,
  onFinishVoiceNote: () -> Unit,
  dictationState: ChatDictationState,
  dictationPartialTranscript: String,
  dictationEnabled: Boolean,
  onToggleDictation: () -> Unit,
  talkActive: Boolean,
  onToggleTalk: () -> Unit,
  talkStarting: Boolean,
  onFixConnection: () -> Unit,
  onRetryConnection: () -> Unit,
  onOpenProvidersModels: () -> Unit,
  onCopyDiagnostics: () -> Unit,
  onAbort: () -> Unit,
  onSend: () -> Unit,
) {
  val value = readValue()
  val lastPrimaryActionTap = remember(owner) { mutableLongStateOf(-PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS) }
  val replacementActionReady = { SystemClock.uptimeMillis() - lastPrimaryActionTap.longValue >= PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS }
  val slashCommands =
    remember(value, commands) {
      matchingSlashCommands(input = value, commands = commands)
    }
  val dictationActive = dictationState.isActive
  val hasContent = value.trim().isNotEmpty() || attachments.isNotEmpty()
  // Offline sends queue durably too (text, images, and voice notes), so the gate is identical
  // to the connected one; admission errors keep the draft when the durable queue refuses it.
  val sendEnabled =
    chatComposerSendEnabled(
      voiceNoteState = voiceNoteState,
      talkActive = talkActive,
      hasContent = hasContent,
      shareStaging = shareStaging,
      sendInFlight = sendInFlight,
      dictationActive = dictationActive,
      modelUnavailable = modelUnavailableMessage != null,
      workspaceBlocked = workspaceBlocksSend,
    )

  val attachedProgress = progressCard != null && voiceNoteState !is VoiceNoteRecorderState.Recording && voiceNoteState !is VoiceNoteRecorderState.Preparing
  val auxiliaryContent: @Composable (Dp) -> Unit = { availableHeight ->
    composerNotices()
    if (shareImportNotice != null) {
      ComposerWarning(shareImportNotice) {
        IconButton(onClick = onDismissShareImportNotice, modifier = Modifier.size(32.dp)) {
          Icon(Icons.Default.Close, contentDescription = nativeString("Dismiss attachment warning"))
        }
      }
    }
    if (modelUnavailableMessage != null) {
      ComposerWarning(modelUnavailableMessage) {
        TextButton(onClick = onOpenProvidersModels) {
          Text(nativeString("Providers"))
        }
      }
    }
    if (attachments.isNotEmpty()) {
      AttachmentStrip(attachments = attachments, onRemoveAttachment = onRemoveAttachment)
    }

    if (shouldShowSlashCommandMenu(value)) {
      SlashCommandPanel(
        commands = slashCommands,
        onSelect = { command ->
          onValueChange(slashCommandCompletion(command))
          onFocusEnd()
        },
        modifier = Modifier.heightIn(max = minOf(240.dp, availableHeight)),
      )
    }

    VoiceNoteRecorderError(voiceNoteState)
    ChatDictationError(dictationState)
    if (recordVoiceNoteEnabled && (dictationState as? ChatDictationState.Failure)?.reason == ChatDictationFailure.Unavailable) {
      TextButton(onClick = onStartVoiceNote) { Text(voiceNoteRecordLabel()) }
    }
    if (offlineNotice == ChatOfflineNoticeKind.Panel || (detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Reconnecting)) {
      ChatOfflineNotice(
        status = offlineStatus,
        onFixConnection = onFixConnection,
        onCopyDiagnostics = onCopyDiagnostics,
      )
    } else {
      val retrying = offlineNotice == ChatOfflineNoticeKind.Reconnecting
      AnimatedVisibility(visible = retrying, enter = fadeIn(tween(240)), exit = fadeOut(tween(260))) {
        Box(Modifier.fillMaxWidth().padding(bottom = 4.dp), contentAlignment = Alignment.Center) {
          ChatReconnectPill(retrying, onRetryConnection) { onDetailsExpandedChange(true) }
        }
      }
    }
    progressCard?.let { card ->
      ProgressCardPill(card, activeRunCount > 0, progressCardPaused, Modifier.fillMaxWidth().heightIn(max = availableHeight), attachedProgress && !detailsExpanded)
    }
  }

  val inputContent: @Composable RowScope.() -> Unit = {
    val inputEnabled = ownerReady && !detailsExpanded
    val onOpenDetails: (() -> Unit)? = if (compactHeight) ({ onDetailsExpandedChange(true) }) else null
    val hardwareEnterHandler = remember { PhysicalChatSendKeyHandler() }
    val focusManager = LocalFocusManager.current
    var editorFocused by remember { mutableStateOf(false) }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
      if (editorFocused) focusManager.clearFocus()
    }
    var voiceOptionsExpanded by remember { mutableStateOf(false) }
    val draftStyle = chatDraftStyle()

    Surface(
      modifier = Modifier.weight(1f).onGloballyPositioned(onInputPositioned).testTag("chat-composer-surface"),
      shape = RoundedCornerShape(20.dp),
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
      shadowElevation = 1.dp,
    ) {
      Column {
        Box(
          modifier = Modifier.fillMaxWidth().weight(1f, fill = false).padding(horizontal = 14.dp, vertical = 4.dp),
        ) {
          ChatTextFieldValueAdapter(
            value = value,
            onValueChange = onValueChange,
            keyHandler = hardwareEnterHandler,
          ) { textFieldValue, updateTextFieldValue ->
            val focusRequester = remember { FocusRequester() }
            val keyboard = LocalSoftwareKeyboardController.current
            LaunchedEffect(focusRequest, inputEnabled) {
              if (focusRequest == null || !inputEnabled) return@LaunchedEffect
              if (focusRequest == ComposerFocus.End) {
                updateTextFieldValue(textFieldValue.copy(selection = TextRange(value.length), composition = null))
              }
              if (focusRequester.requestFocus()) {
                keyboard?.show()
                onFocusHandled()
              }
            }
            val scroll = rememberScrollState()
            var textLayout by remember { mutableStateOf<androidx.compose.ui.text.TextLayoutResult?>(null) }
            val selection = textFieldValue.selection
            // Keep the moved endpoint through unrelated recomposition and manual reading.
            var selectionFollow by remember { mutableStateOf(selection to selection.end) }
            if (selection != selectionFollow.first) {
              val offset = if (selection.start != selectionFollow.first.start) selection.start else selection.end
              selectionFollow = selection to offset
            }
            val caret = textLayout?.takeIf { it.layoutInput.text.text == textFieldValue.text }?.getCursorRect(selectionFollow.second)
            val viewportHeight = scroll.viewportSize
            val sixLines = rememberTextMeasurer().measure("H\nH\nH\nH\nH\nH", style = draftStyle).size.height
            // Keep the native field bounded for paging; only its decoration contents scroll.
            // The unbounded inner text has no private overflow competing with this viewport.
            // Scroll changes themselves are deliberately not effect keys: manual reading
            // stays put until the selection or available geometry actually changes.
            LaunchedEffect(selectionFollow, caret, viewportHeight, inputEnabled) {
              val cursor = caret
              if (inputEnabled && cursor != null && viewportHeight > 0) {
                val top = scroll.value
                val target =
                  when {
                    cursor.bottom > top + viewportHeight -> ceil(cursor.bottom - viewportHeight).toInt()
                    cursor.top < top -> kotlin.math.floor(cursor.top).toInt()
                    else -> top
                  }
                if (target != top) scroll.scrollTo(target)
              }
            }
            Box(
              Modifier
                .fillMaxWidth()
                .heightIn(min = ClawTheme.spacing.touchTarget, max = with(LocalDensity.current) { sixLines.toDp() } + 12.dp)
                .padding(vertical = 6.dp),
              contentAlignment = Alignment.TopStart,
            ) {
              BasicTextField(
                value = textFieldValue,
                enabled = inputEnabled,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                // A pending IME callback must not edit the draft behind Details.
                onValueChange = { if (inputEnabled) updateTextFieldValue(it) },
                textStyle = draftStyle.copy(color = ClawTheme.colors.text),
                cursorBrush = SolidColor(ClawTheme.colors.primary),
                minLines = 1,
                maxLines = Int.MAX_VALUE,
                onTextLayout = { textLayout = it },
                modifier =
                  Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester)
                    .semantics(mergeDescendants = true) {}
                    .onFocusChanged { editorFocused = it.isFocused }
                    .onPreInterceptKeyBeforeSoftKeyboard { event ->
                      inputEnabled &&
                        hardwareEnterHandler.handle(
                          event = event,
                          sendEnabled = sendEnabled,
                          textEmpty = textFieldValue.text.isEmpty(),
                          compositionActive = textFieldValue.composition != null,
                          onSend = onSend,
                        )
                    },
                decorationBox = { innerTextField ->
                  Box(modifier = Modifier.fillMaxWidth().verticalScroll(scroll, enabled = inputEnabled), contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) {
                      // BasicTextField's line limit does not constrain its decoration.
                      Text(
                        text = agentName?.let { nativeString("Message \$agentName", it) } ?: nativeString("Message"),
                        style = draftStyle,
                        color = ClawTheme.colors.textMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                      )
                    }
                    innerTextField()
                  }
                },
              )
            }
          }
        }
        ChatComposerActivity(
          dictationState = dictationState,
          partialTranscript = dictationPartialTranscript,
          preparingAttachments = shareStaging,
          queuingMessage = sendInFlight,
          modifier = Modifier.padding(horizontal = 14.dp),
        )
        BoxWithConstraints(Modifier.fillMaxWidth()) {
          val toolbarInset = if (maxWidth >= 360.dp) 4.dp else 0.dp
          val showEffort = thinkingSupported || fastModeEnabled || fastMode
          val primaryAction = resolveChatComposerPrimaryAction(talkActive, activeRunCount > 0, hasContent)
          Row(Modifier.fillMaxWidth().padding(horizontal = toolbarInset), verticalAlignment = Alignment.CenterVertically) {
            if (onOpenDetails != null) {
              IconButton(onClick = onOpenDetails, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
                Icon(Icons.Default.MoreVert, contentDescription = nativeString("Details"))
              }
            }
            IconButton(onClick = onOpenAttachments, enabled = inputEnabled, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
              Icon(Icons.Default.Add, contentDescription = nativeString("Add attachment"), tint = ClawTheme.colors.textMuted, modifier = Modifier.size(24.dp))
            }
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
              if (onOpenDetails != null && !detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Panel) {
                TextButton(
                  onClick = onOpenDetails,
                  contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                  Text(
                    text = nativeString("Gateway offline"),
                    style = ClawTheme.type.caption,
                    color = ClawTheme.colors.warning,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                  )
                }
              } else if (onOpenDetails != null && !detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Reconnecting) {
                ChatReconnectPill(true, onRetryConnection, onOpenDetails)
              } else {
                ChatComposerModelPicker(
                  label = selectedModelLabel,
                  enabled = ownerReady && modelPickerEnabled,
                  onClick = onOpenModelPicker,
                  modifier = Modifier.weight(1f, fill = false).widthIn(max = 160.dp),
                )
                if (showEffort) {
                  ChatThinkingLevelPicker(
                    options = thinkingOptions,
                    selectedId = thinkingLevel,
                    thinkingSupported = thinkingSupported,
                    thinkingLevelEnabled = thinkingLevelEnabled,
                    fastMode = fastMode,
                    fastModeEnabled = fastModeEnabled,
                    onOpen = onOpenEffortPicker,
                  )
                }
              }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
              if (talkActive) {
                LiveTalkButton(active = true, onClick = { if (ownerReady) onToggleTalk() })
              } else {
                Box {
                  ChatComposerMicButton(
                    dictationState = dictationState,
                    dictationEnabled = ownerReady && dictationEnabled,
                    voiceNoteEnabled = ownerReady && recordVoiceNoteEnabled,
                    onToggleDictation = onToggleDictation,
                    onStartVoiceNote = onStartVoiceNote,
                    onOpenVoiceOptions = if (ownerReady && (dictationEnabled || recordVoiceNoteEnabled)) ({ voiceOptionsExpanded = true }) else null,
                  )
                  FoldAwareDropdownMenu(
                    expanded = voiceOptionsExpanded,
                    onDismissRequest = { voiceOptionsExpanded = false },
                    items =
                      buildList {
                        if (ownerReady && dictationEnabled) add(FoldAwareMenuItem("dictation", nativeString("Dictation"), onToggleDictation, Icons.Default.Mic))
                        if (ownerReady && recordVoiceNoteEnabled) add(FoldAwareMenuItem("voice-note", voiceNoteRecordLabel(), onStartVoiceNote, Icons.Default.Mic))
                      },
                  )
                }
              }
              when (primaryAction) {
                ChatComposerPrimaryAction.Send -> {
                  SendButton(enabled = inputEnabled && sendEnabled, onClick = {
                    lastPrimaryActionTap.longValue = SystemClock.uptimeMillis()
                    onSend()
                  })
                }

                ChatComposerPrimaryAction.Stop -> {
                  StopButton(onClick = {
                    if (replacementActionReady()) {
                      lastPrimaryActionTap.longValue = SystemClock.uptimeMillis()
                      onAbort()
                    }
                  })
                }

                ChatComposerPrimaryAction.Talk -> {
                  LiveTalkButton(
                    active = false,
                    starting = talkStarting,
                    enabled = inputEnabled && !dictationState.isActive && !talkStarting,
                    onClick = { if (ownerReady && replacementActionReady()) onToggleTalk() },
                  )
                }

                ChatComposerPrimaryAction.None -> {}
              }
            }
          }
        }
      }
    }
  }

  BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
    val inputHeightLimit = if (compactHeight) maxHeight else maxOf(minimumChatInputHeight(), maxHeight - ClawTheme.spacing.touchTarget)
    Column(
      modifier = if (detailsExpanded) Modifier.clearAndSetSemantics {} else Modifier,
      verticalArrangement = Arrangement.spacedBy(if (attachedProgress && !compactHeight && !detailsExpanded) (-18).dp else 4.dp),
    ) {
      if (!compactHeight && !detailsExpanded) {
        BoxWithConstraints(Modifier.weight(1f, fill = false)) {
          val auxiliaryHeight = maxHeight
          Column(
            modifier = Modifier.verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(4.dp),
          ) {
            auxiliaryContent(auxiliaryHeight)
          }
        }
      }
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(max = inputHeightLimit),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        if (voiceNoteState is VoiceNoteRecorderState.Recording || voiceNoteState is VoiceNoteRecorderState.Preparing) {
          VoiceNoteControls(
            preparing = voiceNoteState is VoiceNoteRecorderState.Preparing,
            elapsedMs = voiceNoteElapsedMs,
            level = voiceNoteLevel,
            onCancel = onCancelVoiceNote,
            onDone = onFinishVoiceNote,
            modifier = Modifier.weight(1f),
          )
        } else {
          key(owner.gatewayStableId, owner.agentId, owner.sessionKey) { inputContent() }
        }
      }
    }
    if (detailsExpanded) {
      BackHandler { onDetailsExpandedChange(false) }
      val detailsTitle = nativeString("Details")
      // Stay inside the current pane and IME constraints; a dialog would escape them.
      Surface(
        modifier = Modifier.fillMaxSize().semantics { paneTitle = detailsTitle },
        color = ClawTheme.colors.surface,
        contentColor = ClawTheme.colors.text,
      ) {
        Column {
          Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(detailsTitle, style = ClawTheme.type.label, modifier = Modifier.weight(1f))
            IconButton(onClick = { onDetailsExpandedChange(false) }, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
              Icon(Icons.Default.Close, contentDescription = nativeString("Close"))
            }
          }
          BoxWithConstraints(Modifier.weight(1f)) {
            val auxiliaryHeight = maxHeight
            Column(
              modifier = Modifier.verticalScroll(rememberScrollState()),
              verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
              conversationHeader { onDetailsExpandedChange(false) }
              auxiliaryContent(auxiliaryHeight)
            }
          }
        }
      }
    }
  }
}

internal fun attachmentOmissionGuidance(reasons: Set<ChatComposerAttachmentNotice>): NativeText {
  val parts =
    buildList {
      if (ChatComposerAttachmentNotice.UnsupportedType in reasons) {
        add(nativeText("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file."))
      }
      if (ChatComposerAttachmentNotice.UnreadableMetadata in reasons) {
        add(nativeText("Could not read the file name to determine its type. Select the file again."))
      }
      if (ChatComposerAttachmentNotice.Attachment in reasons || ChatComposerAttachmentNotice.Image in reasons) {
        add(
          when {
            isNotEmpty() -> nativeText("Other files could not be added. Check file size limits and try adding them one at a time.")
            ChatComposerAttachmentNotice.Attachment in reasons -> nativeText("Could not stage an attachment for sending.")
            else -> nativeText("Some shared images were omitted or could not be added.")
          },
        )
      }
    }
  return joinedNativeText(separator = " ", parts = parts)
}

@Composable
internal fun ComposerWarning(
  message: NativeText,
  action: @Composable () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    Text(
      text = message.resolveNativeTextResource(),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.warning,
      modifier = Modifier.weight(1f),
    )
    action()
  }
}

internal data class ChatEffortPosition(
  val optionIndex: Int,
  val fraction: Float?,
) {
  val anchored: Boolean
    get() = fraction != null
}

internal fun chatEffortStopFractions(optionCount: Int): List<Float> =
  when {
    optionCount <= 0 -> emptyList()
    optionCount == 1 -> listOf(1f)
    else -> List(optionCount) { index -> index.toFloat() / (optionCount - 1) }
  }

internal fun resolveChatEffortPosition(
  selectedId: String,
  options: List<ChatThinkingLevelOption>,
): ChatEffortPosition {
  val normalizedSelected = selectedId.trim().lowercase(Locale.US)
  val selectedIndex = options.indexOfFirst { it.id.trim().lowercase(Locale.US) == normalizedSelected }
  val stopFractions = chatEffortStopFractions(options.size)
  val fraction =
    when {
      selectedIndex < 0 -> null
      normalizedSelected == "off" -> 0f
      else -> stopFractions[selectedIndex]
    }
  return ChatEffortPosition(optionIndex = selectedIndex, fraction = fraction)
}

internal fun chatEffortNeedleAngle(position: ChatEffortPosition): Float? = position.fraction?.let { 180f + it * 120f }

internal fun chatEffortVisualFraction(
  fraction: Float,
  layoutDirection: LayoutDirection,
): Float = if (layoutDirection == LayoutDirection.Rtl) 1f - fraction else fraction

@Composable
private fun ChatThinkingLevelPicker(
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  onOpen: () -> Unit,
) {
  val enabled = (thinkingSupported && thinkingLevelEnabled) || fastModeEnabled
  val languageTag = currentAppLanguage().languageTag
  val position = resolveChatEffortPosition(selectedId, options)
  val description = nativeString("Thinking")
  val dialColor = if (enabled) ClawTheme.colors.textMuted else ClawTheme.colors.textSubtle
  val needleColor = if (enabled) ClawTheme.colors.text else ClawTheme.colors.textSubtle
  val fastZoneColor = ClawTheme.colors.danger.copy(alpha = if (enabled) 1f else 0.5f)
  val boltColor = ClawTheme.colors.danger
  Surface(
    onClick = onOpen,
    enabled = enabled,
    modifier =
      Modifier.size(ClawTheme.spacing.touchTarget).semantics {
        contentDescription = description
        stateDescription = chatThinkingChipStateDescription(fastMode, selectedId, options, languageTag)
      },
    shape = CircleShape,
    color = Color.Transparent,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Box(modifier = Modifier.size(28.dp).testTag("chat-thinking-gauge")) {
        Canvas(modifier = Modifier.matchParentSize()) {
          val radius = size.width * 0.43f
          val hub = Offset(center.x, size.height * 0.72f)
          val bounds = Offset(hub.x - radius, hub.y - radius)
          val dialSize = Size(radius * 2, radius * 2)
          val stroke = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Butt)
          for (start in listOf(180f, 225f, 270f)) {
            drawArc(dialColor, start, 39f, false, bounds, dialSize, style = stroke)
          }
          // The red Fast zone remains part of the dial; the bolt separately marks Fast as active.
          drawArc(fastZoneColor, 315f, 45f, false, bounds, dialSize, style = stroke)
          chatEffortNeedleAngle(position)?.let { angle ->
            rotate(angle, pivot = hub) {
              drawLine(
                color = needleColor,
                start = hub,
                end = Offset(hub.x + radius * 0.83f, hub.y),
                strokeWidth = 2.dp.toPx(),
                cap = StrokeCap.Round,
              )
            }
            drawCircle(color = needleColor, radius = 1.5.dp.toPx(), center = hub)
          }
        }
        if (fastMode) {
          Canvas(
            modifier =
              Modifier
                .align(AbsoluteAlignment.TopLeft)
                .absoluteOffset(x = 16.75.dp, y = 13.dp)
                .size(7.dp)
                .testTag("chat-fast-mode-badge"),
          ) {
            // Use the wedge width: the stock Bolt vector is mostly transparent at this scale.
            val bolt =
              Path().apply {
                moveTo(size.width * 0.58f, 0f)
                lineTo(size.width * 0.2f, size.height * 0.56f)
                lineTo(size.width * 0.47f, size.height * 0.56f)
                lineTo(size.width * 0.34f, size.height)
                lineTo(size.width * 0.86f, size.height * 0.38f)
                lineTo(size.width * 0.57f, size.height * 0.38f)
                close()
              }
            drawPath(bolt, color = boltColor)
          }
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatEffortSliderControl(
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  enabled: Boolean,
  onPreviewChange: (String?) -> Unit = {},
  onSelect: (String) -> Unit,
) {
  val languageTag = currentAppLanguage().languageTag
  val selectedPosition = resolveChatEffortPosition(selectedId, options)
  var previewing by remember(selectedId, options, enabled) { mutableStateOf(false) }
  val sliderState =
    remember(selectedId, options, enabled) {
      SliderState(
        value = selectedPosition.optionIndex.coerceAtLeast(0).toFloat(),
        steps = (options.size - 2).coerceAtLeast(0),
        valueRange = 0f..options.lastIndex.coerceAtLeast(0).toFloat(),
      )
    }
  var active by remember(sliderState) { mutableStateOf(true) }

  fun resetPreview() {
    sliderState.value = selectedPosition.optionIndex.coerceAtLeast(0).toFloat()
    previewing = false
    onPreviewChange(null)
  }
  val interactionSource =
    remember(sliderState) {
      val delegate = MutableInteractionSource()
      object : MutableInteractionSource by delegate {
        // Material finishes both releases and cancellations. Foundation emits
        // Cancel first; observe it synchronously rather than racing a collector.
        override suspend fun emit(interaction: Interaction) {
          if (interaction is DragInteraction.Cancel) resetPreview()
          delegate.emit(interaction)
        }

        override fun tryEmit(interaction: Interaction): Boolean {
          if (interaction is DragInteraction.Cancel) resetPreview()
          return delegate.tryEmit(interaction)
        }
      }
    }
  DisposableEffect(sliderState) {
    onDispose {
      active = false
      resetPreview()
    }
  }
  sliderState.onValueChange = { value ->
    if (active && enabled) {
      sliderState.value = value
      previewing = true
      onPreviewChange(options.getOrNull(sliderState.value.roundToInt())?.id)
    }
  }
  sliderState.onValueChangeFinished = {
    if (active && enabled && previewing) {
      options.getOrNull(sliderState.value.roundToInt())?.let { option ->
        if (!option.id.equals(selectedId, ignoreCase = true)) onSelect(option.id)
      }
    }
    resetPreview()
  }
  val sliderIndex = sliderState.value.roundToInt()
  val previewOption = if (previewing) options.getOrNull(sliderIndex) else null
  val selectedLabel =
    chatThinkingOptionLabel(
      previewOption ?: options.getOrNull(selectedPosition.optionIndex) ?: ChatThinkingLevelOption(selectedId, selectedId),
      languageTag,
    )

  Column {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(nativeString("Effort"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.SemiBold))
      Text(selectedLabel, style = ClawTheme.type.label, color = ClawTheme.colors.primary)
    }
    // Material treats two endpoints as continuous; use explicit choices for binary
    // profiles and unknown selections so accessibility can reach every option.
    if (options.size > 2 && selectedPosition.anchored) {
      Slider(
        state = sliderState,
        enabled = enabled,
        interactionSource = interactionSource,
        modifier =
          Modifier.padding(horizontal = 20.dp).semantics {
            contentDescription = nativeString("Thinking")
            stateDescription = selectedLabel
          },
        thumb = {
          Box(
            Modifier
              .size(width = 28.dp, height = 20.dp)
              .background(
                color = if (enabled) ClawTheme.colors.text else ClawTheme.colors.textSubtle,
                shape = RoundedCornerShape(10.dp),
              ),
          )
        },
        track = { state -> ChatEffortSliderTrack(state, options.size, enabled) },
      )
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Text(nativeString("Faster"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        Text(nativeString("Smarter"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
    } else {
      options.forEachIndexed { index, option ->
        val optionSelected = selectedPosition.optionIndex == index
        Surface(
          onClick = { if (!optionSelected) onSelect(option.id) },
          enabled = enabled,
          modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).semantics { selected = optionSelected },
          color = Color.Transparent,
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(chatThinkingOptionLabel(option, languageTag), style = ClawTheme.type.body)
            if (optionSelected) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
          }
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatEffortSliderTrack(
  state: SliderState,
  optionCount: Int,
  enabled: Boolean,
) {
  val activeFraction = (state.value / (optionCount - 1)).coerceIn(0f, 1f)
  val inactiveColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.07f else 0.04f)
  val activeColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.18f else 0.08f)
  val dotColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.28f else 0.12f)
  Canvas(modifier = Modifier.fillMaxWidth().height(26.dp)) {
    val cornerRadius = CornerRadius(size.height / 2f, size.height / 2f)
    drawRoundRect(color = inactiveColor, cornerRadius = cornerRadius)
    if (activeFraction > 0f) {
      val activeWidth = size.width * activeFraction
      drawRoundRect(
        color = activeColor,
        topLeft = Offset(x = if (layoutDirection == LayoutDirection.Rtl) size.width - activeWidth else 0f, y = 0f),
        size = Size(width = activeWidth, height = size.height),
        cornerRadius = cornerRadius,
      )
    }
    val dotRadius = 2.dp.toPx()
    chatEffortStopFractions(optionCount).forEach { fraction ->
      val visualFraction = chatEffortVisualFraction(fraction, layoutDirection)
      drawCircle(color = dotColor, radius = dotRadius, center = Offset(size.width * visualFraction, size.height / 2f))
    }
  }
}

@Composable
internal fun ChatEffortPopover(
  opening: ChatModelPickerSession,
  composerAnchor: LayoutCoordinates?,
  admit: () -> Boolean,
  modelRef: String?,
  selectionGeneration: Long,
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  onPreviewChange: (String?) -> Unit,
  onSelect: (String) -> Unit,
  onFastModeChange: (Boolean) -> Unit,
  onDismiss: () -> Unit,
) {
  val thinkingOptions = if (thinkingSupported) options else emptyList()
  ChatComposerPopover(opening.geometry, nativeString("Effort"), composerAnchor, admit, onDismiss) { admitAction ->
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .padding(bottom = 8.dp),
    ) {
      if (thinkingOptions.isNotEmpty()) {
        // Geometry belongs to the native opening. Only the gesture subtree may
        // restart when the model/selection changes; detaching the sheet revokes it.
        key(modelRef, selectionGeneration) {
          ChatEffortSliderControl(
            options = thinkingOptions,
            selectedId = selectedId,
            enabled = thinkingLevelEnabled,
            onPreviewChange = { if (it == null || admitAction()) onPreviewChange(it) },
            onSelect = { if (admitAction()) onSelect(it) },
          )
        }
      }
      if (thinkingOptions.isNotEmpty()) {
        HorizontalDivider(color = ClawTheme.colors.border, modifier = Modifier.padding(top = 14.dp))
      }
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        Icon(Icons.Default.Bolt, contentDescription = null, tint = ClawTheme.colors.primary, modifier = Modifier.size(20.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
          Text(nativeString("Fast mode"), style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium))
          Text(
            nativeString("Faster responses, higher usage of limits."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
        Switch(
          checked = fastMode,
          onCheckedChange = { if (admitAction()) onFastModeChange(it) },
          enabled = fastModeEnabled,
          modifier = Modifier.semantics { contentDescription = nativeString("Fast mode") },
        )
      }
    }
  }
}

@Composable
internal fun ChatModelPickerContent(
  models: List<GatewayModelSummary>,
  favorites: Set<String>,
  selectedModelLabel: String,
  selectedModelRef: String?,
  defaultModelRef: String?,
  modelSelectionLocked: Boolean,
  admit: () -> Boolean,
  onSelect: (String?) -> Unit,
  onOpenProviders: (String) -> Unit,
  onToggleFavorite: (String) -> Unit,
) {
  var query by remember { mutableStateOf("") }
  var expandedProviders by remember { mutableStateOf(emptySet<String>()) }
  val defaultModel = models.firstOrNull { it.providerQualifiedRef() == defaultModelRef }

  val search = remember(models) { ChatModelSearch(models) }
  val matchingModels = remember(search, query) { search.search(query) }
  LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 8.dp)) {
    item {
      if (modelSelectionLocked) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(selectedModelLabel, style = ClawTheme.type.label)
          Text(nativeString("Model selection is locked for this session."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      } else {
        BasicTextField(
          value = query,
          onValueChange = { if (admit()) query = it },
          modifier =
            Modifier
              .padding(8.dp)
              .fillMaxWidth()
              .heightIn(min = 44.dp)
              .background(ClawTheme.colors.surface, RoundedCornerShape(6.dp))
              .border(1.dp, ClawTheme.colors.border, RoundedCornerShape(6.dp))
              .semantics { contentDescription = nativeString("Search models") },
          textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
          cursorBrush = SolidColor(ClawTheme.colors.accent),
          singleLine = true,
          decorationBox = { editor ->
            Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
              Icon(Icons.Default.Search, contentDescription = null, tint = ClawTheme.colors.textSubtle, modifier = Modifier.size(18.dp))
              Box(Modifier.weight(1f)) {
                if (query.isEmpty()) Text(nativeString("Search models"), color = ClawTheme.colors.textSubtle, style = ClawTheme.type.body)
                editor()
              }
            }
          },
        )
      }
    }
    if (modelSelectionLocked) return@LazyColumn

    matchingModels.groupBy { it.provider }.entries.sortedBy { if (query.isBlank() && it.key == defaultModel?.provider) 0 else 1 }.forEach { (provider, entries) ->
      val expanded = query.isNotBlank() || provider in expandedProviders
      item(key = "provider-$provider") {
        Surface(
          onClick = { if (admit()) expandedProviders = if (expanded) expandedProviders - provider else expandedProviders + provider },
          modifier =
            Modifier
              .fillMaxWidth()
              .padding(horizontal = 8.dp)
              .heightIn(min = ClawTheme.spacing.touchTarget)
              .semantics { stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed") },
          color = Color.Transparent,
          contentColor = ClawTheme.colors.textMuted,
        ) {
          Row(Modifier.padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ProviderBrandIcon(provider, size = 18.dp)
            Text(providerDisplayName(provider), style = ClawTheme.type.label)
            Text(entries.size.toString(), style = ClawTheme.type.caption)
            Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown, contentDescription = null, modifier = Modifier.size(14.dp))
          }
        }
      }
      if (expanded) {
        itemsIndexed(entries.sortedBy { if (query.isBlank() && it.providerQualifiedRef() == defaultModelRef) 0 else 1 }, key = { _, model -> model.providerQualifiedRef() }) { _, model ->
          val ref = model.providerQualifiedRef()
          val isDefault = ref == defaultModelRef
          ChatModelPickerRow(
            model = model,
            pinned = ref in favorites,
            selected = ref == selectedModelRef,
            isDefault = isDefault,
            onSelect = { if (admit()) onSelect(ref) },
            onOpenProviders = { if (admit()) onOpenProviders(ref) },
            onToggleFavorite = { if (admit()) onToggleFavorite(ref) },
          )
        }
      }
    }
    if (query.isNotBlank() && matchingModels.isEmpty()) {
      item { Text(nativeString("No matching models"), modifier = Modifier.padding(12.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) }
    }
    item {
      Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), horizontalArrangement = Arrangement.End) {
        TextButton(onClick = { if (admit()) onSelect(null) }) { Text(nativeString("Default model")) }
      }
    }
  }
}

@Composable
private fun ChatModelPickerRow(
  model: GatewayModelSummary,
  pinned: Boolean,
  selected: Boolean,
  isDefault: Boolean,
  onSelect: () -> Unit,
  onOpenProviders: () -> Unit,
  onToggleFavorite: () -> Unit,
) {
  val action = chatModelPickerAction(model)
  val unavailable = model.available == false
  val availabilityLabel =
    if (!unavailable) {
      null
    } else {
      when (model.unavailableReason) {
        GatewayModelUnavailableReason.MissingAuth,
        GatewayModelUnavailableReason.AuthFailed,
        -> nativeString("Authentication needed")

        GatewayModelUnavailableReason.Cooldown, null -> nativeString("Unavailable")
      }
    }
  Surface(
    onClick = {
      when (action) {
        ChatModelPickerAction.Select -> onSelect()
        ChatModelPickerAction.OpenProviders -> onOpenProviders()
        ChatModelPickerAction.Disabled -> Unit
      }
    },
    enabled = action != ChatModelPickerAction.Disabled,
    modifier =
      Modifier
        .padding(horizontal = 8.dp)
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .semantics { this.selected = selected },
    shape = RoundedCornerShape(8.dp),
    color = if (selected) ClawTheme.colors.surfacePressed else Color.Transparent,
    contentColor = if (unavailable) ClawTheme.colors.textMuted else ClawTheme.colors.text,
  ) {
    Row(
      modifier = Modifier.padding(start = 12.dp, end = 0.dp, top = 4.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            text = model.name,
            style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium),
            color = if (unavailable) ClawTheme.colors.textMuted else ClawTheme.colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          if (isDefault) Text(nativeString("Default"), style = ClawTheme.type.captionSmall, color = ClawTheme.colors.textSubtle)
        }
        Text(
          text = listOfNotNull(providerDisplayName(model.provider), model.runtimeName, availabilityLabel).joinToString(" · "),
          style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
          color = if (unavailable) ClawTheme.colors.warning else ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        if (model.supportsTools == false) {
          Text(nativeString("Chat only. This model cannot use tools."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
        val capabilities =
          listOfNotNull(
            nativeString("Images").takeIf { model.supportsVision },
            nativeString("Audio").takeIf { model.supportsAudio },
            nativeString("Video").takeIf { model.supportsVideo },
            nativeString("Documents").takeIf { model.supportsDocuments },
          )
        if (capabilities.isNotEmpty()) {
          Text(capabilities.joinToString(" · "), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      }
      if (selected) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"), tint = ClawTheme.colors.textMuted, modifier = Modifier.size(18.dp))
      IconButton(onClick = onToggleFavorite, enabled = !unavailable) {
        Icon(
          imageVector = if (pinned) Icons.Default.Star else Icons.Default.StarBorder,
          contentDescription = if (pinned) nativeString("Unpin model") else nativeString("Pin model"),
          tint = if (pinned) ClawTheme.colors.primary else ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun SlashCommandPanel(
  commands: List<ChatCommandEntry>,
  onSelect: (ChatCommandEntry) -> Unit,
  modifier: Modifier,
) {
  ClawPanel(modifier = modifier, contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp)) {
    Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
      if (commands.isEmpty()) {
        Text(
          text = nativeString("No commands found"),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          modifier = Modifier.padding(horizontal = 11.dp, vertical = 9.dp),
        )
      } else {
        commands.forEachIndexed { index, command ->
          SlashCommandRow(command = command, onClick = { onSelect(command) })
          if (index != commands.lastIndex) {
            HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
          }
        }
      }
    }
  }
}

@Composable
private fun SlashCommandRow(
  command: ChatCommandEntry,
  onClick: () -> Unit,
) {
  Surface(onClick = onClick, color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .padding(horizontal = 10.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(
        text = slashCommandText(command),
        style = ClawTheme.type.label,
        color = ClawTheme.colors.text,
        modifier = Modifier.width(82.dp),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(
          text = command.description.ifBlank { command.category ?: nativeString("Command") },
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }
}

@Composable
private fun ChatReconnectPill(
  enabled: Boolean,
  onRetry: () -> Unit,
  onDetails: () -> Unit,
) {
  Surface(
    shape = CircleShape,
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    shadowElevation = 2.dp,
  ) {
    Row(
      modifier =
        Modifier
          .combinedClickable(
            enabled = enabled,
            role = Role.Button,
            onClickLabel = nativeString("Retry connection"),
            onClick = onRetry,
            onLongClickLabel = nativeString("Details"),
            onLongClick = onDetails,
          ).heightIn(min = 44.dp)
          .padding(horizontal = 16.dp),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = ClawTheme.colors.textMuted)
      }
      Text(
        text = nativeString("Reconnecting…"),
        style = ClawTheme.type.body.copy(fontSize = 15.sp, fontWeight = FontWeight.Medium),
        color = ClawTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
  }
}

@Composable
private fun ChatOfflineNotice(
  status: String,
  onFixConnection: () -> Unit,
  onCopyDiagnostics: () -> Unit,
) {
  ClawPanel(contentPadding = PaddingValues(horizontal = 10.dp, vertical = 9.dp)) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(
        text = nativeString("Gateway offline"),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.warning,
      )
      Text(
        text = status,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
      Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawPrimaryButton(text = nativeString("Fix connection"), icon = Icons.Default.Cloud, onClick = onFixConnection, modifier = Modifier.fillMaxWidth())
        ClawSecondaryButton(text = nativeString("Copy diagnostics"), icon = Icons.Default.ContentCopy, onClick = onCopyDiagnostics, modifier = Modifier.fillMaxWidth())
      }
    }
  }
}

internal data class ChatPermissionOption(
  val mode: ChatPermissionMode?,
  val label: String,
  val description: String,
)

internal fun chatPermissionOptions(): List<ChatPermissionOption> =
  listOf(
    ChatPermissionOption(null, nativeString("Policy default"), nativeString("Follow the agent's configured policy.")),
    ChatPermissionOption(
      ChatPermissionMode.ReadOnly,
      nativeString("Read only"),
      nativeString("Read-only access; native tool approval rules still apply."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Guarded,
      nativeString("Guarded"),
      nativeString("Human review for requests beyond the session's access."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Workspace,
      nativeString("Workspace"),
      nativeString("AI review, with human fallback, for additional access."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Full,
      nativeString("Full access"),
      nativeString("Run without approval prompts, subject to host and tool policy."),
    ),
  )

internal fun chatPermissionModeLabel(mode: ChatPermissionMode?): String = chatPermissionOptions().first { it.mode == mode }.label

internal fun canSelectChatPermissionMode(
  mode: ChatPermissionMode?,
  canSelectFull: Boolean,
): Boolean = mode != ChatPermissionMode.Full || canSelectFull

@Composable
internal fun ChatPermissionIcon(
  mode: ChatPermissionMode?,
  contentDescription: String?,
  modifier: Modifier = Modifier,
) {
  val icon =
    when (mode) {
      null -> Icons.Default.Security
      ChatPermissionMode.ReadOnly -> Icons.Default.GppMaybe
      ChatPermissionMode.Guarded -> Icons.Default.Policy
      ChatPermissionMode.Workspace -> Icons.Default.AdminPanelSettings
      ChatPermissionMode.Full -> Icons.Default.Shield
    }
  Icon(icon, contentDescription = contentDescription, modifier = modifier)
}

@Composable
internal fun ChatPermissionPicker(
  selectedMode: ChatPermissionMode?,
  canSelectFull: Boolean,
  enabled: Boolean = true,
  onBack: () -> Unit,
  onSelect: (ChatPermissionMode?) -> Unit,
) {
  val options = chatPermissionOptions()
  LazyColumn(
    modifier = Modifier.fillMaxWidth().heightIn(max = 560.dp),
    contentPadding = PaddingValues(bottom = 24.dp),
  ) {
    item {
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        TextButton(onClick = onBack) { Text(nativeString("Back")) }
        Text(
          text = nativeString("Permissions"),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.SemiBold),
          modifier = Modifier.padding(start = 4.dp),
        )
      }
      HorizontalDivider(color = ClawTheme.colors.border)
    }
    itemsIndexed(options, key = { _, option -> option.mode?.wireValue ?: "policy-default" }) { _, option ->
      val selected = option.mode == selectedMode
      val selectable = canSelectChatPermissionMode(option.mode, canSelectFull)
      Surface(
        onClick = { onSelect(option.mode) },
        enabled = enabled && selectable,
        modifier = Modifier.fillMaxWidth().heightIn(min = 68.dp).semantics { this.selected = selected },
        color = Color.Transparent,
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          ChatPermissionIcon(mode = option.mode, contentDescription = null, modifier = Modifier.size(18.dp))
          Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
              text = option.label,
              style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium),
            )
            Text(
              text = option.description,
              style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
              color = ClawTheme.colors.textMuted,
            )
            if (!selectable) {
              Text(
                text = nativeString("You don’t have permission to turn on Full access."),
                style = ClawTheme.type.caption,
                color = ClawTheme.colors.warning,
              )
            }
          }
          when {
            !selectable -> Icon(Icons.Default.Lock, contentDescription = nativeString("Requires operator.admin"))
            selected -> Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
          }
        }
      }
    }
  }
}

internal fun chatThinkingChipStateDescription(
  fastMode: Boolean,
  thinkingLevel: String,
  thinkingOptions: List<ChatThinkingLevelOption>,
  languageTag: String? = null,
): String {
  val normalizedLevel = thinkingLevel.trim().ifEmpty { "off" }
  val selectedOption =
    thinkingOptions.firstOrNull { it.id.trim().equals(normalizedLevel, ignoreCase = true) }
      ?: ChatThinkingLevelOption(id = normalizedLevel, label = normalizedLevel)
  val selectedLabel = chatThinkingOptionLabel(selectedOption, languageTag)
  val fastModeState =
    if (fastMode) {
      nativeString("On")
    } else {
      nativeString("Off")
    }
  return nativeString(
    "\$selectedLabel, \$fastModeLabel: \$fastModeState",
    selectedLabel,
    nativeString("Fast mode"),
    fastModeState,
  )
}

@Composable
private fun ChatComposerModelPicker(
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val description = nativeString("Model")
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier =
      modifier.heightIn(min = ClawTheme.spacing.touchTarget).semantics {
        contentDescription = description
        role = Role.Button
      },
    shape = RoundedCornerShape(ClawTheme.radii.pill),
    color = Color.Transparent,
    contentColor = if (enabled) ClawTheme.colors.textMuted else ClawTheme.colors.textSubtle,
  ) {
    BoxWithConstraints(contentAlignment = Alignment.Center) {
      val showChevron = maxWidth >= 72.dp
      Row(modifier = Modifier.padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = label,
          style = ClawTheme.type.caption.copy(fontSize = ClawTheme.type.body.fontSize),
          // Android supports middle ellipsis only on one line; keep both ends of the model name visible.
          maxLines = 1,
          overflow = TextOverflow.MiddleEllipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        if (showChevron) Icon(Icons.Default.KeyboardArrowDown, contentDescription = null, modifier = Modifier.size(12.dp), tint = ClawTheme.colors.textSubtle)
      }
    }
  }
}

@Composable
private fun LiveTalkButton(
  active: Boolean,
  enabled: Boolean = true,
  starting: Boolean = false,
  onClick: () -> Unit,
) {
  val buttonDescription = if (active) nativeString("End Talk") else nativeString("Start Talk")
  ChatRoundButton(
    onClick = onClick,
    enabled = enabled,
    modifier = Modifier.semantics { contentDescription = buttonDescription },
    contentColor = if (active) ClawTheme.colors.accent else ClawTheme.colors.primaryText,
    background = if (active) Color.Transparent else ClawTheme.colors.primary,
  ) {
    if (starting) CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp) else LiveTalkWaveform(active = active, modifier = Modifier.size(20.dp))
  }
}

@Composable
private fun StopButton(onClick: () -> Unit) {
  ChatRoundButton(onClick, contentColor = ClawTheme.colors.danger, background = ClawTheme.colors.dangerSoft) {
    Icon(imageVector = Icons.Default.Stop, contentDescription = nativeString("Stop"), modifier = Modifier.size(20.dp))
  }
}

@Composable
private fun LiveTalkWaveform(
  active: Boolean,
  modifier: Modifier = Modifier,
) {
  val color = LocalContentColor.current
  val phase =
    if (active) {
      val value by rememberInfiniteTransition().animateFloat(
        initialValue = 0f,
        targetValue = (Math.PI * 2).toFloat(),
        animationSpec = infiniteRepeatable(animation = tween(durationMillis = 720, easing = LinearEasing), repeatMode = RepeatMode.Restart),
      )
      value
    } else {
      0f
    }

  Canvas(modifier = modifier) {
    val strokeWidth = 1.5.dp.toPx()
    repeat(5) { index ->
      val envelope = 1f - abs(index - 2) * 0.28f
      val pulse = if (active) 0.7f + 0.3f * ((sin(phase + index * 0.9f) + 1f) / 2f) else 1f
      val halfHeight = (size.height - strokeWidth * 2f) * envelope * pulse / 2f
      val x = size.width * (index + 0.5f) / 5f
      drawLine(
        color = color,
        start = Offset(x, center.y - halfHeight),
        end = Offset(x, center.y + halfHeight),
        strokeWidth = strokeWidth,
        cap = StrokeCap.Round,
      )
    }
  }
}

@Composable
private fun AttachmentStrip(
  attachments: List<PendingAttachment>,
  onRemoveAttachment: (String) -> Unit,
) {
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    // Capture the composer width before horizontal scrolling makes the row unbounded.
    val chipMaxWidth = maxWidth
    Row(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      attachments.forEach { attachment ->
        if (attachment.mimeType.startsWith("image/")) {
          Column(modifier = Modifier.width(minOf(160.dp, chipMaxWidth)), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            ChatBase64Image(base64 = attachment.base64, mimeType = attachment.mimeType, source = Base64ImageSource.Composer)
            AttachmentChip(attachment = attachment, maxWidth = minOf(160.dp, chipMaxWidth), onRemove = { onRemoveAttachment(attachment.id) })
          }
        } else {
          AttachmentChip(attachment = attachment, maxWidth = chipMaxWidth, onRemove = { onRemoveAttachment(attachment.id) })
        }
      }
    }
  }
}

@Composable
private fun AttachmentChip(
  attachment: PendingAttachment,
  maxWidth: Dp,
  onRemove: () -> Unit,
) {
  val videoThumbnail =
    remember(attachment.videoThumbnailBase64) {
      attachment.videoThumbnailBase64?.let(::decodeBase64Bitmap)
    }
  Surface(
    modifier = Modifier.widthIn(max = maxWidth),
    shape = RoundedCornerShape(ClawTheme.radii.pill),
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.padding(start = 9.dp, top = 5.dp, end = 5.dp, bottom = 5.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      if (attachment.mimeType.startsWith("audio/")) {
        Icon(imageVector = Icons.Default.Mic, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.textMuted)
      } else if (attachment.mimeType.startsWith("video/")) {
        if (videoThumbnail != null) {
          Image(
            bitmap = videoThumbnail.asImageBitmap(),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(28.dp).clip(RoundedCornerShape(5.dp)),
          )
        } else {
          Icon(imageVector = Icons.Default.Videocam, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.textMuted)
        }
      }
      Text(
        text =
          attachment.durationMs?.let { duration -> nativeString("Voice note · \${formatVoiceNoteDuration(duration)}", formatVoiceNoteDuration(duration)) }
            ?: attachment.fileName,
        modifier = Modifier.weight(1f, fill = false),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      ChatRoundButton(onRemove, contentColor = ClawTheme.colors.text, background = ClawTheme.colors.canvas) {
        Icon(imageVector = Icons.Default.Close, contentDescription = nativeString("Remove attachment"), modifier = Modifier.size(13.dp))
      }
    }
  }
}

@Composable
private fun SendButton(
  enabled: Boolean,
  onClick: () -> Unit,
) {
  ChatRoundButton(
    onClick,
    enabled = enabled,
    contentColor = if (enabled) ClawTheme.colors.primaryText else ClawTheme.colors.textSubtle,
    background = if (enabled) ClawTheme.colors.primary else ClawTheme.colors.surfacePressed,
  ) {
    Icon(imageVector = Icons.Default.ArrowUpward, contentDescription = nativeString("Send"), modifier = Modifier.size(20.dp))
  }
}

internal fun chatThinkingSupported(
  selection: ChatThinkingLevelSelection,
  fallbackSupported: Boolean,
): Boolean =
  if (selection.isGatewayProvided) {
    selection.options.any { it.id.trim().lowercase(Locale.US) != "off" }
  } else {
    fallbackSupported
  }

internal fun chatFastModeControlEnabled(
  supported: Boolean,
  writeAuthorized: Boolean,
  connected: Boolean,
  gatewayAvailable: Boolean,
  loading: Boolean,
  sending: Boolean,
  activeRun: Boolean,
  streaming: Boolean,
  settingsMutationPending: Boolean,
): Boolean =
  supported &&
    writeAuthorized &&
    connected &&
    gatewayAvailable &&
    !loading &&
    !sending &&
    !activeRun &&
    !streaming &&
    !settingsMutationPending

internal fun chatThinkingOptionLabel(
  option: ChatThinkingLevelOption,
  languageTag: String? = null,
): String {
  val id = option.id.trim()
  val rawLabel = option.label.trim().ifEmpty { id }
  val localizedLabel =
    if (rawLabel.equals(id, ignoreCase = true)) {
      when (id.lowercase(Locale.US)) {
        "off" -> nativeString("Off")
        "minimal" -> nativeString("Minimal")
        "low" -> nativeString("Low")
        "medium" -> nativeString("Medium")
        "high" -> nativeString("High")
        "xhigh" -> nativeString("Xhigh")
        "adaptive" -> nativeString("Adaptive")
        "max" -> nativeString("Max")
        else -> rawLabel
      }
    } else {
      rawLabel
    }
  return localizedUppercase(localizedLabel.take(1), languageTag) + localizedLabel.drop(1)
}
