package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayMethod
import ai.openclaw.app.gateway.GatewayRequestDefinitiveFailure
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.verbatimText
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.UUID

internal data class ProviderAuthState(
  val authStatus: JsonObject? = null,
  val wizard: JsonObject? = null,
  val activeAuthChoice: String? = null,
  val busy: Boolean = false,
  val cancelling: Boolean = false,
  val errorText: NativeText? = null,
  val noticeText: NativeText? = null,
  val apiKeySaveRevision: Long = 0L,
  val removedProfileId: String? = null,
  val probe: ProviderProbe? = null,
  val expired: Boolean = false,
) {
  val signInComplete: Boolean
    get() = wizard?.get("status")?.jsonPrimitive?.contentOrNull == "done" && wizard["done"]?.jsonPrimitive?.booleanOrNull == true

  val signInActive: Boolean get() = activeAuthChoice != null

  val apiKeyProviders: List<String>
    get() =
      (authStatus?.get("providerCapabilities") as? JsonArray)
        .orEmpty()
        .map { it.jsonObject }
        .filter { it["apiKeySupported"]?.jsonPrimitive?.booleanOrNull == true && it["quickApiKeySetup"]?.jsonPrimitive?.booleanOrNull == true }
        .map { it.getValue("provider").jsonPrimitive.content }

  val loginOptions: List<JsonObject>
    get() =
      (authStatus?.get("providerCapabilities") as? JsonArray)
        .orEmpty()
        .flatMap { (it.jsonObject["loginOptions"] as? JsonArray).orEmpty() }
        .map { it.jsonObject }
        .distinctBy { it.getValue("id").jsonPrimitive.content }
}

internal data class ProviderProbe(
  val provider: String,
  val status: String,
)

/** One agent on one physical connection. Replace and close this owner when either changes. */
internal class ProviderAuthController(
  private val scope: CoroutineScope,
  private val lease: GatewaySession.RequestLease,
  private val agentId: String,
  private val json: Json,
  private val isCurrent: () -> Boolean = { true },
  private val onAuthChanged: suspend () -> Unit,
) {
  private val _state = MutableStateFlow(ProviderAuthState())
  val state: StateFlow<ProviderAuthState> = _state.asStateFlow()

  @Volatile private var closed = false

  @Volatile private var sessionId: String? = null

  @Volatile private var cancelRequested = false

  fun refresh(refresh: Boolean = false) {
    if (closed || state.value.busy || state.value.cancelling || sessionId != null) return
    runRequest(null) {
      if (!refresh) {
        readAuthStatus()
        return@runRequest
      }
      request(
        GatewayMethod.ModelsAuthRefresh.rawValue,
        buildJsonObject {
          put("agentId", agentId)
          put("operation", "update")
        },
      )
      publish { it.copy(noticeText = nativeText("Sign-ins refreshed.")) }
      refreshPublishedAuthStatus()
    }
  }

  fun start(authChoice: String) {
    if (closed || state.value.busy || state.value.cancelling || sessionId != null) return
    if (state.value.authStatus == null) {
      runRequest(null, then = { if (state.value.authStatus != null) start(authChoice) }) { readAuthStatus() }
      return
    }
    if (state.value.loginOptions.none { it.getValue("id").jsonPrimitive.content == authChoice }) return
    val id = UUID.randomUUID().toString()
    sessionId = id
    cancelRequested = false
    publish { it.copy(wizard = null, activeAuthChoice = authChoice, noticeText = null, expired = false) }
    runRequest(id) {
      val started =
        try {
          request(
            GatewayMethod.ModelsAuthLogin.rawValue,
            buildJsonObject {
              put("sessionId", id)
              put("agentId", agentId)
              put("authChoice", authChoice)
            },
          )
        } catch (err: GatewayRequestDefinitiveFailure) {
          if (sessionId == id) sessionId = null
          publish { it.copy(activeAuthChoice = null) }
          throw err
        }
      if (closed || (sessionId == id && cancelRequested)) {
        val result = closeWizard(id)
        if (result != null) finish(id, terminalResult(result))
      } else if (sessionId == id) {
        advance(id, started)
      }
    }
  }

  fun setApiKey(
    provider: String,
    apiKey: String,
  ) {
    if (closed || state.value.busy || state.value.cancelling || sessionId != null || provider !in state.value.apiKeyProviders) return
    publish { it.copy(noticeText = null) }
    runRequest(null, rejected = nativeText("Key not accepted")) {
      val result =
        request(
          GatewayMethod.ModelsAuthSetApiKey.rawValue,
          buildJsonObject {
            put("provider", provider)
            put("apiKey", apiKey)
            put("agentId", agentId)
          },
        )
      val saved =
        if (result["warning"] != null) nativeText("API key saved. Tap Refresh to apply it.") else nativeText("API key saved")
      // Billing-route notices come from the Gateway and describe a successful save.
      val billingNotices =
        (result["billingRouteWarnings"] as? JsonArray)
          .orEmpty()
          .mapNotNull { notice -> (notice as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }?.let(::verbatimText) }
      publish {
        it.copy(
          wizard = null,
          apiKeySaveRevision = it.apiKeySaveRevision + 1,
          noticeText = if (billingNotices.isEmpty()) saved else joinedNativeText("\n", listOf(saved) + billingNotices),
        )
      }
      refreshPublishedAuthStatus()
    }
  }

  val usable: Boolean get() = !closed && isCurrent() && lease.isCurrent()

  fun removeSignIn(
    provider: String,
    profileId: String,
  ) {
    if (closed || state.value.busy || state.value.cancelling || sessionId != null) return
    runRequest(null) {
      val result =
        request(
          GatewayMethod.ModelsAuthLogout.rawValue,
          buildJsonObject {
            put("provider", provider)
            put("profileIds", JsonArray(listOf(JsonPrimitive(profileId))))
            put("agentId", agentId)
          },
        )
      if ((result["removedProfiles"] as? JsonArray).orEmpty().none { (it as? JsonPrimitive)?.contentOrNull == profileId }) {
        publish { it.copy(errorText = nativeText("Couldn’t remove this sign-in")) }
        return@runRequest
      }
      publish { it.copy(removedProfileId = profileId) }
      refreshPublishedAuthStatus()
    }
  }

  fun checkConnection(provider: String) {
    if (closed || state.value.busy || state.value.cancelling || sessionId != null) return
    publish { it.copy(probe = null) }
    runRequest(null) {
      val result =
        request(
          GatewayMethod.ModelsProbe.rawValue,
          buildJsonObject {
            put("provider", provider)
            put("agentId", agentId)
          },
        )
      val checked = (result["results"] as? JsonArray).orEmpty().isNotEmpty()
      publish { it.copy(probe = ProviderProbe(provider, if (checked) result["status"]?.jsonPrimitive?.contentOrNull ?: "unknown" else "no_account")) }
    }
  }

  fun answer(value: JsonElement? = null) {
    val id = sessionId ?: return
    if (closed || state.value.busy || state.value.cancelling) return
    val step =
      state.value.wizard
        ?.get("step")
        ?.jsonObject ?: return
    runRequest(id) {
      advance(
        id,
        next(
          id,
          buildJsonObject {
            put("stepId", step.getValue("id"))
            value?.let { put("value", it) }
          },
        ),
      )
    }
  }

  /** The redirect answers only the step whose page produced it. */
  fun answerAppRedirect(
    stepId: String,
    redirect: String,
  ) {
    val current =
      state.value.wizard
        ?.get("step")
        ?.jsonObject
        ?.get("id")
        ?.jsonPrimitive
        ?.content
    if (current == stepId) answer(JsonPrimitive(redirect))
  }

  fun cancel() {
    val id = sessionId ?: return
    if (closed || state.value.cancelling) return
    cancelRequested = true
    publish { it.copy(cancelling = true) }
    scope.launch {
      try {
        // Closing input waits for protected credential writes to settle before acknowledging cancellation.
        val result = closeWizard(id)
        if (sessionId == id && result != null) {
          finish(id, terminalResult(result))
        } else if (sessionId == id && !state.value.busy) {
          sessionId = null
          publish { it.copy(activeAuthChoice = null, errorText = nativeText("This sign-in session has ended. Refresh and start again.")) }
        }
      } catch (err: Exception) {
        if (err is CancellationException) throw err
        publish { it.copy(errorText = nativeText("Could not cancel sign-in. Check the connection and try again.")) }
      } finally {
        publish { it.copy(cancelling = false) }
      }
    }
  }

  fun close() {
    if (closed) return
    closed = true
    val id = sessionId ?: return
    scope.launch {
      try {
        closeWizard(id)
      } catch (err: Exception) {
        if (err is CancellationException) throw err
        Log.w("ProviderAuth", "Could not close provider sign-in; connection teardown also closes the session.")
      }
    }
  }

  private fun runRequest(
    id: String?,
    rejected: NativeText? = null,
    then: () -> Unit = {},
    block: suspend () -> Unit,
  ) {
    publish { it.copy(busy = true, errorText = null) }
    scope.launch {
      try {
        block()
      } catch (err: Exception) {
        if (err is CancellationException) throw err
        if (err is GatewayRequestRejected && err.gatewayError.details?.code == "WIZARD_NOT_FOUND") {
          if (id == null || sessionId != id) return@launch
          sessionId = null
          publish { it.copy(wizard = null, activeAuthChoice = null, expired = !cancelRequested) }
          return@launch
        }
        if (sessionId == id || sessionId == null) {
          val message = rejected?.takeIf { err is GatewayRequestRejected } ?: nativeText("Could not complete the sign-in request. Check the connection and try again.")
          publish { it.copy(errorText = message) }
        }
      } finally {
        if (sessionId == id || sessionId == null) publish { it.copy(busy = false) }
      }
      then()
    }
  }

  private suspend fun advance(
    id: String,
    first: JsonObject,
  ) {
    var result = first
    while (!closed && sessionId == id && lease.isCurrent()) {
      if (result.getValue("done").jsonPrimitive.boolean) {
        finish(id, result)
        return
      }
      val step = result["step"]?.jsonObject
      publish { it.copy(wizard = result, errorText = resultError(result, step)) }
      if (step != null && step["executor"]?.jsonPrimitive?.content != "gateway") return
      // Only the server's gateway-executed progress advances without an answer.
      result = next(id)
    }
  }

  private suspend fun finish(
    id: String,
    result: JsonObject,
  ) {
    if (closed || sessionId != id) return
    sessionId = null
    publish {
      it.copy(
        wizard = result,
        activeAuthChoice = null,
        errorText = resultError(result),
        expired = result["status"]?.jsonPrimitive?.contentOrNull == "cancelled" && !cancelRequested,
        noticeText = if (result["status"]?.jsonPrimitive?.content == "done") null else it.noticeText,
      )
    }
    // Native login already publishes credential changes, including writes before a terminal error.
    refreshPublishedAuthStatus()
  }

  private suspend fun refreshPublishedAuthStatus() {
    try {
      readAuthStatus()
    } finally {
      if (!closed && isCurrent() && lease.isCurrent()) onAuthChanged()
    }
  }

  private suspend fun readAuthStatus() {
    val result =
      request(
        GatewayMethod.ModelsAuthStatus.rawValue,
        buildJsonObject {
          put("agentId", agentId)
        },
      )
    publish {
      it.copy(
        authStatus = result,
        errorText =
          if (result["unavailable"] != null) nativeText("Sign-in status is unavailable. Refresh after setup finishes.") else it.errorText,
      )
    }
  }

  private suspend fun next(
    id: String,
    answer: JsonObject? = null,
  ): JsonObject =
    request(
      GatewayMethod.WizardNext.rawValue,
      buildJsonObject {
        put("sessionId", id)
        answer?.let { put("answer", it) }
      },
    )

  private suspend fun closeWizard(id: String): JsonObject? =
    try {
      request(
        GatewayMethod.WizardCancel.rawValue,
        buildJsonObject {
          put("sessionId", id)
          put("closeInput", true)
        },
        cleanup = true,
      )
    } catch (err: GatewayRequestRejected) {
      if (err.gatewayError.details?.code != "WIZARD_NOT_FOUND") throw err
      null
    }

  private suspend fun request(
    method: String,
    params: JsonObject,
    cleanup: Boolean = false,
  ): JsonObject {
    // Native auth sessions expire after 25 minutes; leave time for terminal teardown.
    val timeoutMs = if (method == "models.authStatus") 15_000L else 26 * 60_000L
    val response =
      lease.request(method, params.toString(), timeoutMs) { enqueue ->
        if ((!cleanup && (closed || !isCurrent())) || !lease.isCurrent()) throw GatewayRequestNotEnqueued("Provider sign-in scope changed")
        enqueue()
      }
    return json.parseToJsonElement(response).jsonObject
  }

  private fun publish(update: (ProviderAuthState) -> ProviderAuthState) {
    lease.commitIfCurrent { if (!closed && isCurrent()) _state.update(update) }
  }

  private fun resultError(
    result: JsonObject,
    pendingStep: JsonObject? = null,
  ): NativeText? {
    val error = result["error"]?.jsonPrimitive?.contentOrNull ?: return null
    // The Google paste validator returns a user-facing recovery message on the still-open step.
    if (pendingStep != null && providerLoopbackRedirect(state.value.activeAuthChoice, pendingStep) != null) return verbatimText(error)
    return nativeText("Sign-in could not finish. Review the sign-in step and try again.")
  }

  private fun terminalResult(result: JsonObject): JsonObject = JsonObject(mapOf("done" to JsonPrimitive(true)) + result)
}
