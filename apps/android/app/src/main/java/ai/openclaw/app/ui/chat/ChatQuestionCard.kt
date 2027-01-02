package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatAsyncQuestion
import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatQuestionStatus
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawOutlinedField
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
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

/** One pending question opens by itself. With several, the person chooses which one to answer. */
internal class OpenQuestion(
  private val pendingIds: List<String>,
  private val openId: String?,
  private val setOpenId: (String?) -> Unit,
) {
  fun isCollapsed(prompt: ChatQuestionPrompt): Boolean = pendingIds.size > 1 && prompt.record.id in pendingIds && prompt.record.id != openId

  fun expand(prompt: ChatQuestionPrompt) = setOpenId(prompt.record.id)

  fun collapse(): (() -> Unit)? = if (pendingIds.size > 1) ({ setOpenId(null) }) else null
}

@Composable
internal fun rememberOpenQuestion(prompts: List<ChatQuestionPrompt>): OpenQuestion {
  val pendingIds = prompts.filter { it.status() in setOf(ChatQuestionStatus.Pending, ChatQuestionStatus.Submitting) }.map { it.record.id }
  var openId by rememberSaveable { mutableStateOf<String?>(null) }
  LaunchedEffect(pendingIds) { pendingIds.singleOrNull()?.let { openId = it } }
  return OpenQuestion(pendingIds, openId) { openId = it }
}

@Composable
internal fun ChatAsyncQuestionChoices(
  questions: List<ChatAsyncQuestion>,
  onChoose: (ChatAsyncQuestion, String) -> Unit,
) {
  questions.filter { it.options.isNotEmpty() }.forEach { question ->
    val quote = if (questions.size > 1) listOf("> ${question.title.replace(Regex("[\\r\\n]"), " ").take(512)}") else emptyList()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      if (questions.size > 1) Text(question.title, style = ClawTheme.type.label, color = ClawTheme.colors.text)
      question.options.forEach { option ->
        ClawSecondaryButton(
          option,
          { onChoose(question, (quote + option).joinToString("\n\n")) },
          Modifier.fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
internal fun ChatQuestionCard(
  prompt: ChatQuestionPrompt,
  onDraftChanged: (ChatQuestionPrompt, (ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
  onSubmit: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onSkip: (ChatQuestionPrompt) -> Unit,
  modifier: Modifier = Modifier,
  onOpenDesktop: ((ChatQuestionPrompt) -> Unit)? = null,
  openQuestion: OpenQuestion? = null,
  enabled: Boolean = true,
  scrollBody: Boolean = false,
) {
  var nowMs by remember(prompt.record.id) { mutableLongStateOf(System.currentTimeMillis()) }
  val status = prompt.status(nowMs)
  if (status != ChatQuestionStatus.Pending && status != ChatQuestionStatus.Submitting) {
    ChatQuestionSummary(prompt = prompt, status = status, modifier = modifier)
    return
  }
  LaunchedEffect(prompt.record.id, prompt.record.expiresAtMs) {
    delay((prompt.record.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0))
    nowMs = System.currentTimeMillis()
  }
  if (openQuestion?.isCollapsed(prompt) == true) {
    val title =
      prompt.record.questions
        .first()
        .question
    val answerLabel = nativeString("Answer: \$title", title)
    ClawRow(
      title = title,
      modifier = modifier.semantics(mergeDescendants = true) { contentDescription = answerLabel },
      detail = nativeString("Pending"),
      icon = questionIcon(R.drawable.ic_symbol_help_outline),
      trailing = { QuestionIcon(R.drawable.ic_symbol_edit, Modifier.size(19.dp)) },
      onClick = { openQuestion.expand(prompt) },
    )
    return
  }

  val pending = enabled && status == ChatQuestionStatus.Pending
  val answers = prompt.draft.answers(prompt.record.questions)
  var attempts by remember(prompt.record.id) { mutableIntStateOf(0) }
  val missing = if (attempts > 0 && answers == null) prompt.record.questions.firstOrNull { prompt.draft.answers(listOf(it)) == null } else null
  Surface(
    modifier = modifier.fillMaxWidth(),
    shape = RoundedCornerShape(20.dp),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Column(modifier = Modifier.padding(16.dp)) {
      Column(
        // A bounded desktop card reserves its existing actions before measuring the
        // scrollable question, so long instructions cannot push Submit below the IME.
        modifier = if (scrollBody) Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()) else Modifier,
        verticalArrangement = Arrangement.spacedBy(16.dp),
      ) {
        prompt.record.message?.takeIf { message -> prompt.record.questions.none { it.question == message } }?.let { message ->
          Text(text = remember(message) { questionMessageText(message) }, style = ClawTheme.type.body)
        }
        if (onOpenDesktop != null && prompt.desktopHandoffQuestion() != null) {
          ClawTextButton(nativeString("Open desktop"), onClick = { onOpenDesktop(prompt) }, enabled = pending)
        }
        prompt.record.questions.forEach { question ->
          SecretStoreConsent(prompt = prompt, question = question, enabled = pending, onDraftChanged = { update -> onDraftChanged(prompt, update) })
          QuestionSection(
            question = question,
            draft = prompt.draft,
            enabled = pending,
            missingAttempt = attempts.takeIf { question == missing },
            onDraftChanged = { update -> onDraftChanged(prompt, update) },
          )
        }
      }
      prompt.errorText?.let { QuestionAlert(it) }
      Row(Modifier.fillMaxWidth().padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        openQuestion?.collapse()?.let { ClawPlainIconButton(questionIcon(R.drawable.ic_symbol_expand_less), nativeString("Collapse question"), it) }
        FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
          ClawTextButton(nativeString("Skip"), onClick = { onSkip(prompt) }, enabled = pending)
          ClawPrimaryButton(
            text = if (status == ChatQuestionStatus.Submitting && !prompt.skipping) nativeString("Submitting…") else nativeString("Submit"),
            onClick = { if (answers == null) attempts++ else onSubmit(prompt, answers) },
            enabled = pending,
          )
        }
      }
    }
  }
}

@Composable
private fun questionIcon(
  @DrawableRes id: Int,
): ImageVector = ImageVector.vectorResource(id)

@Composable
private fun QuestionIcon(
  @DrawableRes id: Int,
  modifier: Modifier = Modifier,
) = Icon(questionIcon(id), contentDescription = null, modifier = modifier, tint = ClawTheme.colors.textMuted)

@Composable
private fun QuestionTitle(text: String) {
  Text(text, Modifier.semantics { heading() }, style = ClawTheme.type.section, color = ClawTheme.colors.text)
}

@Composable
private fun QuestionAlert(text: String) {
  Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.danger)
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
    )
    store.reason?.takeIf { it.isNotEmpty() }?.let { Text(text = it, style = ClawTheme.type.body, color = ClawTheme.colors.text) }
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
      ClawOutlinedField(
        label = nativeString("Allowed HTTPS hosts"),
        value = prompt.draft.secretStoreAllowedHostsText ?: store.allowedHosts.orEmpty().joinToString(", "),
        onValueChange = { value -> onDraftChanged { it.copy(secretStoreAllowedHostsText = value) } },
        enabled = enabled,
        placeholder = nativeString("api.example.com, uploads.example.com"),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
      )
      Text(
        text = nativeString("Exact hostnames only, separated by commas or spaces. Leave empty for config SecretRefs without proxy use."),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

/** The read-only record a question leaves in its turn. */
@Composable
private fun ChatQuestionSummary(
  prompt: ChatQuestionPrompt,
  status: ChatQuestionStatus,
  modifier: Modifier = Modifier,
) {
  Column(modifier = modifier.fillMaxWidth().padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
    Text(questionStatusLabel(status), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal), color = ClawTheme.colors.textMuted)
    prompt.record.questions.forEach { question ->
      QuestionTitle(question.question)
      submittedAnswer(prompt, question, status)?.let { Text(it, style = ClawTheme.type.body, color = ClawTheme.colors.text) }
    }
  }
}

@Composable
private fun QuestionSection(
  question: Question,
  draft: ChatQuestionDraft,
  enabled: Boolean,
  missingAttempt: Int?,
  onDraftChanged: ((ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
) {
  val secret = question.isSecret == true
  val freeText = question.options.isEmpty()
  val other = freeText || draft.usesOther(question)
  val focus = remember { FocusRequester() }
  var choseOther by remember { mutableStateOf(false) }
  LaunchedEffect(missingAttempt, choseOther) {
    if (other && (missingAttempt != null || choseOther)) focus.requestFocus()
  }
  Column {
    QuestionTitle(question.question)
    question.options.forEach { option ->
      val value = option.value ?: option.label
      QuestionChoice(
        label = option.label,
        detail = option.description?.takeIf { it.isNotBlank() },
        multiple = question.multiSelect == true,
        selected = value in draft.selectedOptions[question.questionId].orEmpty(),
        enabled = enabled,
      ) {
        choseOther = false
        onDraftChanged { it.toggle(question, value) }
      }
    }
    if (!freeText && question.isOther == true) {
      QuestionChoice(nativeString("Something else"), detail = null, multiple = question.multiSelect == true, selected = other, enabled = enabled) {
        choseOther = true
        onDraftChanged { it.toggleOther(question) }
      }
    }
    if (other) {
      ClawOutlinedField(
        label = if (secret) nativeString("Secret value") else nativeString("Your answer"),
        value = draft.otherText[question.questionId].orEmpty(),
        onValueChange = { value -> onDraftChanged { it.setOther(question, value) } },
        enabled = enabled,
        modifier = Modifier.padding(vertical = 8.dp).focusRequester(focus),
        secret = secret,
        keyboardOptions =
          if (secret) KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false) else KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
      )
    }
    if (missingAttempt != null) QuestionAlert(nativeString("Enter an answer or choose an option."))
  }
}

@Composable
private fun QuestionChoice(
  label: String,
  detail: String?,
  multiple: Boolean,
  selected: Boolean,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  val behavior =
    if (multiple) {
      Modifier.toggleable(value = selected, enabled = enabled, role = Role.Checkbox) { onClick() }
    } else {
      Modifier.selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
    }
  val icon =
    when {
      multiple && selected -> R.drawable.ic_symbol_check_box
      multiple -> R.drawable.ic_symbol_check_box_outline_blank
      selected -> R.drawable.ic_symbol_radio_button_checked
      else -> R.drawable.ic_symbol_radio_button_unchecked
    }
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .then(behavior)
        .heightIn(min = ClawTheme.spacing.row)
        .padding(horizontal = 8.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) { QuestionIcon(icon, Modifier.size(ClawTheme.spacing.rowIcon)) }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(label, style = ClawTheme.type.body)
      detail?.let { Text(it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
    }
  }
}

private fun questionStatusLabel(status: ChatQuestionStatus): String =
  when (status) {
    ChatQuestionStatus.Cancelled -> nativeString("Skipped")
    ChatQuestionStatus.Expired -> nativeString("Question expired")
    ChatQuestionStatus.Unavailable -> nativeString("Unavailable")
    ChatQuestionStatus.AnsweredElsewhere -> nativeString("Answered elsewhere")
    else -> nativeString("Answered")
  }

/** Secret answers are never echoed. */
internal fun submittedAnswer(
  prompt: ChatQuestionPrompt,
  question: Question,
  status: ChatQuestionStatus,
): String? {
  if (question.isSecret == true || status !in setOf(ChatQuestionStatus.Answered, ChatQuestionStatus.AnsweredElsewhere)) return null
  val values =
    prompt.record.answers
      ?.answers
      ?.get(question.questionId)
      ?.takeIf { it.isNotEmpty() } ?: return null
  return values.joinToString(", ") { value -> question.options.firstOrNull { (it.value ?: it.label) == value }?.label ?: value }
}

internal fun questionCountdown(
  expiresAtMs: Long,
  nowMs: Long,
): String {
  val seconds = ((expiresAtMs - nowMs).coerceAtLeast(0) + 999) / 1000
  return (seconds / 60).toString() + ':' + (seconds % 60).toString().padStart(2, '0')
}
