package ai.openclaw.app.chat

import ai.openclaw.app.gateway.Question
import ai.openclaw.app.gateway.QuestionAnswers
import ai.openclaw.app.gateway.QuestionOption
import ai.openclaw.app.gateway.QuestionRecord
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

enum class ChatQuestionStatus {
  Pending,
  Submitting,
  Answered,
  AnsweredElsewhere,
  Expired,
  Cancelled,
  Unavailable,
}

data class ChatQuestionPrompt(
  val record: QuestionRecord,
  val submitting: Boolean = false,
  val skipping: Boolean = false,
  val answeredLocally: Boolean = false,
  val errorText: String? = null,
  val terminalObservedAtMs: Long? = null,
  val recoveryUnavailable: Boolean = false,
  // Process-only input can contain secrets; it must not enter saved or persisted state.
  val draft: ChatQuestionDraft = if (record.status == "pending") ChatQuestionDraft.fromQuestions(record.questions) else ChatQuestionDraft(),
  internal val promptOwner: Any = Any(),
) {
  fun status(nowMs: Long = System.currentTimeMillis()): ChatQuestionStatus =
    when {
      recoveryUnavailable -> ChatQuestionStatus.Unavailable
      record.status == "answered" -> if (answeredLocally) ChatQuestionStatus.Answered else ChatQuestionStatus.AnsweredElsewhere
      record.status == "cancelled" -> ChatQuestionStatus.Cancelled
      record.status == "expired" -> ChatQuestionStatus.Expired
      submitting -> ChatQuestionStatus.Submitting
      nowMs >= record.expiresAtMs -> ChatQuestionStatus.Expired
      else -> ChatQuestionStatus.Pending
    }
}

/** Only a live, task-bound request can present a desktop, never transcript tool activity. */
internal fun ChatQuestionPrompt.desktopHandoffQuestion(): Question? {
  if (record.sessionKey.isNullOrBlank() || record.runId.isNullOrBlank()) return null
  if (status() !in setOf(ChatQuestionStatus.Pending, ChatQuestionStatus.Submitting)) return null
  return record.questions.singleOrNull()?.takeIf { it.desktopSourceID() != null }
}

/** Viewer route projection only; desktop.observe retains authority over the exact source. */
internal fun Question.desktopSourceID(): String? {
  val source = desktop?.source as? JsonObject ?: return null

  fun string(key: String): String? = (source[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
  return when (string("kind")) {
    "host" -> "gateway".takeIf { source.keys == setOf("kind") }
    "node" -> string("nodeId")?.takeIf { it.isNotBlank() && source.keys == setOf("kind", "nodeId") }?.let { "node:$it" }
    "environment" -> string("environmentId")?.takeIf { it.isNotBlank() && source.keys == setOf("kind", "environmentId") }
    else -> null
  }
}

data class ChatQuestionDraft(
  val selectedOptions: Map<String, Set<String>> = emptyMap(),
  val otherText: Map<String, String> = emptyMap(),
  val secretStoreAllowedHostsText: String? = null,
  val otherSelected: Set<String> = emptySet(),
) {
  companion object {
    fun fromQuestions(questions: List<Question>): ChatQuestionDraft {
      val selected = mutableMapOf<String, Set<String>>()
      val text = mutableMapOf<String, String>()
      for (question in questions) {
        if (question.isSecret == true) continue
        val defaults = question.defaultAnswers ?: continue
        val values = question.options.map { it.value ?: it.label }.toSet()
        selected[question.questionId] = defaults.filter { it in values }.toSet()
        text[question.questionId] = defaults.filter { it !in values }.joinToString(if (question.answerFormat == "lines") "\n" else "")
      }
      return ChatQuestionDraft(selectedOptions = selected, otherText = text)
    }
  }

  fun secretStoreAllowedHosts(questions: List<Question>): List<String>? {
    val store = questions.firstOrNull()?.secretStore?.takeIf { it.kind == "secret" } ?: return null
    return secretStoreAllowedHostsText?.split(Regex("[,\\s]+"))?.filter { it.isNotEmpty() } ?: store.allowedHosts.orEmpty()
  }

  fun usesOther(question: Question): Boolean = question.questionId in otherSelected || !otherText[question.questionId].isNullOrEmpty()

  fun toggleOther(question: Question): ChatQuestionDraft {
    val id = question.questionId
    if (question.multiSelect == true && usesOther(question)) return copy(otherSelected = otherSelected - id, otherText = otherText + (id to ""))
    return copy(
      selectedOptions = if (question.multiSelect == true) selectedOptions else selectedOptions + (id to emptySet()),
      otherSelected = otherSelected + id,
    )
  }

  fun toggle(
    question: Question,
    value: String,
  ): ChatQuestionDraft {
    if (question.options.none { (it.value ?: it.label) == value }) return this
    val selected = selectedOptions[question.questionId].orEmpty()
    val next =
      when {
        question.multiSelect == true -> if (value in selected) selected - value else selected + value
        selected == setOf(value) -> emptySet()
        else -> setOf(value)
      }
    return copy(
      selectedOptions = selectedOptions + (question.questionId to next),
      otherText = if (question.multiSelect != true && next.isNotEmpty()) otherText + (question.questionId to "") else otherText,
      otherSelected = if (question.multiSelect != true) otherSelected - question.questionId else otherSelected,
    )
  }

  fun setOther(
    question: Question,
    value: String,
  ): ChatQuestionDraft {
    if (question.options.isNotEmpty() && question.isOther != true) return this
    val clearOptions = question.multiSelect != true && (if (question.isSecret == true || question.presentation == "form") value.isNotEmpty() else value.isNotBlank())
    return copy(
      selectedOptions = if (clearOptions) selectedOptions + (question.questionId to emptySet()) else selectedOptions,
      otherText = otherText + (question.questionId to value),
      otherSelected = otherSelected + question.questionId,
    )
  }

  fun answers(questions: List<Question>): Map<String, List<String>>? {
    val result = linkedMapOf<String, List<String>>()
    for (question in questions) {
      val selected = selectedOptions[question.questionId].orEmpty()
      val values = question.options.mapNotNull { option -> (option.value ?: option.label).takeIf { it in selected } }.toMutableList()
      val text = otherText[question.questionId]?.let { if (question.isSecret == true || question.presentation == "form") it else it.trim() }
      text?.takeIf { it.isNotEmpty() }?.let { value ->
        if (question.answerFormat == "lines") values.addAll(value.replace("\r\n", "\n").split('\n')) else values.add(value)
      }
      if (values.isEmpty() && question.allowEmpty != true) return null
      result[question.questionId] = values
    }
    return result
  }
}

/** How a transcript question ended; the Gateway forgets its own record after a restart. */
@Serializable
data class ChatQuestionOutcome(
  val status: String,
  val answers: QuestionAnswers? = null,
)

data class ChatAsyncQuestion(
  val title: String,
  val options: List<String> = emptyList(),
)

private fun JsonObject.text(key: String): String? =
  (this[key] as? JsonPrimitive)
    ?.takeIf { it.isString }
    ?.content
    ?.trim()
    ?.takeIf(String::isNotEmpty)

internal fun isAskUserTool(name: String): Boolean = name.removePrefix("mcp__openclaw__") == "ask_user"

internal fun parseAskedQuestions(args: JsonObject?): List<Question> =
  (args?.get("questions") as? JsonArray).orEmpty().mapNotNull { element ->
    val question = element as? JsonObject ?: return@mapNotNull null
    Question(
      questionId = question.text("id") ?: return@mapNotNull null,
      header = question.text("header").orEmpty(),
      question = question.text("question") ?: return@mapNotNull null,
      options =
        (question["options"] as? JsonArray).orEmpty().mapNotNull { option ->
          (option as? JsonObject)?.text("label")?.let { QuestionOption(label = it, description = option.text("description")) }
        },
    )
  }

/** ask_user ends its result text with one JSON line. A shortened result stays an ordinary tool row. */
internal fun parseQuestionOutcome(content: JsonElement?): ChatQuestionOutcome? {
  val text = (content as? JsonPrimitive)?.contentOrNull ?: ((content as? JsonArray)?.lastOrNull() as? JsonObject)?.text("text") ?: return null
  val payload = runCatching { Json.parseToJsonElement(text.substringAfterLast("\n\n")) as? JsonObject }.getOrNull() ?: return null
  return when (payload.text("status")) {
    "answered" -> runCatching { ChatQuestionOutcome("answered", Json.decodeFromJsonElement(QuestionAnswers.serializer(), payload.getValue("answers"))) }.getOrNull()
    "no_answer" -> ChatQuestionOutcome(if (text.startsWith("No answer arrived")) "expired" else "cancelled")
    else -> null
  }
}

internal fun answerHeading(title: String): String = title.replace('\r', ' ').replace('\n', ' ')

internal fun parseAsyncQuestions(delivery: JsonObject?): List<ChatAsyncQuestion> {
  val questions =
    (delivery?.get("questions") as? JsonArray).orEmpty().mapNotNull { element ->
      val question = element as? JsonObject ?: return@mapNotNull null
      ChatAsyncQuestion(
        title = question.text("title") ?: return@mapNotNull null,
        options = (question["options"] as? JsonArray).orEmpty().mapNotNull { JsonObject(mapOf("label" to it)).text("label") },
      )
    }
  val counts = questions.groupingBy { answerHeading(it.title) }.eachCount()
  if (counts.size == questions.size) return questions
  return questions.mapIndexed { index, question ->
    if (counts.getValue(answerHeading(question.title)) == 1) return@mapIndexed question
    var title = "${index + 1}. ${question.title}"
    while (answerHeading(title) in counts) title = "${index + 1}. $title"
    question.copy(title = title)
  }
}

internal fun answerableQuestionIds(
  messages: List<ChatMessage>,
  gapAfterEntryId: String?,
  pendingReplyIds: List<String>,
): Set<String> {
  val gap = gapAfterEntryId?.let { id -> messages.indexOfLast { it.entryId == id } }
  if (gap == -1) return emptySet()
  return buildSet {
    for ((index, message) in messages.withIndex()) {
      if (gap != null && index <= gap) continue
      if (message.asyncQuestions.isNotEmpty()) message.entryId?.let { add(it) }
      if (message.role == "user") message.replyTo?.entryId?.let { remove(it) }
    }
    removeAll(pendingReplyIds)
  }
}

internal fun questionsForSession(
  prompts: List<ChatQuestionPrompt>,
  sessionKey: String,
  mainSessionKey: String,
  activeAgentId: String,
): List<ChatQuestionPrompt> {
  val main = mainSessionKey.trim().ifEmpty { "main" }
  val current = sessionKey.trim().let { if (it == "main") main else it }
  val activeAgent = activeAgentId.trim().lowercase()
  return prompts.filter { prompt ->
    val key = prompt.record.sessionKey?.trim() ?: return@filter true
    val sessionMatches = key == sessionKey || key == current || (key == "main" && current == main)
    val promptAgent =
      prompt.record.agentId
        ?.trim()
        .orEmpty()
        .lowercase()
    sessionMatches && (promptAgent.isEmpty() || activeAgent.isEmpty() || promptAgent == activeAgent)
  }
}
