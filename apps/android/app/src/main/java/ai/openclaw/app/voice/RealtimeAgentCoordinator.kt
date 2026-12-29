package ai.openclaw.app.voice

import ai.openclaw.app.asJsonStringOrNull
import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.node.parseJsonParamsObject
import ai.openclaw.wear.shared.OperationTimeout
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

internal data class RealtimeAgentSession(
  val relaySessionId: String,
  val sessionKey: String,
)

internal interface RealtimeAgentConsult {
  val callId: String
  val session: RealtimeAgentSession
}

internal enum class RealtimeAgentConsultPhase {
  Opened,
  AnswerSubmitting,
  Closed,
}

private data class RealtimeAgentRun(
  val runId: String,
  val call: RealtimeAgentPendingCall,
  val agentSessionKey: String,
)

private data class RealtimeAgentCompletion(
  val sessionKey: String?,
  val state: String,
  val message: JsonElement?,
  val pendingCalls: Set<RealtimeAgentPendingCall> = emptySet(),
)

internal data class RealtimeAgentUnhandledCompletion(
  val sessionKey: String?,
  val runId: String,
  val state: String,
  val message: JsonElement?,
)

private class RealtimeAgentPendingCall(
  override val callId: String,
  override val session: RealtimeAgentSession,
) : RealtimeAgentConsult {
  var job: Job? = null
  var failed = false
  var resultPending = false
  var closed = false
}

private data class RealtimeAgentCacheOverflow(
  val unhandled: List<RealtimeAgentUnhandledCompletion>,
  val failedCalls: List<RealtimeAgentPendingCall>,
)

private data class RealtimeAgentPendingFinish(
  val canSubmitError: Boolean,
  val unhandled: List<RealtimeAgentUnhandledCompletion>,
)

private data class RealtimeAgentRunRegistration(
  val completion: RealtimeAgentCompletion?,
  val errorMessage: String?,
  val unhandled: List<RealtimeAgentUnhandledCompletion>,
)

/**
 * Owns Android's provider-tool-call lifecycle for every realtime Talk surface.
 * Replacing the session cancels session-owned work while retaining bounded
 * correlation for late Gateway responses; transport replacement cancels both.
 */
internal class RealtimeAgentCoordinator(
  parentScope: CoroutineScope,
  private val requestGateway: suspend (method: String, paramsJson: String?, timeoutMs: Long) -> String,
  private val onWorking: (RealtimeAgentSession) -> Unit = {},
  private val onError: (RealtimeAgentSession, String) -> Unit = { _, message ->
    Log.w(TAG, message)
  },
  private val onUnhandledCompletion: (RealtimeAgentUnhandledCompletion) -> Unit = {},
  private val onConsult: (RealtimeAgentConsult, RealtimeAgentConsultPhase) -> Unit = { _, _ -> },
  private val maxCachedCompletions: Int = MAX_CACHED_COMPLETIONS,
) {
  private val lock = Any()
  private val parentContext = parentScope.coroutineContext
  private val parentJob = parentContext[Job]
  private var activeSession: RealtimeAgentSession? = null
  private var sessionScope: CoroutineScope? = null
  private val correlationJobs = LinkedHashSet<Job>()
  private val runs = LinkedHashMap<String, RealtimeAgentRun>()
  private val pendingCalls = LinkedHashSet<RealtimeAgentPendingCall>()
  private val earlyCompletions = LinkedHashMap<Pair<String, String?>, RealtimeAgentCompletion>()

  // A replacement can reuse the same chat session key, so keep known old run IDs
  // long enough to consume delayed finals instead of leaking them into normal Talk TTS.
  private val retiredRunIds = LinkedHashSet<String>()

  init {
    require(maxCachedCompletions > 0)
  }

  fun beginSession(session: RealtimeAgentSession) {
    val unhandled =
      synchronized(lock) {
        if (activeSession == session) return
        clearSessionLocked().also {
          activeSession = session
          sessionScope = CoroutineScope(parentContext + SupervisorJob(parentJob))
        }
      }
    unhandled.forEach(onUnhandledCompletion)
  }

  fun endSession(expectedRelaySessionId: String? = null) {
    val unhandled =
      synchronized(lock) {
        if (expectedRelaySessionId != null && activeSession?.relaySessionId != expectedRelaySessionId) return
        clearSessionLocked()
      }
    unhandled.forEach(onUnhandledCompletion)
  }

  /** Cancels requests that must not survive a Gateway or account replacement. */
  fun resetTransport() {
    // Lazy correlation jobs can complete synchronously during cancellation. Drop
    // account-bound state first so their handlers cannot release stale output.
    val staleJobs =
      synchronized(lock) {
        clearSessionLocked()
        val jobs = correlationJobs.toList()
        correlationJobs.clear()
        pendingCalls.clear()
        earlyCompletions.clear()
        jobs
      }
    staleJobs.forEach(Job::cancel)
  }

  fun handleToolCall(
    callId: String,
    name: String,
    args: JsonElement?,
    forced: Boolean,
  ): Boolean {
    val sessionAndScopes =
      synchronized(lock) {
        val session = activeSession ?: return false
        val resultScope = sessionScope ?: return false
        session to resultScope
      }
    val (session, resultScope) = sessionAndScopes
    when (name) {
      AGENT_CONSULT_TOOL -> {
        val pendingCall = RealtimeAgentPendingCall(callId = callId, session = session)
        val accepted =
          synchronized(lock) {
            activeSession == session &&
              pendingCalls.size + runs.size < maxCachedCompletions &&
              pendingCalls.add(pendingCall)
          }
        if (accepted) {
          onConsult(pendingCall, RealtimeAgentConsultPhase.Opened)
          val supervisor = SupervisorJob(parentJob)
          val job =
            CoroutineScope(parentContext + supervisor).launch(start = CoroutineStart.LAZY) {
              runConsult(pendingCall, args, forced)
            }
          job.invokeOnCompletion {
            supervisor.cancel()
            synchronized(lock) { correlationJobs.remove(job) }
            finishPending(pendingCall)
            closeConsult(pendingCall, resultSubmitted = false)
          }
          val shouldStart =
            synchronized(lock) {
              if (activeSession == session && isPendingLocked(pendingCall)) {
                pendingCall.job = job
                correlationJobs += job
                true
              } else {
                false
              }
            }
          if (shouldStart) job.start() else job.cancel()
        } else {
          resultScope.launch { submitError(session, callId, "too many concurrent realtime Talk tool calls") }
        }
      }

      AGENT_CONTROL_TOOL -> {
        resultScope.launch { runControl(session, callId, args) }
      }

      else -> {
        resultScope.launch { submitError(session, callId, "unsupported realtime Talk tool: $name") }
      }
    }
    return true
  }

  fun handleChatEvent(
    sessionKey: String?,
    runId: String,
    state: String,
    message: JsonElement?,
  ): Boolean {
    if (state !in TERMINAL_STATES) return false
    val completion = RealtimeAgentCompletion(sessionKey = sessionKey, state = state, message = message)
    var dispatch: Pair<RealtimeAgentRun, RealtimeAgentCompletion>? = null
    var overflow: RealtimeAgentCacheOverflow? = null
    val handled =
      synchronized(lock) {
        if (runId in retiredRunIds) return@synchronized true
        val run = runs[runId]
        if (run != null && (sessionKey == null || sessionKey == run.agentSessionKey)) {
          runs.remove(runId)
          retireRunLocked(runId)
          if (run.call.session == activeSession) {
            dispatch = run to completion
          }
          true
        } else if (run != null) {
          false
        } else if (pendingCalls.any { !it.failed }) {
          overflow = cacheEarlyCompletionLocked(runId, completion)
          true
        } else {
          false
        }
      }
    dispatch?.let { dispatchCompletion(it.first, it.second) }
    overflow?.let { result ->
      result.unhandled.forEach(onUnhandledCompletion)
      failOverflowedCalls(result.failedCalls)
    }
    return handled
  }

  private suspend fun runConsult(
    pendingCall: RealtimeAgentPendingCall,
    args: JsonElement?,
    forced: Boolean,
  ) {
    val session = pendingCall.session
    val callId = pendingCall.callId
    try {
      if (forced) submitWorking(session, callId)
      if (!isActive(session)) return
      val params =
        buildJsonObject {
          put("sessionKey", JsonPrimitive(session.sessionKey))
          put("callId", JsonPrimitive(callId))
          put("name", JsonPrimitive(AGENT_CONSULT_TOOL))
          put("relaySessionId", JsonPrimitive(session.relaySessionId))
          if (args != null) put("args", args)
        }
      val response = requestGateway("talk.client.toolCall", params.toString(), TOOL_CALL_TIMEOUT_MILLIS)
      val ack = parseJsonParamsObject(response)
      val runId = ack?.get("runId").asJsonStringOrNull()
      if (runId.isNullOrBlank()) {
        if (finishPending(pendingCall)) submitError(session, callId, "tool call returned no run id")
        return
      }
      // Stable v2026.8.1 Gateways omit the target; newer ACKs own chat correlation
      // while the original session key continues to identify the voice relay.
      val run = RealtimeAgentRun(runId, pendingCall, ack?.get("agentSessionKey").asJsonStringOrNull() ?: session.sessionKey)
      if (!isPending(pendingCall)) {
        synchronized(lock) { retireRunLocked(runId) }
        return
      }
      // Surface callbacks may take their own lifecycle locks, so never invoke one
      // while holding the coordinator lock. A final racing this callback is cached
      // against the pending call and consumed immediately after registration.
      if (isActive(session)) onWorking(session)
      val registration =
        synchronized(lock) {
          if (!isPendingLocked(pendingCall)) {
            retireRunLocked(runId)
            return
          }
          val cached =
            (earlyCompletions[runId to run.agentSessionKey] ?: earlyCompletions[runId to null])
              ?.takeIf { pendingCall in it.pendingCalls }
          val duplicate =
            runId in retiredRunIds ||
              runId in runs ||
              earlyCompletions.any { (key, event) -> key.first == runId && pendingCall !in event.pendingCalls }
          if (cached != null && !duplicate) {
            earlyCompletions.remove(runId to cached.sessionKey)
            // A legacy keyless copy is the same run, never a separate local TTS reply.
            earlyCompletions.remove(runId to null)
          }
          pendingCalls.remove(pendingCall)
          val errorMessage =
            when {
              activeSession == session && duplicate -> {
                "tool call returned a duplicate run id"
              }

              activeSession != session || cached != null -> {
                retireRunLocked(runId)
                null
              }

              else -> {
                runs[runId] = run
                null
              }
            }
          pendingCall.resultPending = errorMessage == null
          RealtimeAgentRunRegistration(
            completion = cached.takeIf { activeSession == session && !duplicate },
            errorMessage = errorMessage,
            unhandled = drainUnclaimedCompletionsLocked(),
          )
        }
      registration.unhandled.forEach(onUnhandledCompletion)
      if (registration.errorMessage != null) {
        submitError(session, callId, registration.errorMessage)
      } else if (registration.completion != null) {
        dispatchCompletion(run, registration.completion)
      }
    } catch (err: TimeoutCancellationException) {
      if (finishPending(pendingCall)) submitError(session, callId, "tool call timed out")
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      val message = err.message ?: "tool call failed"
      if (finishPending(pendingCall)) {
        onError(session, "realtime toolCall failed: $message")
        submitError(session, callId, message)
      }
    }
  }

  private suspend fun runControl(
    session: RealtimeAgentSession,
    callId: String,
    args: JsonElement?,
  ) {
    try {
      val argsObject = args as? JsonObject
      val text =
        argsObject
          ?.get("text")
          .asJsonStringOrNull()
          ?.trim()
          .orEmpty()
      val mode =
        argsObject
          ?.get("mode")
          .asJsonStringOrNull()
          ?.trim()
          ?.takeIf(String::isNotEmpty)
      val params =
        buildJsonObject {
          put("sessionId", JsonPrimitive(session.relaySessionId))
          put("sessionKey", JsonPrimitive(session.sessionKey))
          put("text", JsonPrimitive(text.ifEmpty { "status" }))
          if (mode != null) put("mode", JsonPrimitive(mode))
        }
      val response = requestGateway("talk.session.steer", params.toString(), TOOL_CALL_TIMEOUT_MILLIS)
      val result = parseJsonParamsObject(response)
      if (result == null) {
        submitError(session, callId, "control call returned no result")
      } else {
        submitResult(session, callId, result)
      }
    } catch (err: TimeoutCancellationException) {
      submitError(session, callId, "control call timed out")
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      val message = err.message ?: "control call failed"
      onError(session, "realtime control failed: $message")
      submitError(session, callId, message)
    }
  }

  private fun dispatchCompletion(
    run: RealtimeAgentRun,
    completion: RealtimeAgentCompletion,
  ) {
    val call = run.call
    val scope = synchronized(lock) { sessionScope.takeIf { activeSession == call.session } } ?: return
    scope
      .launch {
        when (completion.state) {
          "final" -> {
            val text =
              ChatEventText.assistantTextFromMessage(completion.message).orEmpty().ifBlank {
                terminalReplyText(run.runId)
              }
            if (text.isNotBlank()) onConsult(call, RealtimeAgentConsultPhase.AnswerSubmitting)
            submitResult(
              call.session,
              call.callId,
              buildJsonObject { put("text", JsonPrimitive(text)) },
            )
          }

          "aborted", "error" -> {
            submitError(call.session, call.callId, completion.state)
          }
        }
      }.invokeOnCompletion { closeConsult(call, resultSubmitted = true) }
  }

  private fun failOverflowedCalls(calls: List<RealtimeAgentPendingCall>) {
    calls.forEach { it.job?.cancel() }
    calls.forEach { call ->
      val scope = synchronized(lock) { sessionScope.takeIf { activeSession == call.session } } ?: return@forEach
      scope
        .launch { submitError(call.session, call.callId, "tool completion correlation buffer overflow") }
        .invokeOnCompletion { closeConsult(call, resultSubmitted = true) }
    }
  }

  private suspend fun submitWorking(
    session: RealtimeAgentSession,
    callId: String,
  ) {
    submitResult(
      session = session,
      callId = callId,
      result =
        buildJsonObject {
          put("status", JsonPrimitive("working"))
          put("tool", JsonPrimitive(AGENT_CONSULT_TOOL))
          put(
            "message",
            JsonPrimitive(
              "Tell the person briefly that you are checking, then wait for the final OpenClaw result before answering with the actual result.",
            ),
          )
        },
      options = buildJsonObject { put("willContinue", JsonPrimitive(true)) },
    )
  }

  private suspend fun submitError(
    session: RealtimeAgentSession,
    callId: String,
    message: String,
  ) {
    submitResult(
      session = session,
      callId = callId,
      result = buildJsonObject { put("error", JsonPrimitive(message)) },
    )
  }

  private suspend fun terminalReplyText(runId: String): String {
    val waitMs = OperationTimeout.VoiceAgentWait.millis
    val requestMs = waitMs + OperationTimeout.VoiceAgentWaitGrace.millis
    val params =
      buildJsonObject {
        put("runId", JsonPrimitive(runId))
        put("timeoutMs", JsonPrimitive(waitMs))
      }
    val response =
      try {
        requestGateway("agent.wait", params.toString(), requestMs)
      } catch (err: TimeoutCancellationException) {
        return ""
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        return ""
      }
    val reply = parseJsonParamsObject(response)?.get("terminalReply").asObjectOrNull()
    if (reply?.get("disposition").asJsonStringOrNull() != "visible") return ""
    return reply
      ?.get("text")
      .asJsonStringOrNull()
      ?.takeIf { it.isNotBlank() }
      .orEmpty()
  }

  private suspend fun submitResult(
    session: RealtimeAgentSession,
    callId: String,
    result: JsonObject,
    options: JsonObject? = null,
  ) {
    if (!isActive(session)) return
    val params =
      buildJsonObject {
        put("sessionId", JsonPrimitive(session.relaySessionId))
        put("callId", JsonPrimitive(callId))
        put("result", result)
        if (options != null) put("options", options)
      }
    try {
      requestGateway("talk.session.submitToolResult", params.toString(), TOOL_CALL_TIMEOUT_MILLIS)
    } catch (err: TimeoutCancellationException) {
      onError(session, "realtime submitToolResult timed out")
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      onError(session, "realtime submitToolResult failed: ${err.message ?: err::class.simpleName}")
    }
  }

  private fun closeConsult(
    call: RealtimeAgentPendingCall,
    resultSubmitted: Boolean,
  ) {
    val closing =
      synchronized(lock) {
        val closing = (resultSubmitted || !call.resultPending) && !call.closed && activeSession == call.session
        if (closing) call.closed = true
        closing
      }
    if (closing) onConsult(call, RealtimeAgentConsultPhase.Closed)
  }

  private fun isActive(session: RealtimeAgentSession): Boolean = synchronized(lock) { activeSession == session }

  private fun isPending(call: RealtimeAgentPendingCall): Boolean = synchronized(lock) { isPendingLocked(call) }

  private fun isPendingLocked(call: RealtimeAgentPendingCall): Boolean = call in pendingCalls && !call.failed

  private fun clearSessionLocked(): List<RealtimeAgentUnhandledCompletion> {
    runs.keys.forEach(::retireRunLocked)
    activeSession = null
    sessionScope?.cancel()
    sessionScope = null
    runs.clear()
    return drainUnclaimedCompletionsLocked()
  }

  private fun finishPending(call: RealtimeAgentPendingCall): Boolean {
    val finish =
      synchronized(lock) {
        val removed = pendingCalls.remove(call)
        RealtimeAgentPendingFinish(
          canSubmitError = removed && !call.failed && activeSession == call.session,
          unhandled = if (removed) drainUnclaimedCompletionsLocked() else emptyList(),
        )
      }
    finish.unhandled.forEach(onUnhandledCompletion)
    return finish.canSubmitError
  }

  private fun drainUnclaimedCompletionsLocked(): List<RealtimeAgentUnhandledCompletion> {
    val ready = earlyCompletions.filterValues { completion -> completion.pendingCalls.none(::isPendingLocked) }
    ready.keys.forEach(earlyCompletions::remove)
    return ready.map { (key, completion) -> completion.toUnhandled(key.first) }
  }

  private fun cacheEarlyCompletionLocked(
    runId: String,
    completion: RealtimeAgentCompletion,
  ): RealtimeAgentCacheOverflow? {
    // Only calls already awaiting ACK can own this event. Later calls must not
    // prolong unrelated completions or claim output produced before they started.
    earlyCompletions.putIfAbsent(runId to completion.sessionKey, completion.copy(pendingCalls = pendingCalls.filterNot { it.failed }.toSet()))
    if (earlyCompletions.size <= maxCachedCompletions) return null
    val unhandled = earlyCompletions.map { (key, cached) -> cached.toUnhandled(key.first) }
    val failedCalls = pendingCalls.filterNot { it.failed }
    failedCalls.forEach {
      it.failed = true
      it.resultPending = true
    }
    earlyCompletions.clear()
    return RealtimeAgentCacheOverflow(unhandled = unhandled, failedCalls = failedCalls)
  }

  private fun retireRunLocked(runId: String) {
    retiredRunIds += runId
    while (retiredRunIds.size > maxCachedCompletions) {
      retiredRunIds.remove(retiredRunIds.first())
    }
  }

  private companion object {
    const val TAG = "RealtimeAgent"
    const val AGENT_CONSULT_TOOL = "openclaw_agent_consult"
    const val AGENT_CONTROL_TOOL = "openclaw_agent_control"
    val TOOL_CALL_TIMEOUT_MILLIS get() = OperationTimeout.VoiceAgentTool.millis
    const val MAX_CACHED_COMPLETIONS = 128
    val TERMINAL_STATES = setOf("final", "aborted", "error")
  }
}

private fun RealtimeAgentCompletion.toUnhandled(runId: String) =
  RealtimeAgentUnhandledCompletion(
    sessionKey = sessionKey,
    runId = runId,
    state = state,
    message = message,
  )
