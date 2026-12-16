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

internal sealed interface WearRealtimeReply {
  data object Transcript : WearRealtimeReply

  data class Admitted(val turnId: String?) : WearRealtimeReply
}

internal enum class WearRealtimeOutputState {
  Idle,
  Playing,
  Clearing,
}

internal data class WearRealtimeTalkProgress(
  val connecting: Boolean = false,
  val outputState: WearRealtimeOutputState = WearRealtimeOutputState.Idle,
  val openConsults: Set<RealtimeAgentConsult> = emptySet(),
  val answeringConsults: Set<RealtimeAgentConsult> = emptySet(),
  val pendingReply: WearRealtimeReply? = null,
) {
  fun userTranscriptFinalized(turnId: String? = null): WearRealtimeTalkProgress =
    when {
      outputState == WearRealtimeOutputState.Playing -> this
      turnId != null && pendingReply is WearRealtimeReply.Admitted && pendingReply.turnId == turnId -> this
      else -> copy(pendingReply = WearRealtimeReply.Transcript)
    }

  fun consultOpened(consult: RealtimeAgentConsult): WearRealtimeTalkProgress =
    copy(
      openConsults = openConsults + consult,
      pendingReply = if (pendingReply == WearRealtimeReply.Transcript) null else pendingReply,
    )

  fun consultAnswerSubmitting(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = if (consult in openConsults) copy(answeringConsults = answeringConsults + consult) else this

  fun consultClosed(consult: RealtimeAgentConsult): WearRealtimeTalkProgress = withoutConsults(setOf(consult))

  fun consultCancelled(callId: String): WearRealtimeTalkProgress = withoutConsults(openConsults.filterTo(mutableSetOf()) { it.callId == callId })

  fun consultResultDelivered(
    callId: String,
    turnId: String? = null,
  ): WearRealtimeTalkProgress {
    val delivered = answeringConsults.filterTo(mutableSetOf()) { it.callId == callId }
    if (delivered.isEmpty()) return this
    return withoutConsults(delivered).copy(pendingReply = WearRealtimeReply.Admitted(turnId))
  }

  fun outputQueued(): WearRealtimeTalkProgress = copy(outputState = WearRealtimeOutputState.Playing, pendingReply = null)

  fun outputDrained(): WearRealtimeTalkProgress = copy(outputState = WearRealtimeOutputState.Idle)

  fun responseStarted(turnId: String): WearRealtimeTalkProgress = copy(pendingReply = WearRealtimeReply.Admitted(turnId))

  fun replyEnded(turnId: String? = null): WearRealtimeTalkProgress =
    when {
      pendingReply == WearRealtimeReply.Transcript -> this
      pendingReply is WearRealtimeReply.Admitted && turnId != null && pendingReply.turnId != null && pendingReply.turnId != turnId -> this
      else -> copy(pendingReply = null)
    }

  fun outputCleared(
    turnCancelled: Boolean,
    turnId: String? = null,
  ): WearRealtimeTalkProgress =
    (if (turnCancelled) withoutConsults(openConsults) else this)
      .copy(
        outputState = if (outputState == WearRealtimeOutputState.Playing) WearRealtimeOutputState.Clearing else outputState,
        pendingReply = if (pendingReply == WearRealtimeReply.Transcript) null else pendingReply,
      )
      .replyEnded(turnId)

  fun providerReady(): WearRealtimeTalkProgress = copy(openConsults = emptySet(), answeringConsults = emptySet(), pendingReply = null)

  private fun withoutConsults(consults: Set<RealtimeAgentConsult>): WearRealtimeTalkProgress = copy(openConsults = openConsults - consults, answeringConsults = answeringConsults - consults)
}

internal fun deriveWatchStatus(progress: WearRealtimeTalkProgress): ActiveTalkState =
  when {
    progress.connecting -> ActiveTalkState.Connecting
    progress.outputState != WearRealtimeOutputState.Idle -> ActiveTalkState.Speaking
    progress.openConsults.isNotEmpty() || progress.pendingReply != null -> ActiveTalkState.Thinking
    else -> ActiveTalkState.Listening
  }
