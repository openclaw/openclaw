package ai.openclaw.app.ui

import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatQuestionStatus
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.takeUtf16Safe

internal enum class SidebarAttentionKind { Question, Approval }

internal data class SidebarAttentionRequest(
  val kind: SidebarAttentionKind,
  val id: String,
  val sessionKey: String,
  val preview: String,
  val count: Int,
  val createdAtMs: Long,
)

internal data class SidebarAttention(
  val requests: List<SidebarAttentionRequest>,
  val gatewayStableId: String?,
) {
  val first: SidebarAttentionRequest get() = requests.first()
  val count: Int get() = requests.filter { it.kind == first.kind }.sumOf { it.count }
  val status: String get() =
    when (first.kind) {
      SidebarAttentionKind.Question -> if (count == 1) nativeString("Waiting for answer") else nativeString("\${count} questions need answers", count)
      SidebarAttentionKind.Approval -> if (count == 1) nativeString("Waiting for approval") else nativeString("\${count} approvals need review", count)
    }
  val more: String? get() = (count - 1).takeIf { it > 0 }?.let { nativeString("+\${count} more", it) }
  val label: String get() = listOfNotNull(status, first.preview.takeIf { it.isNotBlank() }, more).joinToString("\n")
}

internal fun sidebarAttentionSessionKey(
  key: String,
  agentId: String?,
): String {
  val trimmed = key.trim()
  return if (trimmed.startsWith("agent:")) trimmed else "agent:${agentId?.trim()?.takeIf { it.isNotEmpty() } ?: "main"}:$trimmed"
}

internal fun sidebarAttentionRequests(
  questions: List<ChatQuestionPrompt>,
  approvals: List<GatewayExecApprovalSummary>,
  defaultAgentId: String?,
  nowMs: Long = System.currentTimeMillis(),
): List<SidebarAttentionRequest> {
  val pendingQuestions =
    questions.mapNotNull { prompt ->
      val record = prompt.record
      val key = record.sessionKey?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
      if (prompt.status(nowMs) !in setOf(ChatQuestionStatus.Pending, ChatQuestionStatus.Submitting)) return@mapNotNull null
      SidebarAttentionRequest(
        SidebarAttentionKind.Question,
        record.id,
        sidebarAttentionSessionKey(key, record.agentId ?: defaultAgentId),
        attentionPreview(
          record.questions
            .firstOrNull()
            ?.question
            .orEmpty(),
        ),
        record.questions.size,
        record.createdAtMs,
      )
    }
  val pendingApprovals =
    approvals.mapNotNull { approval ->
      val key = approval.sessionKey?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
      if (approval.expiresAtMs?.let { it <= nowMs } == true) return@mapNotNull null
      SidebarAttentionRequest(SidebarAttentionKind.Approval, approval.id, sidebarAttentionSessionKey(key, approval.agentId ?: defaultAgentId), attentionPreview(approval.title ?: approval.commandText.resolveNativeText()), 1, approval.createdAtMs ?: Long.MAX_VALUE)
    }
  return pendingQuestions + pendingApprovals
}

internal fun summarizeSidebarAttention(
  requests: List<SidebarAttentionRequest>,
  gatewayStableId: String?,
): SidebarAttention? =
  requests
    .distinctBy { it.kind to it.id }
    .sortedWith(compareBy<SidebarAttentionRequest> { it.createdAtMs }.thenBy { it.id }.thenBy { it.kind.name })
    .takeIf { it.isNotEmpty() }
    ?.let { SidebarAttention(it, gatewayStableId) }

private fun attentionPreview(text: String): String {
  val line = text.replace(Regex("\\s+"), " ").trim()
  return if (line.length > 240) line.takeUtf16Safe(239) + "…" else line
}
