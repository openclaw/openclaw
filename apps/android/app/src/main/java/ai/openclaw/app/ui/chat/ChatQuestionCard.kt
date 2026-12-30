package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatQuestionStatus
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.commonmark.node.Paragraph
import org.commonmark.parser.Parser
import java.text.DateFormat
import java.util.Date

private val questionMessageParser by lazy { Parser.builder().enabledBlockTypes(emptySet()).build() }

private fun questionMessageText(message: String): AnnotatedString =
  buildAnnotatedString {
    // Only carry text and typography into the decision card, not links, images, or HTML controls.
    for (block in markdownSiblings(questionMessageParser.parse(message).firstChild)) {
      if (block !is Paragraph) continue
      if (length > 0) append("\n\n")
      val inline = buildChatInlineMarkdown(block)
      append(AnnotatedString(inline.text, spanStyles = inline.spanStyles))
    }
    if (length == 0) append(message)
  }

internal val ChatQuestionStatus.isSummary: Boolean
  get() = this != ChatQuestionStatus.Pending && this != ChatQuestionStatus.Submitting

@Composable
internal fun ChatQuestionCard(
  prompt: ChatQuestionPrompt,
  onDraftChanged: (ChatQuestionPrompt, (ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
  onSubmit: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onSkip: (ChatQuestionPrompt) -> Unit,
  modifier: Modifier = Modifier,
  onOpenDesktop: ((ChatQuestionPrompt) -> Unit)? = null,
  enabled: Boolean = true,
  scrollBody: Boolean = false,
  onDismissSummary: (() -> Unit)? = null,
) {
  val draft = prompt.draft
  var nowMs by remember(prompt.record.id) { mutableLongStateOf(System.currentTimeMillis()) }
  val status = prompt.status(nowMs)
  val pending = enabled && status == ChatQuestionStatus.Pending
  if (status.isSummary) {
    ChatQuestionSummary(prompt = prompt, status = status, onDismiss = onDismissSummary, modifier = modifier)
    return
  }
  LaunchedEffect(prompt.record.id, prompt.record.expiresAtMs, status) {
    while (status == ChatQuestionStatus.Pending || status == ChatQuestionStatus.Submitting) {
      delay(1000)
      nowMs = System.currentTimeMillis()
    }
  }

  Surface(
    modifier = modifier.fillMaxWidth(),
    shape = RoundedCornerShape(ClawTheme.radii.sheet),
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
      Column(
        // A bounded desktop card reserves its existing actions before measuring the
        // scrollable question, so long instructions cannot push Submit below the IME.
        modifier = if (scrollBody) Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()) else Modifier,
        verticalArrangement = Arrangement.spacedBy(14.dp),
      ) {
        prompt.record.message?.let { message ->
          Text(text = remember(message) { questionMessageText(message) }, style = ClawTheme.type.body, color = ClawTheme.colors.text)
        }
        if (onOpenDesktop != null && prompt.desktopHandoffQuestion() != null) {
          TextButton(onClick = { onOpenDesktop(prompt) }, enabled = pending) {
            Text(nativeString("Open desktop"))
          }
        }
        prompt.record.questions.forEach { question ->
          SecretStoreConsent(
            prompt = prompt,
            question = question,
            enabled = pending,
            onDraftChanged = { update -> onDraftChanged(prompt, update) },
          )
          QuestionSection(
            question = question,
            showQuestionText = question.question != prompt.record.message,
            draft = draft,
            enabled = pending,
            onDraftChanged = { update -> onDraftChanged(prompt, update) },
          )
        }
      }
      QuestionFooter(
        prompt = prompt,
        status = status,
        nowMs = nowMs,
        enabled = enabled,
        onSubmit = onSubmit,
        onSkip = onSkip,
      )
    }
  }
}

@Composable
private fun SecretStoreConsent(
  prompt: ChatQuestionPrompt,
  question: Question,
  enabled: Boolean,
  onDraftChanged: ((ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
) {
  val store = question.secretStore ?: return
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(
      text = nativeString("Requested by \$agent • \$session", prompt.record.agentId ?: nativeString("Unknown"), prompt.record.sessionKey ?: nativeString("Unknown")),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textMuted,
    )
    Text(
      text = nativeString("Stores \$name as \$kind", store.name, if (store.kind == "secret") nativeString("Protected secret") else nativeString("Agent-readable environment")),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.text,
    )
    store.reason?.takeIf { it.isNotEmpty() }?.let {
      Text(text = it, style = ClawTheme.type.body, color = ClawTheme.colors.text)
    }
    question.secretStoreExisting?.let { existing ->
      val updated = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(existing.updatedAtMs))
      Text(
        text = nativeString("Replaces \$name — last updated \$updated", store.name, updated),
        style = ClawTheme.type.caption,
        fontWeight = FontWeight.SemiBold,
        color = ClawTheme.colors.danger,
      )
      existing.updatedBy?.let {
        Text(text = nativeString("Updated by \$name", it), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
    }
    if (store.kind == "secret") {
      OutlinedTextField(
        value = prompt.draft.secretStoreAllowedHostsText ?: store.allowedHosts.orEmpty().joinToString(", "),
        onValueChange = { value -> onDraftChanged { it.copy(secretStoreAllowedHostsText = value) } },
        modifier = Modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text(nativeString("Allowed HTTPS hosts"), style = ClawTheme.type.body.copy(fontSize = LocalTextStyle.current.fontSize)) },
        placeholder = { Text(nativeString("api.example.com, uploads.example.com"), style = ClawTheme.type.body) },
        textStyle = ClawTheme.type.body,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
        maxLines = 4,
      )
      Text(
        text = nativeString("Exact hostnames only, separated by commas or spaces. Leave empty for config SecretRefs without proxy use."),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun ChatQuestionSummary(
  prompt: ChatQuestionPrompt,
  status: ChatQuestionStatus,
  onDismiss: (() -> Unit)?,
  modifier: Modifier = Modifier,
) {
  Surface(
    modifier = modifier.fillMaxWidth(),
    shape = RoundedCornerShape(ClawTheme.radii.row),
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Column(
        modifier = Modifier.weight(1f).padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        prompt.record.questions.forEach { question ->
          Column {
            Text(
              text = question.header + ':',
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.text,
              fontWeight = FontWeight.SemiBold,
            )
            Text(
              text = terminalQuestionAnswer(prompt, question, status),
              style = ClawTheme.type.caption,
              color = ClawTheme.colors.textMuted,
            )
          }
        }
      }
      if (onDismiss != null) {
        val header =
          prompt.record.questions
            .firstOrNull()
            ?.header
        val dismiss = nativeString("Dismiss")
        ClawPlainIconButton(
          icon = Icons.Default.Close,
          contentDescription = if (header.isNullOrBlank()) dismiss else "$dismiss: $header",
          onClick = onDismiss,
        )
      }
    }
  }
}

@Composable
private fun QuestionSection(
  question: Question,
  showQuestionText: Boolean,
  draft: ChatQuestionDraft,
  enabled: Boolean,
  onDraftChanged: ((ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
) {
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(
      text = question.header.uppercase(),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.text,
      fontWeight = FontWeight.SemiBold,
    )
    if (showQuestionText) {
      Text(text = question.question, style = ClawTheme.type.body, color = ClawTheme.colors.text)
    }
    question.options.forEach { option ->
      val selected = (option.value ?: option.label) in draft.selectedOptions[question.questionId].orEmpty()
      Surface(
        onClick = { onDraftChanged { it.toggle(question, option.value ?: option.label) } },
        modifier =
          Modifier.semantics {
            if (question.multiSelect == true) {
              role = Role.Checkbox
              toggleableState = if (selected) ToggleableState.On else ToggleableState.Off
            } else {
              role = Role.RadioButton
              this.selected = selected
            }
          },
        enabled = enabled,
        shape = RoundedCornerShape(ClawTheme.radii.row),
        color = if (selected) ClawTheme.colors.surfacePressed else ClawTheme.colors.surface,
      ) {
        Row(
          modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
          verticalAlignment = Alignment.Top,
        ) {
          if (question.multiSelect == true) {
            Checkbox(checked = selected, onCheckedChange = null, enabled = enabled)
          } else {
            RadioButton(selected = selected, onClick = null, enabled = enabled)
          }
          Spacer(Modifier.width(6.dp))
          Column(modifier = Modifier.weight(1f)) {
            Text(text = option.label, style = ClawTheme.type.body, color = ClawTheme.colors.text)
            option.description?.takeIf { it.isNotBlank() }?.let { description ->
              Text(text = description, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
            }
          }
        }
      }
    }
    if (question.options.isEmpty() || question.isOther == true) {
      val secret = question.isSecret == true
      OutlinedTextField(
        value = draft.otherText[question.questionId].orEmpty(),
        onValueChange = { value -> onDraftChanged { it.setOther(question, value) } },
        modifier = Modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text(if (secret) nativeString("Secret value") else nativeString("Other answer")) },
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions =
          if (secret) KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false) else KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        minLines = 1,
        maxLines = if (secret) 1 else 4,
      )
    }
  }
}

@Composable
private fun QuestionFooter(
  prompt: ChatQuestionPrompt,
  status: ChatQuestionStatus,
  nowMs: Long,
  enabled: Boolean,
  onSubmit: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onSkip: (ChatQuestionPrompt) -> Unit,
) {
  val answers = prompt.draft.answers(prompt.record.questions)
  Row(verticalAlignment = Alignment.CenterVertically) {
    Text(
      text = questionCountdown(prompt.record.expiresAtMs, nowMs),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textMuted,
    )
    Spacer(Modifier.weight(1f))
    TextButton(
      onClick = { onSkip(prompt) },
      enabled = enabled && status == ChatQuestionStatus.Pending,
    ) {
      Text(nativeString("Skip"))
    }
    ClawPrimaryButton(
      text =
        if (status == ChatQuestionStatus.Submitting && !prompt.skipping) {
          nativeString("Submitting…")
        } else {
          nativeString("Submit")
        },
      onClick = { answers?.let { onSubmit(prompt, it) } },
      enabled = enabled && answers != null && status == ChatQuestionStatus.Pending,
    )
  }
  prompt.errorText?.let { error ->
    Text(text = error, style = ClawTheme.type.caption, color = ClawTheme.colors.danger)
  }
}

internal fun terminalQuestionAnswer(
  prompt: ChatQuestionPrompt,
  question: Question,
  status: ChatQuestionStatus,
): String {
  if (status == ChatQuestionStatus.Cancelled) return nativeString("Skipped")
  if (status == ChatQuestionStatus.Expired) return nativeString("Expired")
  if (status == ChatQuestionStatus.Unavailable) return nativeString("Unavailable")
  // Secret terminal summaries never echo submitted answer text.
  if (question.isSecret != true) {
    prompt.record.answers?.answers?.get(question.questionId)?.takeIf { it.isNotEmpty() }?.let {
      return it.joinToString(", ") { value -> question.options.firstOrNull { option -> (option.value ?: option.label) == value }?.label ?: value }
    }
  }
  return if (status == ChatQuestionStatus.AnsweredElsewhere) nativeString("Answered elsewhere") else nativeString("Answered")
}

internal fun questionCountdown(
  expiresAtMs: Long,
  nowMs: Long,
): String {
  val seconds = ((expiresAtMs - nowMs).coerceAtLeast(0) + 999) / 1000
  return (seconds / 60).toString() + ':' + (seconds % 60).toString().padStart(2, '0')
}
