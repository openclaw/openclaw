package ai.openclaw.app.wear

import ai.openclaw.app.asStringOrNull
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.TalkSessionCloseDisposition
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.parseJsonParamsObject
import ai.openclaw.app.voice.RealtimeAgentConsult
import ai.openclaw.app.voice.RealtimeAgentConsultPhase
import ai.openclaw.app.voice.RealtimeAgentCoordinator
import ai.openclaw.app.voice.RealtimeAgentSession
import ai.openclaw.app.voice.requestPhoneRealtimeSessionWithLanguageFallback
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearRealtimeAudioFrameType
import ai.openclaw.wear.shared.WearRealtimeTalkEntry
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

private class WearRealtimeOutputQueue(
  // A null entry clears output; every other entry is PCM owned by this queue.
  val messages: Channel<ByteArray?>,
  var retainedAudioBytes: Int = 0,
)

private data class WearRealtimeAttemptKey(
  val nodeId: String,
  val attemptId: String,
)

private class StreamingTranscript(
  val entryId: String,
  val turnId: String?,
)

internal fun advanceWearRealtimePlaybackDeadline(
  currentEndsAtMillis: Long,
  deliveredAtMillis: Long,
  audioByteCount: Int,
): Long {
  val sampleCount = audioByteCount / PCM_16_BYTES
  val durationMillis =
    (
      sampleCount *
        1_000L /
        WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ
    ).coerceAtLeast(1L)
  return maxOf(deliveredAtMillis, currentEndsAtMillis) + durationMillis
}

internal class WearRealtimeTalkController(
  private val scope: CoroutineScope,
  private val isConnected: () -> Boolean,
  private val requestGateway: suspend (method: String, paramsJson: String?, timeoutMs: Long) -> String,
  private val sendGatewayFrame:
    suspend (
      method: String,
      paramsJson: String?,
      timeoutMs: Long,
      onError: (String) -> Unit,
    ) -> Unit,
  private val sendWatchFrame:
    suspend (
      owner: WearRealtimeAttemptOwner,
      type: WearRealtimeAudioFrameType,
      payload: ByteArray,
    ) -> Unit,
  private val onSnapshot: (WearRealtimeTalkSnapshot) -> Unit = {},
  private val onForceCloseWatchChannel: (WearRealtimeAttemptOwner) -> Unit = {},
) {
  private val lifecycleMutex = Mutex()
  private val lifecycleStateLock = Any()
  private val lifecycleGeneration = AtomicLong()
  private val canceledAttempts = LinkedHashSet<WearRealtimeAttemptKey>()
  private val _snapshot = MutableStateFlow(WearRealtimeTalkSnapshot())
  val snapshot: StateFlow<WearRealtimeTalkSnapshot> = _snapshot

  @Volatile private var sessionId: String? = null

  @Volatile private var activeOwner: WearRealtimeAttemptOwner? = null

  @Volatile private var ownerSessionKey: String? = null

  private var audioFrames: Channel<ByteArray>? = null
  private var appendJob: Job? = null
  private val outputQueueLock = Any()
  private var outputQueue: WearRealtimeOutputQueue? = null
  private var outputJob: Job? = null
  private var playbackIdleJob: Job? = null
  private var eventDispatchScope: CoroutineScope? = null

  private var playbackEndsAtMillis = 0L
  private var progress = WearRealtimeTalkProgress()

  // The relay owns full text; the public snapshot is only its bounded wire projection.
  private var conversation = emptyList<WearRealtimeTalkEntry>()
  private val transcripts = mutableMapOf<WearRealtimeTalkRole, StreamingTranscript>()
  private val realtimeAgentCoordinator =
    RealtimeAgentCoordinator(
      parentScope = scope,
      requestGateway = requestGateway,
      onError = { _, message -> Log.w(TAG, message) },
      onConsult = ::handleConsultPhase,
    )

  suspend fun start(
    owner: WearRealtimeAttemptOwner,
    sessionKey: String,
    language: String?,
    lease: GatewaySession.RequestLease? = null,
    onSessionActivated: () -> Unit = {},
  ): Boolean =
    lifecycleMutex.withLock {
      val startGeneration =
        synchronized(lifecycleStateLock) {
          if (!isConnected()) return@withLock false
          if (WearRealtimeAttemptKey(owner.nodeId, owner.attemptId) in canceledAttempts) {
            return@withLock false
          }
          if (sessionId != null) {
            if (activeOwner != owner || ownerSessionKey != sessionKey) {
              return@withLock false
            }
            return@synchronized null
          }

          conversation = emptyList()
          transcripts.clear()
          _snapshot.value = WearRealtimeTalkSnapshot()
          activeOwner = owner
          ownerSessionKey = sessionKey
          val generation = lifecycleGeneration.get()
          updateProgress { WearRealtimeTalkProgress(connecting = true) }
          generation
        }
      if (startGeneration == null) {
        onSessionActivated()
        return@withLock true
      }

      fun startIsStale(): Boolean =
        startGeneration != lifecycleGeneration.get() ||
          !isConnected() ||
          activeOwner != owner ||
          ownerSessionKey != sessionKey

      val caller = currentCoroutineContext().job
      val payload =
        try {
          requestPhoneRealtimeSessionWithLanguageFallback(language) { requestedLanguage ->
            caller.ensureActive()
            createRelay(
              lease,
              caller,
              buildJsonObject {
                put("sessionKey", JsonPrimitive(sessionKey))
                put("mode", JsonPrimitive("realtime"))
                put("transport", JsonPrimitive("gateway-relay"))
                put("brain", JsonPrimitive("agent-consult"))
                if (requestedLanguage != null) put("language", JsonPrimitive(requestedLanguage))
              }.toString(),
            )
          }
        } catch (err: Throwable) {
          synchronized(lifecycleStateLock) {
            if (!caller.isActive) {
              if (activeOwner == owner) resetLocked()
              caller.ensureActive()
            }
            if (!startIsStale()) {
              val rejection = (err as? GatewayRequestRejected)?.gatewayError
              val reason = rejection?.message?.removePrefix("Error: ").orEmpty()
              val requiresProvider =
                rejection?.code == "UNAVAILABLE" &&
                  (reason == "No realtime voice provider registered" || MISSING_PROVIDER.matches(reason))
              val recovery = if (requiresProvider) nativeString("Set up a Talk provider on the Gateway.") else null
              fail(
                err.message ?: "Unable to start Real-Time Talk",
                expectedOwner = owner,
                statusText = recovery.orEmpty(),
              )
              if (recovery != null) throw WearProxyGatewayException("talk_provider_missing", recovery)
            }
          }
          return@withLock false
        }
      val createdSessionId = relayId(payload)
      // The state lock makes activation linearizable with abort(): either Talk commits first and
      // abort tears it down, or abort wins and the late relay is closed without resurrection.
      val activated =
        synchronized(lifecycleStateLock) {
          if (!caller.isActive || lease?.isCurrent() == false || startIsStale()) {
            if (activeOwner == owner) resetLocked()
            false
          } else if (createdSessionId.isNullOrBlank()) {
            fail("Real-Time Talk returned no session", expectedOwner = owner, statusText = "")
            false
          } else {
            realtimeAgentCoordinator.beginSession(
              RealtimeAgentSession(
                relaySessionId = createdSessionId,
                sessionKey = sessionKey,
              ),
            )
            sessionId = createdSessionId
            eventDispatchScope?.cancel()
            eventDispatchScope = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
            startOutputLoop(owner, createdSessionId)
            startAppendLoop(owner, createdSessionId)
            updateProgress { WearRealtimeTalkProgress() }
            true
          }
        }
      if (!activated) {
        if (!createdSessionId.isNullOrBlank()) {
          if (lease == null) {
            runCatching { closeGatewaySession(createdSessionId) }
          } else {
            scope.launch { runCatching { lease.closeTalkSession(createdSessionId, TalkSessionCloseDisposition.Abort) } }
          }
        }
        caller.ensureActive()
        return@withLock false
      }
      onSessionActivated()
      true
    }

  private fun relayId(payload: String): String? {
    val root = parseJsonParamsObject(payload)
    return root?.get("relaySessionId").asStringOrNull() ?: root?.get("sessionId").asStringOrNull()
  }

  private suspend fun createRelay(
    lease: GatewaySession.RequestLease?,
    caller: Job,
    params: String,
  ): String {
    if (lease == null) return requestGateway("talk.session.create", params, SESSION_CREATE_TIMEOUT_MILLIS)
    val reply =
      scope.async(start = CoroutineStart.UNDISPATCHED) {
        val transport = coroutineContext.job
        val cancelUnsent = caller.invokeOnCompletion { transport.cancel() }
        runCatching {
          lease.request("talk.session.create", params, SESSION_CREATE_TIMEOUT_MILLIS) { enqueue ->
            cancelUnsent.dispose()
            caller.ensureActive()
            enqueue()
          }
        }.also { cancelUnsent.dispose() }
      }
    return try {
      reply.await().getOrThrow()
    } catch (err: CancellationException) {
      scope.launch {
        runCatching {
          val id = relayId(reply.await().getOrThrow())
          if (!id.isNullOrBlank()) lease.closeTalkSession(id, TalkSessionCloseDisposition.Abort)
        }
      }
      throw err
    }
  }

  suspend fun stop(
    nodeId: String? = null,
    attemptId: String? = null,
  ): Boolean =
    lifecycleMutex.withLock {
      val closingSession =
        synchronized(lifecycleStateLock) {
          if (nodeId != null && attemptId != null) rememberCanceledAttemptLocked(nodeId, attemptId)
          val owner = activeOwner
          val identityMatches =
            if (owner != null) {
              (nodeId == null || owner.nodeId == nodeId) &&
                (attemptId == null || owner.attemptId == attemptId)
            } else {
              (nodeId == null) == (attemptId == null)
            }
          if (!identityMatches) return@withLock false
          sessionId.also { resetLocked() }
        }
      if (closingSession != null) {
        runCatching { closeGatewaySession(closingSession) }
      }
      true
    }

  suspend fun stop(owner: WearRealtimeAttemptOwner): Boolean =
    lifecycleMutex.withLock {
      val closingSession =
        synchronized(lifecycleStateLock) {
          if (activeOwner != owner) return@withLock false
          sessionId.also { resetLocked() }
        }
      if (closingSession != null) {
        scope.launch { runCatching { closeGatewaySession(closingSession) } }
      }
      true
    }

  private fun rememberCanceledAttemptLocked(
    nodeId: String,
    attemptId: String,
  ) {
    // A canceled request may overtake its in-flight start on Data Layer.
    // Keep a bounded tombstone so a late start cannot resurrect the relay.
    canceledAttempts += WearRealtimeAttemptKey(nodeId, attemptId)
    while (canceledAttempts.size > MAX_CANCELED_ATTEMPTS) {
      canceledAttempts.remove(canceledAttempts.iterator().next())
    }
  }

  fun abort() = abort(expectedOwner = null, expectedSessionId = null)

  private fun abort(
    expectedOwner: WearRealtimeAttemptOwner?,
    expectedSessionId: String?,
  ) {
    val closingOwner =
      synchronized(lifecycleStateLock) {
        if (expectedOwner != null && activeOwner != expectedOwner) return
        if (expectedSessionId != null && sessionId != expectedSessionId) return
        lifecycleGeneration.incrementAndGet()
        val owner = activeOwner
        resetLocked()
        owner
      }
    closingOwner?.let(onForceCloseWatchChannel)
  }

  fun appendAudio(
    owner: WearRealtimeAttemptOwner,
    payload: ByteArray,
  ) {
    val activeSessionId = sessionId ?: return
    if (activeOwner != owner || _snapshot.value.speaking) return
    // The channel reader transfers a freshly allocated, validated PCM frame.
    if (audioFrames?.trySend(payload)?.isSuccess != true) {
      fail(
        "Watch audio input is unavailable",
        expectedOwner = owner,
        expectedSessionId = activeSessionId,
      )
    }
  }

  fun handleGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    val obj = parseJsonParamsObject(payloadJson) ?: return
    if (event == "chat") {
      val runId = obj["runId"].asStringOrNull() ?: return
      val state = obj["state"].asStringOrNull() ?: return
      realtimeAgentCoordinator.handleChatEvent(
        sessionKey = obj["sessionKey"].asStringOrNull(),
        runId = runId,
        state = state,
        message = obj["message"],
      )
      return
    }
    if (event != "talk.event") return
    val eventSessionId =
      obj["relaySessionId"].asStringOrNull()
        ?: obj["sessionId"].asStringOrNull()
    // The gateway creates every relaySessionId with randomUUID(); it is the canonical
    // correlation token for rejecting events from a retired session.
    val (owner, currentSessionId) =
      synchronized(lifecycleStateLock) {
        val currentSessionId = sessionId
        if (currentSessionId == null || eventSessionId != currentSessionId) return
        val owner = activeOwner ?: return
        owner to currentSessionId
      }

    val talkEvent = obj["talkEvent"] as? JsonObject
    val turnId = talkEvent?.get("turnId").asStringOrNull()
    when (obj["type"].asStringOrNull()) {
      "ready" -> {
        updateProgressIfCurrent(owner, currentSessionId, WearRealtimeTalkProgress::providerReady)
      }

      "responseStarted" -> {
        val responseTurnId = obj["turnId"].asStringOrNull() ?: return
        updateProgressIfCurrent(owner, currentSessionId) { it.responseStarted(responseTurnId) }
      }

      "audio" -> {
        val encoded = obj["audioBase64"].asStringOrNull() ?: return
        if (encoded.length > OUTPUT_AUDIO_BASE64_CHAR_CAPACITY) {
          fail(
            "Watch audio output exceeds the relay buffer",
            expectedOwner = owner,
            expectedSessionId = currentSessionId,
          )
          return
        }
        val bytes =
          runCatching { Base64.decode(encoded, Base64.DEFAULT) }
            .getOrNull()
            ?.takeIf(ByteArray::isNotEmpty)
            ?: return
        if (bytes.size % PCM_16_BYTES != 0) {
          fail("Invalid Watch audio frame", expectedOwner = owner, expectedSessionId = currentSessionId)
          return
        }
        if (bytes.size > OUTPUT_AUDIO_BYTE_CAPACITY) {
          failOutputLink(owner, currentSessionId)
          return
        }
        val queued =
          synchronized(lifecycleStateLock) {
            if (!isCurrent(owner, currentSessionId)) return
            offerOutput(bytes).also { accepted ->
              if (accepted) updateProgress { it.outputQueued(turnId) }
            }
          }
        if (!queued) failOutputLink(owner, currentSessionId)
      }

      "audioDone" -> {
        val outcome = talkEvent?.get("type").asStringOrNull()
        synchronized(lifecycleStateLock) {
          if (!isCurrent(owner, currentSessionId)) return
          val terminalTurn = turnId.takeIf { outcome == "turn.ended" || outcome == "turn.cancelled" }
          updateProgress(finishTurn(terminalTurn)) { it.replyEnded(turnId, completed = outcome == "turn.ended") }
        }
      }

      "clear" -> {
        val turnCancelled = talkEvent?.get("type").asStringOrNull() == "turn.cancelled"
        val reason = if (turnCancelled) (talkEvent?.get("payload") as? JsonObject)?.get("reason") else obj["reason"]
        val continuityReset = reason.asStringOrNull() == "session.continuity.reset"
        val queued =
          synchronized(lifecycleStateLock) {
            if (!isCurrent(owner, currentSessionId)) return
            val preview = finishTurn(turnId.takeIf { turnCancelled }, continuityReset)
            updateProgress(preview) { it.outputCleared(turnCancelled, turnId) }
            offerOutput(null)
          }
        if (!queued) failOutputLink(owner, currentSessionId)
      }

      "mark" -> {
        val markName = obj["markName"].asStringOrNull()?.trim()?.takeIf(String::isNotEmpty) ?: return
        acknowledgeMark(owner, currentSessionId, markName)
      }

      "transcript" -> {
        handleTranscriptEvent(owner, currentSessionId, obj)
      }

      "toolCall" -> {
        handleToolCallEvent(owner, currentSessionId, obj)
      }

      "toolCallCancelled" -> {
        val callId = obj["callId"].asStringOrNull() ?: return
        updateProgressIfCurrent(owner, currentSessionId) { it.consultCancelled(callId) }
      }

      "toolResult" -> {
        val callId = obj["callId"].asStringOrNull() ?: return
        if (talkEvent?.get("final").asBooleanOrNull() != true) return
        updateProgressIfCurrent(owner, currentSessionId) { it.consultResultDelivered(callId, turnId) }
      }

      "error" -> {
        fail(
          obj["message"].asStringOrNull() ?: "Real-Time Talk failed",
          expectedOwner = owner,
          expectedSessionId = currentSessionId,
        )
      }

      "close" -> {
        abort(owner, currentSessionId)
      }
    }
  }

  private fun acknowledgeMark(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
    markName: String,
  ) {
    val ownerScope =
      synchronized(lifecycleStateLock) {
        eventDispatchScope.takeIf { isCurrent(owner, activeSessionId) }
      } ?: return
    ownerScope.launch {
      synchronized(lifecycleStateLock) {
        if (!isCurrent(owner, activeSessionId)) return@launch
      }
      runCatching {
        val params =
          buildJsonObject {
            put("sessionId", JsonPrimitive(activeSessionId))
            put("markName", JsonPrimitive(markName))
          }
        requestGateway("talk.session.acknowledgeMark", params.toString(), 8_000L)
      }
    }
  }

  private fun handleTranscriptEvent(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
    obj: JsonObject,
  ) {
    synchronized(lifecycleStateLock) {
      if (!isCurrent(owner, activeSessionId)) return
      val text = obj["text"].asStringOrNull() ?: return
      val final = obj["final"].asBooleanOrNull() == true
      val delta = !final && obj["textMode"].asStringOrNull() != "snapshot"
      val role =
        when (obj["role"].asStringOrNull()) {
          "user" -> WearRealtimeTalkRole.USER
          "assistant" -> WearRealtimeTalkRole.ASSISTANT
          else -> return
        }
      val transcriptTurnId = (obj["talkEvent"] as? JsonObject)?.get("turnId").asStringOrNull()
      val current = transcripts[role]
      val differentReply =
        role == WearRealtimeTalkRole.ASSISTANT && current?.turnId != null && transcriptTurnId != null && current.turnId != transcriptTurnId
      if (text.isBlank()) {
        if (current == null || differentReply) return
        if (final) {
          finishTranscript(role)
          updateProgress(conversationPreview()) { it }
          return
        }
        if (!delta || text.isEmpty()) return
      }
      if (differentReply) finishTranscript(role)
      val preview = upsertConversation(role, text, final, delta, transcriptTurnId)
      updateProgress(preview) {
        if (role == WearRealtimeTalkRole.USER && final) it.userTranscriptFinalized(transcriptTurnId) else it
      }
    }
  }

  private fun handleToolCallEvent(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
    obj: JsonObject,
  ) {
    synchronized(lifecycleStateLock) {
      if (!isCurrent(owner, activeSessionId)) return
      val callId = obj["callId"].asStringOrNull() ?: return
      val name = obj["name"].asStringOrNull() ?: return
      realtimeAgentCoordinator.handleToolCall(
        callId = callId,
        name = name,
        args = obj["args"],
        forced = obj["forced"].asBooleanOrNull() == true,
      )
    }
  }

  private fun handleConsultPhase(
    consult: RealtimeAgentConsult,
    phase: RealtimeAgentConsultPhase,
  ) {
    synchronized(lifecycleStateLock) {
      if (sessionId != consult.session.relaySessionId) return
      updateProgress {
        when (phase) {
          RealtimeAgentConsultPhase.Opened -> it.consultOpened(consult)
          RealtimeAgentConsultPhase.AnswerSubmitting -> it.consultAnswerSubmitting(consult)
          RealtimeAgentConsultPhase.Closed -> it.consultClosed(consult)
        }
      }
    }
  }

  private fun startOutputLoop(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ) {
    val messages = Channel<ByteArray?>(capacity = OUTPUT_QUEUE_CAPACITY)
    val queue = WearRealtimeOutputQueue(messages)
    synchronized(outputQueueLock) { outputQueue.also { outputQueue = queue } }
      ?.messages
      ?.close()
    outputJob?.cancel()
    outputJob =
      scope.launch {
        for (audio in messages) {
          var delivered = false
          try {
            if (!isCurrent(owner, activeSessionId)) continue
            if (audio == null) {
              sendWatchFrame(owner, WearRealtimeAudioFrameType.CLEAR_OUTPUT, byteArrayOf())
              delivered = isCurrentOutput(owner, activeSessionId)
            } else {
              delivered =
                (audio.indices step WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES).all { offset ->
                  if (!isCurrentOutput(owner, activeSessionId)) return@all false
                  val chunk = audio.copyOfRange(offset, minOf(offset + WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES, audio.size))
                  sendWatchFrame(owner, WearRealtimeAudioFrameType.OUTPUT_PCM, chunk)
                  if (!isCurrentOutput(owner, activeSessionId)) return@all false
                  playbackEndsAtMillis =
                    advanceWearRealtimePlaybackDeadline(
                      currentEndsAtMillis = playbackEndsAtMillis,
                      deliveredAtMillis = SystemClock.elapsedRealtime(),
                      audioByteCount = chunk.size,
                    )
                  true
                }
              if (!isCurrentOutput(owner, activeSessionId)) {
                delivered = false
              }
            }
          } catch (err: Throwable) {
            if (err is CancellationException) throw err
            fail(
              "Unable to send audio to Watch",
              expectedOwner = owner,
              expectedSessionId = activeSessionId,
            )
            break
          } finally {
            if (audio != null) {
              synchronized(outputQueueLock) {
                queue.retainedAudioBytes =
                  (queue.retainedAudioBytes - audio.size).coerceAtLeast(0)
              }
            }
          }
          if (!delivered) continue
          if (audio != null) {
            schedulePlaybackIdle(owner, activeSessionId)
          } else {
            playbackEndsAtMillis = 0L
            playbackIdleJob?.cancel()
            settleOutputIfDrained(owner, activeSessionId)
          }
        }
      }
  }

  private suspend fun isCurrentOutput(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ): Boolean =
    currentCoroutineContext().isActive &&
      sessionId == activeSessionId &&
      activeOwner == owner

  private fun offerOutput(audio: ByteArray?): Boolean =
    synchronized(outputQueueLock) {
      val queue = outputQueue ?: return@synchronized false
      val audioBytes = audio?.size ?: 0
      if (audio == null) {
        while (true) {
          val dropped = queue.messages.tryReceive()
          if (!dropped.isSuccess) break
          val droppedBytes = dropped.getOrNull()?.size ?: 0
          queue.retainedAudioBytes = (queue.retainedAudioBytes - droppedBytes).coerceAtLeast(0)
        }
      }
      if (audioBytes > OUTPUT_QUEUE_BYTE_CAPACITY - queue.retainedAudioBytes) {
        return@synchronized false
      }
      queue.retainedAudioBytes += audioBytes
      queue.messages.trySend(audio).isSuccess.also { sent ->
        if (!sent) queue.retainedAudioBytes -= audioBytes
      }
    }

  private fun failOutputLink(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ) {
    fail(
      "Watch audio link is unavailable",
      expectedOwner = owner,
      expectedSessionId = activeSessionId,
    )
  }

  private fun startAppendLoop(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ) {
    audioFrames?.close()
    appendJob?.cancel()
    val frames = Channel<ByteArray>(capacity = INPUT_QUEUE_CAPACITY)
    audioFrames = frames
    appendJob =
      scope.launch {
        for (frame in frames) {
          if (!isCurrent(owner, activeSessionId)) continue
          val params =
            buildJsonObject {
              put("sessionId", JsonPrimitive(activeSessionId))
              put(
                "audioBase64",
                JsonPrimitive(Base64.encodeToString(frame, Base64.NO_WRAP)),
              )
              put("timestamp", JsonPrimitive(SystemClock.elapsedRealtime()))
            }
          try {
            sendGatewayFrame(
              "talk.session.appendAudio",
              params.toString(),
              8_000L,
            ) { message ->
              fail(
                message,
                expectedOwner = owner,
                expectedSessionId = activeSessionId,
              )
            }
          } catch (err: Throwable) {
            if (err is CancellationException) throw err
            fail(
              err.message ?: "Unable to send Watch audio",
              expectedOwner = owner,
              expectedSessionId = activeSessionId,
            )
          }
        }
      }
  }

  private fun schedulePlaybackIdle(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ) {
    playbackIdleJob?.cancel()
    playbackIdleJob =
      scope.launch {
        while (!settleOutputIfDrained(owner, activeSessionId)) {
          delay(20L)
        }
      }
  }

  private fun settleOutputIfDrained(
    owner: WearRealtimeAttemptOwner,
    activeSessionId: String,
  ): Boolean =
    synchronized(lifecycleStateLock) {
      if (!isCurrent(owner, activeSessionId)) return true
      val drained = SystemClock.elapsedRealtime() >= playbackEndsAtMillis
      if (drained) updateProgress { it.outputDrained() }
      drained
    }

  fun readReply(
    nodeId: String,
    sessionKey: String,
    attemptId: String,
    entryId: String,
    offset: Int,
    revision: String?,
  ): WearReplyTextPage =
    synchronized(lifecycleStateLock) {
      val owner = activeOwner
      if (owner?.nodeId != nodeId || owner.attemptId != attemptId || ownerSessionKey != sessionKey) {
        return@synchronized WearReplyTextPage(WearReplyTextStatus.Unavailable)
      }
      val entry = conversation.firstOrNull { it.id == entryId } ?: return@synchronized WearReplyTextPage(WearReplyTextStatus.Unavailable)
      if (!entry.fullTextAvailable) return@synchronized WearReplyTextPage(WearReplyTextStatus.TooLarge)
      WearReplyText.page(entry.text, "$nodeId:$sessionKey:$attemptId:$entryId", offset, revision)
    }

  private fun finishTurn(
    turnId: String?,
    continuityReset: Boolean = false,
  ): List<WearRealtimeTalkEntry> {
    val roles =
      transcripts
        .filter { (role, stream) ->
          continuityReset || (role == WearRealtimeTalkRole.ASSISTANT && turnId != null && stream.turnId == turnId)
        }.keys
    if (roles.isEmpty()) return _snapshot.value.conversation
    roles.forEach(::finishTranscript)
    return conversationPreview()
  }

  private fun finishTranscript(role: WearRealtimeTalkRole) {
    val current = transcripts.remove(role) ?: return
    conversation = conversation.map { if (it.id == current.entryId) it.copy(streaming = false, finalized = false) else it }
  }

  private fun upsertConversation(
    role: WearRealtimeTalkRole,
    text: String,
    final: Boolean,
    delta: Boolean,
    turnId: String?,
  ): List<WearRealtimeTalkEntry> {
    val entries = conversation.toMutableList()
    val current = transcripts[role]
    val entryId = current?.entryId ?: UUID.randomUUID().toString()
    val index = entries.indexOfFirst { entry -> entry.id == entryId }
    val previous = entries.getOrNull(index)
    val extending = delta && current != null
    val updated = if (extending) previous?.text.orEmpty() + text else text
    val complete = updated.length <= WearReplyText.MAX_TEXT_LENGTH && (!extending || previous?.fullTextAvailable == true)
    val entry =
      WearRealtimeTalkEntry(
        id = entryId,
        role = role,
        text = if (complete) updated else WearReplyText.preview(updated),
        streaming = !final,
        textTruncated = !complete,
        fullTextAvailable = complete,
        textRevision = (previous?.textRevision ?: 0L) + 1L,
      )
    if (index >= 0) {
      entries[index] = entry
    } else {
      entries += entry
    }
    if (final) transcripts.remove(role) else transcripts[role] = StreamingTranscript(entryId, turnId ?: current?.turnId)
    conversation = entries.takeLast(MAX_CONVERSATION_ENTRIES)
    // Keep the existing count bound and at most two full maximum-sized replies in RAM.
    var remaining = WearReplyText.MAX_TEXT_LENGTH * 2
    conversation =
      conversation
        .asReversed()
        .map { item ->
          if (item.text.length <= remaining) {
            remaining -= item.text.length
            item
          } else {
            item.copy(text = WearReplyText.preview(item.text), textTruncated = true, fullTextAvailable = false)
          }
        }.asReversed()
    return conversationPreview()
  }

  private fun conversationPreview(): List<WearRealtimeTalkEntry> =
    conversation.map { item ->
      val preview = WearReplyText.preview(item.text)
      item.copy(text = preview, textTruncated = item.textTruncated || preview != item.text)
    }

  private fun updateProgress(
    entries: List<WearRealtimeTalkEntry> = _snapshot.value.conversation,
    transform: (WearRealtimeTalkProgress) -> WearRealtimeTalkProgress,
  ) {
    progress = transform(progress)
    val state = deriveWatchStatus(progress)
    setSnapshot(
      _snapshot.value.copy(
        active = true,
        conversation = entries,
        listening = state == ActiveTalkState.Listening,
        speaking = state == ActiveTalkState.Speaking,
        status = state.status,
        statusText = state.text,
        attemptId = activeOwner?.attemptId,
      ),
    )
  }

  private fun updateProgressIfCurrent(
    owner: WearRealtimeAttemptOwner,
    sessionId: String,
    transform: (WearRealtimeTalkProgress) -> WearRealtimeTalkProgress,
  ) {
    synchronized(lifecycleStateLock) {
      if (!isCurrent(owner, sessionId)) return
      updateProgress(transform = transform)
    }
  }

  private fun isCurrent(
    owner: WearRealtimeAttemptOwner,
    expectedSessionId: String,
  ): Boolean = activeOwner == owner && sessionId == expectedSessionId

  private fun fail(
    message: String,
    expectedOwner: WearRealtimeAttemptOwner,
    expectedSessionId: String? = null,
    statusText: String = message,
  ) {
    val (closingOwner, closingSession) =
      synchronized(lifecycleStateLock) {
        // Transport callbacks and non-cancellable I/O can outlive their relay.
        // Only that relay may own teardown, or a late error can stop its replacement.
        if (activeOwner != expectedOwner) return
        if (expectedSessionId != null && sessionId != expectedSessionId) return
        Log.w(TAG, message)
        val currentOwner = activeOwner
        val closingSession = sessionId
        realtimeAgentCoordinator.resetTransport()
        setSnapshot(
          _snapshot.value.copy(
            active = false,
            listening = false,
            speaking = false,
            status = WearRealtimeTalkStatus.ERROR,
            statusText = statusText.take(MAX_STATUS_LENGTH),
            conversation = _snapshot.value.conversation.map { it.copy(fullTextAvailable = false) },
          ),
        )
        closeTransportLocked()
        conversation = emptyList()
        currentOwner to closingSession
      }
    closingSession?.let { session ->
      scope.launch { runCatching { closeGatewaySession(session) } }
    }
    closingOwner?.let(onForceCloseWatchChannel)
  }

  private suspend fun closeGatewaySession(closingSession: String) {
    val params = buildJsonObject { put("sessionId", JsonPrimitive(closingSession)) }
    requestGateway("talk.session.close", params.toString(), 5_000L)
  }

  private fun closeTransportLocked() {
    sessionId = null
    activeOwner = null
    ownerSessionKey = null
    audioFrames?.close()
    audioFrames = null
    appendJob?.cancel()
    appendJob = null
    synchronized(outputQueueLock) { outputQueue.also { outputQueue = null } }
      ?.messages
      ?.close()
    outputJob?.cancel()
    outputJob = null
    eventDispatchScope?.cancel()
    eventDispatchScope = null
    playbackIdleJob?.cancel()
    playbackIdleJob = null
    playbackEndsAtMillis = 0L
    progress = WearRealtimeTalkProgress()
  }

  private fun resetLocked() {
    val closingAttemptId = activeOwner?.attemptId
    realtimeAgentCoordinator.resetTransport()
    closeTransportLocked()
    transcripts.clear()
    conversation = emptyList()
    setSnapshot(WearRealtimeTalkSnapshot(attemptId = closingAttemptId))
  }

  private fun setSnapshot(snapshot: WearRealtimeTalkSnapshot) {
    if (_snapshot.value == snapshot) return
    _snapshot.value = snapshot
    val relayError = snapshot.status == WearRealtimeTalkStatus.ERROR && sessionId != null
    onSnapshot(if (relayError) snapshot.copy(statusText = "") else snapshot)
  }

  private companion object {
    val MISSING_PROVIDER = Regex("""Realtime voice provider "[^"]+" is not (configured|registered)""")
    const val TAG = "WearRealtimeTalk"
    const val MAX_CONVERSATION_ENTRIES = 20
    const val MAX_CANCELED_ATTEMPTS = 32
    const val MAX_STATUS_LENGTH = 160
    const val INPUT_QUEUE_CAPACITY = 64
    const val OUTPUT_QUEUE_BYTE_CAPACITY = 12 * 1024 * 1024
    const val RELAY_FRAME_BYTES = WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * PCM_16_BYTES * 20 / 1000
    const val OUTPUT_QUEUE_CAPACITY = OUTPUT_QUEUE_BYTE_CAPACITY / RELAY_FRAME_BYTES * 2
    const val OUTPUT_AUDIO_BYTE_CAPACITY = WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES * 128
    const val OUTPUT_AUDIO_BASE64_CHAR_CAPACITY = (OUTPUT_AUDIO_BYTE_CAPACITY + 2) / 3 * 4
    const val SESSION_CREATE_TIMEOUT_MILLIS = 15_000L
  }
}

private fun JsonElement?.asBooleanOrNull(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull

private const val PCM_16_BYTES = 2
