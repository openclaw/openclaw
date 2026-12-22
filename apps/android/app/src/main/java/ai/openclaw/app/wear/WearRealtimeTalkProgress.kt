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
  val turnId: String?

  data class Transcript(
    override val turnId: String?,
  ) : WearRealtimeReply

  data class Admitted(
    override val turnId: String?,
  ) : WearRealtimeReply
}

internal enum class WearRealtimeOutputState {
  Idle,
  Playing,
  Clearing,
}

internal data class WearRealtimeTalkProgress(
  val connecting: Boolean = false,
  val outputState: WearRealtimeOutputState = WearRealtimeOutputState.Idle,
  val outputTurnId: String? = null,
  val openConsults: Set<RealtimeAgentConsult> = emptySet(),
  val answeringConsults: Set<RealtimeAgentConsult> = emptySet(),
  val pendingReply: WearRealtimeReply? = null,
) {
  fun userTranscriptFinalized(turnId: String? = null): WearRealtimeTalkProgress =
    when {
      outputState == WearRealtimeOutputState.Playing && (turnId == null || outputTurnId == null || turnId == outputTurnId) -> this
      turnId != null && pendingReply is WearRealtimeReply.Admitted && pendingReply.turnId == turnId -> this
      else -> copy(pendingReply = WearRealtimeReply.Transcript(turnId))
    }

  fun consultOpened(consult: RealtimeAgentConsult): WearRealtimeTalkProgress =
    copy(
      openConsults = openConsults + consult,
      pendingReply = if (pendingReply is WearRealtimeReply.Transcript) null else pendingReply,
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

  fun outputQueued(turnId: String? = null): WearRealtimeTalkProgress =
    copy(
      outputState = WearRealtimeOutputState.Playing,
      outputTurnId = turnId,
      pendingReply = pendingReply?.takeIf { it is WearRealtimeReply.Transcript && it.turnId != null && turnId != null && it.turnId != turnId },
    )

  fun outputDrained(): WearRealtimeTalkProgress = copy(outputState = WearRealtimeOutputState.Idle, outputTurnId = null)

  fun responseStarted(turnId: String): WearRealtimeTalkProgress = copy(pendingReply = WearRealtimeReply.Admitted(turnId))

  fun replyEnded(
    turnId: String? = null,
    completed: Boolean = false,
  ): WearRealtimeTalkProgress =
    when {
      pendingReply is WearRealtimeReply.Transcript && !(completed && turnId != null && pendingReply.turnId == turnId) -> this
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
        pendingReply = pendingReply?.takeIf { it.turnId != null && turnId != null && it.turnId != turnId },
      )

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
