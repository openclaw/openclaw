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
  val consultsAwaitingQuestion: Int = 0,
) {
  fun relayReady(): WearRealtimeTalkProgress = copy(questionPending = false, consultsAwaitingQuestion = 0)

  fun userTurnFinished(): WearRealtimeTalkProgress =
    when {
      consultsAwaitingQuestion > 0 -> copy(consultsAwaitingQuestion = consultsAwaitingQuestion - 1)
      outputActive -> this
      else -> copy(questionPending = true)
    }

  fun consultCalled(): WearRealtimeTalkProgress =
    if (questionPending) {
      copy(questionPending = false)
    } else {
      copy(consultsAwaitingQuestion = consultsAwaitingQuestion + 1)
    }

  fun consultOpened(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = copy(openConsults = openConsults + consult)

  fun consultAnswerSubmitting(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = if (consult in openConsults) copy(answeringConsults = answeringConsults + consult) else this

  fun consultClosed(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = withoutConsults(setOf(consult))

  fun consultCancelled(callId: String): WearRealtimeTalkProgress = withoutConsults(openConsults.filterTo(mutableSetOf()) { it.callId == callId })

  fun consultResultDelivered(callId: String): WearRealtimeTalkProgress {
    val delivered = answeringConsults.filterTo(mutableSetOf()) { it.callId == callId }
    if (delivered.isEmpty()) return this
    return withoutConsults(delivered).copy(replyPending = true, consultsAwaitingQuestion = 0)
  }

  fun outputQueued(): WearRealtimeTalkProgress = copy(outputActive = true, replyPending = false, questionPending = false)

  fun outputDrained(): WearRealtimeTalkProgress = copy(outputActive = false)

  fun replyEnded(): WearRealtimeTalkProgress = copy(replyPending = false)

  fun outputCleared(turnCancelled: Boolean): WearRealtimeTalkProgress =
    (if (turnCancelled) withoutConsults(openConsults) else this)
      .copy(replyPending = false, questionPending = false, consultsAwaitingQuestion = 0)

  private fun withoutConsults(consults: Set<RealtimeAgentConsult>): WearRealtimeTalkProgress = copy(openConsults = openConsults - consults, answeringConsults = answeringConsults - consults)
}

internal fun deriveWatchStatus(progress: WearRealtimeTalkProgress): ActiveTalkState =
  when {
    progress.connecting -> ActiveTalkState.Connecting
    progress.outputActive -> ActiveTalkState.Speaking
    progress.openConsults.isNotEmpty() || progress.replyPending || progress.questionPending -> ActiveTalkState.Thinking
    else -> ActiveTalkState.Listening
  }
