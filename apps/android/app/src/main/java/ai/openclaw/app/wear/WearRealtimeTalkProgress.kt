package ai.openclaw.app.wear

import ai.openclaw.app.voice.RealtimeAgentConsult
import ai.openclaw.wear.shared.WearRealtimeTalkStatus

internal enum class ActiveTalkState(
  val status: WearRealtimeTalkStatus,
  val text: String,
) {
  Connecting(WearRealtimeTalkStatus.CONNECTING, "Connecting…"),
  Listening(WearRealtimeTalkStatus.LISTENING, "Listening"),
  Thinking(WearRealtimeTalkStatus.THINKING, "Agent working"),
  Speaking(WearRealtimeTalkStatus.SPEAKING, "Speaking…"),
}

internal data class WearRealtimeTalkProgress(
  val connecting: Boolean = false,
  val outputActive: Boolean = false,
  val openConsults: Set<RealtimeAgentConsult> = emptySet(),
  val answeringConsults: Set<RealtimeAgentConsult> = emptySet(),
  val replyPending: Boolean = false,
  val questionPending: Boolean = false,
  val callIdsAwaitingQuestion: Set<String> = emptySet(),
  val settledCallIdsAwaitingQuestion: Set<String> = emptySet(),
) {
  fun relayReady(): WearRealtimeTalkProgress = withoutQuestionWaits(callIdsAwaitingQuestion).copy(questionPending = false)

  fun userTurnFinished(): WearRealtimeTalkProgress =
    when {
      callIdsAwaitingQuestion.isNotEmpty() -> withoutQuestionWaits(setOf(callIdsAwaitingQuestion.first()))
      outputActive -> this
      else -> copy(questionPending = true)
    }

  fun consultCalled(
    callId: String,
    forced: Boolean,
  ): WearRealtimeTalkProgress =
    when {
      questionPending -> copy(questionPending = false)
      forced -> this
      else -> copy(callIdsAwaitingQuestion = callIdsAwaitingQuestion + callId)
    }

  fun consultOpened(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = copy(openConsults = openConsults + consult)

  fun consultAnswerSubmitting(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = if (consult in openConsults) copy(answeringConsults = answeringConsults + consult) else this

  fun consultClosed(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = withoutConsults(setOf(consult))

  fun consultCancelled(callId: String): WearRealtimeTalkProgress = withoutConsults(openConsults.filterTo(mutableSetOf()) { it.callId == callId }).withoutQuestionWaits(setOf(callId))

  fun consultResultDelivered(callId: String): WearRealtimeTalkProgress {
    val delivered = answeringConsults.filterTo(mutableSetOf()) { it.callId == callId }
    if (delivered.isEmpty()) {
      return if (callId in callIdsAwaitingQuestion) copy(settledCallIdsAwaitingQuestion = settledCallIdsAwaitingQuestion + callId) else this
    }
    return withoutConsults(delivered).withoutQuestionWaits(setOf(callId)).copy(replyPending = true)
  }

  fun outputQueued(): WearRealtimeTalkProgress = copy(outputActive = true, replyPending = false, questionPending = false)

  fun outputDrained(): WearRealtimeTalkProgress = copy(outputActive = false)

  fun replyEnded(): WearRealtimeTalkProgress = withoutQuestionWaits(settledCallIdsAwaitingQuestion).copy(replyPending = false)

  fun outputCleared(turnCancelled: Boolean): WearRealtimeTalkProgress =
    (if (turnCancelled) withoutConsults(openConsults) else this)
      .withoutQuestionWaits(if (turnCancelled) callIdsAwaitingQuestion else settledCallIdsAwaitingQuestion)
      .copy(replyPending = false, questionPending = false)

  private fun withoutConsults(consults: Set<RealtimeAgentConsult>): WearRealtimeTalkProgress = copy(openConsults = openConsults - consults, answeringConsults = answeringConsults - consults)

  private fun withoutQuestionWaits(callIds: Set<String>): WearRealtimeTalkProgress =
    copy(
      callIdsAwaitingQuestion = callIdsAwaitingQuestion - callIds,
      settledCallIdsAwaitingQuestion = settledCallIdsAwaitingQuestion - callIds,
    )
}

internal fun deriveWatchStatus(progress: WearRealtimeTalkProgress): ActiveTalkState =
  when {
    progress.connecting -> ActiveTalkState.Connecting
    progress.outputActive -> ActiveTalkState.Speaking
    progress.openConsults.isNotEmpty() || progress.replyPending || progress.questionPending -> ActiveTalkState.Thinking
    else -> ActiveTalkState.Listening
  }
