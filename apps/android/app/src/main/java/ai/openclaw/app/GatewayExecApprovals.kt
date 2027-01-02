package ai.openclaw.app

import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.verbatimText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

enum class GatewayApprovalKind(
  val wireValue: String,
  val eventPrefix: String,
) {
  Exec("exec", "exec"),
  Plugin("plugin", "plugin"),
  SystemAgent("system-agent", "openclaw"),
}

data class GatewayApprovalScope(
  val summary: NativeText,
  val command: String? = null,
  val jobSummary: NativeText? = null,
)

data class GatewayExecApprovalSummary(
  val id: String,
  val commandText: NativeText,
  val commandPreview: String? = null,
  val warningText: String? = null,
  val allowedDecisions: List<String>,
  val host: String? = null,
  val nodeId: String? = null,
  val agentId: String? = null,
  val createdAtMs: Long?,
  val expiresAtMs: Long?,
  val resolvingDecision: String? = null,
  val errorText: String? = null,
  val sessionKey: String? = null,
  val kind: GatewayApprovalKind = GatewayApprovalKind.Exec,
  val title: String? = null,
  val externalResolutionLabel: String? = null,
  val externalResolutionDecisions: List<String> = emptyList(),
  val scope: GatewayApprovalScope? = null,
  val cwd: String? = null,
  val loginInput: String? = null,
)

internal data class GatewayExecApprovalInboxState(
  val approvals: List<GatewayExecApprovalSummary> = emptyList(),
  val refreshing: Boolean = false,
  val errorText: String? = null,
  val notice: GatewayExecApprovalNotice? = null,
  val records: List<GatewayExecApprovalRecord> = emptyList(),
)

/** A finished request. It stays readable and can never be decided again. */
internal data class GatewayExecApprovalRecord(
  val request: GatewayExecApprovalSummary,
  val status: GatewayApprovalTerminalStatus,
  val decision: String?,
  val resolvedAtMs: Long,
  val resolvedHere: Boolean = false,
)

private const val EXEC_APPROVAL_RECORD_LIMIT = 100

/** Publishes the actionable rows and the record each finished row leaves behind in one snapshot. */
internal fun GatewayExecApprovalInboxState.withApprovals(
  approvals: List<GatewayExecApprovalSummary>,
  notice: GatewayExecApprovalNotice? = null,
  terminals: List<GatewayExecApprovalSnapshot.Terminal> = emptyList(),
  nowMs: Long = System.currentTimeMillis(),
): GatewayExecApprovalInboxState {
  val pendingIds = approvals.mapTo(mutableSetOf()) { it.id }
  val outcomes = terminals.associateByTo(mutableMapOf()) { it.id }
  notice?.terminal?.let { outcomes[it.id] = it }
  val expired = records.filter { it.status == GatewayApprovalTerminalStatus.Expired && it.request.id in outcomes }.map { it.request }
  val finished =
    (this.approvals + expired).filterNot { it.id in pendingIds }.mapNotNull { request ->
      val terminal = outcomes[request.id]
      val expiredAt = request.expiresAtMs?.takeIf { it <= nowMs }
      when {
        terminal != null -> GatewayExecApprovalRecord(request, terminal.status, terminal.decision, terminal.resolvedAtMs ?: nowMs, resolvedHere = notice?.resolvedHere == true && notice.terminal == terminal)
        expiredAt != null -> GatewayExecApprovalRecord(request, GatewayApprovalTerminalStatus.Expired, null, expiredAt)
        else -> null
      }
    }
  return copy(approvals = approvals, notice = notice ?: this.notice, records = mergeExecApprovalRecords(records.filterNot { it.request.id in pendingIds }, finished))
}

/** Newer facts win, but only this device can say that the person here decided. */
internal fun mergeExecApprovalRecords(
  current: List<GatewayExecApprovalRecord>,
  incoming: List<GatewayExecApprovalRecord>,
): List<GatewayExecApprovalRecord> {
  val byId = current.associateByTo(linkedMapOf()) { it.request.id }
  incoming.forEach { record ->
    val known = byId[record.request.id]
    byId[record.request.id] = record.copy(resolvedHere = record.resolvedHere || known?.resolvedHere == true)
  }
  return byId.values.sortedBy { it.resolvedAtMs }.takeLast(EXEC_APPROVAL_RECORD_LIMIT)
}

internal enum class GatewayApprovalTerminalStatus(
  val wireValue: String,
  val expectedDecisions: Set<String>?,
) {
  Allowed("allowed", setOf("allow-once", "allow-always")),
  Denied("denied", setOf("deny")),
  Expired("expired", null),
  Cancelled("cancelled", null),
}

internal sealed interface GatewayExecApprovalSnapshot {
  val id: String

  data class Pending(
    val summary: GatewayExecApprovalSummary,
  ) : GatewayExecApprovalSnapshot {
    override val id: String = summary.id
  }

  data class Terminal(
    override val id: String,
    val status: GatewayApprovalTerminalStatus,
    val decision: String?,
    val summary: GatewayExecApprovalSummary? = null,
    val resolvedAtMs: Long? = null,
    val resolverDeviceId: String? = null,
  ) : GatewayExecApprovalSnapshot
}

internal data class GatewayExecApprovalResolution(
  val applied: Boolean,
  val approval: GatewayExecApprovalSnapshot.Terminal,
  val attribution: GatewayExecApprovalResolutionAttribution =
    if (applied) GatewayExecApprovalResolutionAttribution.AppliedHere else GatewayExecApprovalResolutionAttribution.PriorResponse,
)

internal enum class GatewayExecApprovalResolutionAttribution(
  val allowedOnce: NativeText.Resource,
  val allowedAlways: NativeText.Resource,
  val denied: NativeText.Resource,
) {
  AppliedHere(
    nativeText("Approval allowed once."),
    nativeText("Approval allowed and saved."),
    nativeText("Approval denied."),
  ),
  PriorResponse(
    nativeText("A prior response already allowed this command once."),
    nativeText("A prior response already allowed this command and saved the choice."),
    nativeText("A prior response already denied this approval."),
  ),
  Unknown(
    nativeText("Gateway recorded approval once."),
    nativeText("Gateway recorded approval and saved the choice."),
    nativeText("Gateway recorded a denial."),
  ),
}

private val execApprovalNoticePublications = AtomicLong()

internal data class GatewayExecApprovalNotice(
  val approvalId: String,
  val message: String,
  val warning: Boolean,
  // Distinct per constructed notice: a re-requested approval can lose again with an
  // identical id/message, and conditional dismissal must not treat the stale
  // banner as equal to its replacement.
  val publication: Long = execApprovalNoticePublications.incrementAndGet(),
  val terminal: GatewayExecApprovalSnapshot.Terminal? = null,
  val resolvedHere: Boolean = false,
)

internal fun gatewayExecApprovalResolutionNotice(
  resolution: GatewayExecApprovalResolution,
): GatewayExecApprovalNotice =
  GatewayExecApprovalNotice(
    approvalId = resolution.approval.id,
    message =
      when (resolution.approval.status) {
        GatewayApprovalTerminalStatus.Allowed -> {
          if (resolution.approval.decision == "allow-always") {
            resolution.attribution.allowedAlways.source
          } else {
            resolution.attribution.allowedOnce.source
          }
        }

        GatewayApprovalTerminalStatus.Denied -> {
          resolution.attribution.denied.source
        }

        GatewayApprovalTerminalStatus.Expired -> {
          "This approval expired before it could be resolved."
        }

        GatewayApprovalTerminalStatus.Cancelled -> {
          "This approval was cancelled before it could be resolved."
        }
      },
    warning = resolution.approval.status != GatewayApprovalTerminalStatus.Allowed,
    terminal = resolution.approval,
    resolvedHere = resolution.applied,
  )

internal fun gatewayExecApprovalRemoteTerminalNotice(
  approval: GatewayExecApprovalSnapshot.Terminal,
): GatewayExecApprovalNotice =
  gatewayExecApprovalResolutionNotice(
    GatewayExecApprovalResolution(applied = false, approval = approval),
  )

internal fun gatewayExecApprovalPriorResolutionNotice(id: String): GatewayExecApprovalNotice =
  GatewayExecApprovalNotice(
    approvalId = id,
    message = "A prior response already resolved this approval.",
    warning = true,
  )

internal fun normalizeGatewayExecApprovalDecision(value: String): String? = value.takeIf { it in APPROVAL_DECISIONS }

/** Parses the terminal winner from an authenticated Gateway resolution event. */
internal fun parseGatewayExecApprovalResolvedEventTerminal(
  payloadJson: String,
  json: Json,
): GatewayExecApprovalSnapshot.Terminal? =
  parseApprovalObject(payloadJson, json) { root ->
    val id = root.strictApprovalId("id") ?: return null
    val decision = root.strictString("decision")?.let(::normalizeGatewayExecApprovalDecision) ?: return null
    legacyGatewayExecApprovalTerminal(id, decision)
  }

internal enum class GatewayApprovalRpcFamily {
  Canonical,
  Legacy,
  Unavailable,
}

/**
 * Selects one read/write family for the lifetime of a Gateway hello catalog.
 * Legacy exec.approval.* serves shipped Gateway v4 peers until the minimum supported
 * Gateway advertises approval.get/approval.resolve.
 */
internal fun selectGatewayApprovalRpcFamily(methods: Set<String>): GatewayApprovalRpcFamily {
  val hasCanonicalGet = "approval.get" in methods
  val hasCanonicalResolve = "approval.resolve" in methods
  if (hasCanonicalGet && hasCanonicalResolve) return GatewayApprovalRpcFamily.Canonical
  if (
    !hasCanonicalGet &&
    !hasCanonicalResolve &&
    "exec.approval.get" in methods &&
    "exec.approval.resolve" in methods
  ) {
    return GatewayApprovalRpcFamily.Legacy
  }
  return GatewayApprovalRpcFamily.Unavailable
}

internal fun buildGatewayExecApprovalGetParams(
  id: String,
  includeReviewEvidence: Boolean = false,
): JsonObject =
  buildJsonObject {
    put("id", id)
    if (includeReviewEvidence) put("includeReviewEvidence", true)
  }

internal const val LOGIN_REVIEW_CHOICE = "Always allow"
private const val LOGIN_STARTUP_WARNING =
  "The same command can behave differently if your shell configuration changes. This approval " +
    "covers both the command shown and anything your shell runs automatically at startup."
internal const val LOGIN_REVIEW_WARNING =
  "$LOGIN_STARTUP_WARNING\n\n" +
    "$LOGIN_REVIEW_CHOICE lets this agent repeat the exact command on this host without asking again, even " +
    "if what runs at startup changes."

private fun isLoginNotice(text: String?): Boolean = text == LOGIN_REVIEW_WARNING || text?.startsWith("$LOGIN_REVIEW_WARNING\n") == true

internal fun GatewayExecApprovalSummary.hasLoginNotice(): Boolean = kind == GatewayApprovalKind.Exec && isLoginNotice(warningText)

internal fun GatewayExecApprovalSummary.reviewsLogin(): Boolean =
  hasLoginNotice() &&
    warningText != null &&
    !warningText.contains("…[truncated]") &&
    !warningText.contains("[exec approval warning exceeds display size limit; full text suppressed]")

internal fun GatewayExecApprovalSummary.displayWarning(offersAlways: Boolean): String? {
  val text = warningText ?: return null
  if (!hasLoginNotice() || offersAlways) return text
  return LOGIN_STARTUP_WARNING + text.removePrefix(LOGIN_REVIEW_WARNING)
}

internal val GatewayExecApprovalSummary.missingLoginTarget: Boolean
  get() =
    hasLoginNotice() &&
      (!reviewsLogin() || cwd.isNullOrBlank() || (host != "gateway" && !(host == "node" && !nodeId.isNullOrBlank())))

private fun String.loginDirectory(): String? =
  takeIf {
    it.isNotBlank() && !it.contains("…[truncated]") &&
      it != "[exec approval command exceeds display size limit; full text suppressed]"
  }

internal val GatewayExecApprovalSummary.localDecisions: List<String>
  get() = allowedDecisions.filterNot { it in externalResolutionDecisions || (it != "deny" && missingLoginTarget) }

internal fun buildGatewayExecApprovalResolveParams(
  id: String,
  decision: String,
  kind: GatewayApprovalKind = GatewayApprovalKind.Exec,
  canonical: Boolean = true,
  reviewed: GatewayExecApprovalSummary? = null,
): JsonObject =
  buildJsonObject {
    put("id", id)
    if (canonical) put("kind", kind.wireValue)
    put("decision", decision)
    if (kind == GatewayApprovalKind.Exec && decision != "deny" && reviewed?.reviewsLogin() == true && reviewed.id == id) {
      if (reviewed.loginInput == "terminal") {
        put("loginGrant", "terminal")
      } else if (decision == "allow-always") {
        put("loginGrant", "startup")
      }
    }
  }

internal fun parseGatewayExecApprovalListPayload(
  payloadJson: String,
  json: Json,
  kind: GatewayApprovalKind = GatewayApprovalKind.Exec,
): List<GatewayExecApprovalSummary> =
  try {
    (json.parseToJsonElement(payloadJson) as? JsonArray)
      ?.mapNotNull { parseGatewayExecApprovalListEntry(it, kind) }
      ?.sortedBy { it.createdAtMs ?: Long.MAX_VALUE }
      .orEmpty()
  } catch (_: Throwable) {
    emptyList()
  }

internal fun parseGatewayExecApprovalListEntry(
  item: JsonElement,
  kind: GatewayApprovalKind = GatewayApprovalKind.Exec,
): GatewayExecApprovalSummary? {
  val obj = item.asObjectOrNull() ?: return null
  val id = obj.strictApprovalId("id") ?: return null
  val createdAtMs = obj.strictNonNegativeLong("createdAtMs") ?: return null
  val expiresAtMs = obj.strictNonNegativeLong("expiresAtMs") ?: return null
  val request = obj["request"].asObjectOrNull()
  return GatewayExecApprovalSummary(
    id = id,
    commandText = nativeText("Command request"),
    allowedDecisions = emptyList(),
    createdAtMs = createdAtMs,
    expiresAtMs = expiresAtMs,
    sessionKey = request?.strictNonEmptyString("sessionKey"),
    kind = kind,
  )
}

private val execApprovalDisplayTexts =
  (
    GatewayExecApprovalResolutionAttribution.entries.flatMap { listOf(it.allowedOnce, it.allowedAlways, it.denied) } +
      listOf(
        nativeText("This approval expired before it could be resolved."),
        nativeText("This approval was cancelled before it could be resolved."),
        nativeText("A prior response already resolved this approval."),
        nativeText("Command request"),
        nativeText("Resolution outcome unknown. Actions stay disabled until the Gateway record is verified."),
        nativeText("The Gateway still shows this approval as pending. Review it before trying again."),
        nativeText("Could not load approval details. Refresh and try again."),
        nativeText("Could not load approvals."),
        nativeText("Could not resolve approval. Refresh and try again."),
      )
  ).associateBy(NativeText.Resource::source)

internal fun gatewayExecApprovalTextForDisplay(text: String): String = execApprovalDisplayTexts[text]?.resolveNativeText() ?: text

internal fun parseGatewayExecApprovalGetPayload(
  payloadJson: String,
  json: Json,
  expectedId: String,
): GatewayExecApprovalSnapshot? =
  parseApprovalObject(payloadJson, json) { root ->
    if (!root.containsKey("approval") || !root.hasOnlyKeys(APPROVAL_GET_RESULT_KEYS)) return null
    if (root.containsKey("canDecide") && root.strictBoolean("canDecide") == null) return null
    val evidence = root.strictString("reviewEvidence")
    if (root.containsKey("reviewEvidence") && evidence == null) return null
    val snapshot = parseGatewayExecApprovalSnapshot(root["approval"].asObjectOrNull() ?: return null)
    if (snapshot?.id != expectedId) return null
    if (snapshot is GatewayExecApprovalSnapshot.Pending && snapshot.summary.reviewsLogin() &&
      evidence != null && root.strictBoolean("canDecide") != false
    ) {
      snapshot.copy(summary = snapshot.summary.copy(cwd = evidence.loginDirectory(), loginInput = root.strictString("loginInput")))
    } else {
      snapshot
    }
  }

internal fun parseGatewayExecApprovalResolvePayload(
  payloadJson: String,
  json: Json,
  expectedId: String,
  expectedDecision: String,
): GatewayExecApprovalResolution? =
  parseApprovalObject(payloadJson, json) { root ->
    if (!root.hasExactKeys(APPROVAL_RESOLVE_RESULT_KEYS)) return null
    val applied = root.strictBoolean("applied") ?: return null
    val approval =
      parseGatewayExecApprovalSnapshot(root["approval"].asObjectOrNull() ?: return null)
        as? GatewayExecApprovalSnapshot.Terminal
        ?: return null
    if (approval.id != expectedId) return null
    // `applied=true` claims this write won. A different returned decision is an
    // ambiguous write outcome, never evidence that the attempted approval applied.
    if (applied && approval.decision != expectedDecision) return null
    GatewayExecApprovalResolution(applied = applied, approval = approval)
  }

/** Parses the shipped pre-unified exec reviewer projection for old Gateway v4 peers. */
internal fun parseLegacyGatewayExecApprovalGetPayload(
  payloadJson: String,
  json: Json,
  expectedId: String,
  createdAtMs: Long?,
): GatewayExecApprovalSnapshot.Pending? =
  parseApprovalObject(payloadJson, json) { obj ->
    val id = obj.strictApprovalId("id") ?: return null
    if (id != expectedId) return null
    val normalizedCreatedAtMs = createdAtMs?.takeIf { it >= 0 } ?: return null
    val expiresAtMs = obj.strictNonNegativeLong("expiresAtMs") ?: return null
    val command = if (obj["scope"] is JsonNull) JsonObject(obj - "scope") else obj
    val summary = parseExecApprovalCommand(command, id, normalizedCreatedAtMs, expiresAtMs) ?: return null
    val directory =
      if (summary.reviewsLogin() && command.strictString("loginOperation")?.matches(Regex("[a-f0-9]{64}")) == true) {
        command.strictString("cwd")?.loginDirectory()
      } else {
        null
      }
    GatewayExecApprovalSnapshot.Pending(summary.copy(cwd = directory, loginInput = command.strictString("loginInput")))
  }

internal fun parseLegacyGatewayExecApprovalResolvePayload(
  payloadJson: String,
  json: Json,
): Boolean = parseApprovalObject(payloadJson, json) { it.strictBoolean("ok") } == true

private inline fun <T> parseApprovalObject(
  payloadJson: String,
  json: Json,
  parse: (JsonObject) -> T?,
): T? =
  try {
    parse(json.parseToJsonElement(payloadJson).asObjectOrNull() ?: return null)
  } catch (_: Throwable) {
    null
  }

internal fun legacyGatewayExecApprovalTerminal(
  id: String,
  decision: String,
): GatewayExecApprovalSnapshot.Terminal? {
  val status =
    when (decision) {
      "allow-once", "allow-always" -> GatewayApprovalTerminalStatus.Allowed
      "deny" -> GatewayApprovalTerminalStatus.Denied
      else -> return null
    }
  return GatewayExecApprovalSnapshot.Terminal(id, status, decision)
}

private fun parseGatewayExecApprovalSnapshot(obj: JsonObject): GatewayExecApprovalSnapshot? {
  val status = obj.strictString("status") ?: return null
  val terminalStatus = GatewayApprovalTerminalStatus.entries.firstOrNull { it.wireValue == status }
  val expectedKeys = APPROVAL_SNAPSHOT_KEYS_BY_STATUS[status] ?: return null
  val attributionKeys = if (status == "pending") setOf("sourceSessionKey", "canDecide") else setOf("source", "resolver")
  if (!obj.keys.containsAll(expectedKeys) || !obj.hasOnlyKeys(expectedKeys + attributionKeys)) return null
  if (obj.containsKey("canDecide") && obj.strictBoolean("canDecide") == null) return null
  val id = obj.strictApprovalId("id") ?: return null
  obj.strictNonEmptyString("urlPath") ?: return null
  val createdAtMs = obj.strictNonNegativeLong("createdAtMs") ?: return null
  val expiresAtMs = obj.strictNonNegativeLong("expiresAtMs") ?: return null
  val presentation = obj["presentation"].asObjectOrNull() ?: return null
  val summary = parseGatewayExecApprovalPresentation(id, createdAtMs, expiresAtMs, presentation) ?: return null
  if (terminalStatus == null) {
    return GatewayExecApprovalSnapshot.Pending(summary.copy(sessionKey = obj.strictNonEmptyString("sourceSessionKey")))
  }
  val resolvedAtMs = obj.strictNonNegativeLong("resolvedAtMs") ?: return null
  val reason = obj.strictString("reason") ?: return null
  if (reason !in APPROVAL_TERMINAL_REASONS) return null
  val decision = obj.strictString("decision")
  if (terminalStatus.expectedDecisions == null) {
    if (obj.containsKey("decision")) return null
  } else if (decision !in terminalStatus.expectedDecisions) {
    return null
  }
  if (terminalStatus == GatewayApprovalTerminalStatus.Allowed && decision?.let(summary.allowedDecisions::contains) != true) return null
  val resolver = obj["resolver"].asObjectOrNull()
  return GatewayExecApprovalSnapshot.Terminal(
    id = id,
    status = terminalStatus,
    decision = decision,
    summary = summary.copy(sessionKey = obj["source"].asObjectOrNull()?.strictNonEmptyString("sessionKey")),
    resolvedAtMs = resolvedAtMs,
    resolverDeviceId = resolver?.takeIf { it.strictString("kind") == "device" }?.strictNonEmptyString("id"),
  )
}

/** Finished requests this operator may read. An unreadable item is skipped, never guessed. */
internal fun parseGatewayExecApprovalHistory(
  payloadJson: String,
  json: Json,
  deviceId: String?,
): List<GatewayExecApprovalRecord> =
  parseApprovalObject(payloadJson, json) { root ->
    (root["items"] as? JsonArray)?.mapNotNull { item ->
      val terminal = item.asObjectOrNull()?.let(::parseGatewayExecApprovalSnapshot) as? GatewayExecApprovalSnapshot.Terminal
      val request = terminal?.summary ?: return@mapNotNull null
      GatewayExecApprovalRecord(request, terminal.status, terminal.decision, terminal.resolvedAtMs ?: return@mapNotNull null, resolvedHere = deviceId != null && terminal.resolverDeviceId == deviceId)
    }
  }.orEmpty()

private fun parseGatewayExecApprovalPresentation(
  id: String,
  createdAtMs: Long,
  expiresAtMs: Long,
  presentation: JsonObject,
): GatewayExecApprovalSummary? {
  val kind = GatewayApprovalKind.entries.firstOrNull { it.wireValue == presentation.strictString("kind") } ?: return null
  if (kind != GatewayApprovalKind.Exec) {
    val keys = if (kind == GatewayApprovalKind.Plugin) PLUGIN_APPROVAL_PRESENTATION_KEYS else SYSTEM_APPROVAL_PRESENTATION_KEYS
    if (!presentation.hasOnlyKeys(keys)) return null
    val title = presentation.strictNonEmptyString("title") ?: return null
    val description = presentation.strictNonEmptyString("description") ?: return null
    val decisions = parseAllowedDecisions(presentation["allowedDecisions"] as? JsonArray) ?: return null
    if (kind == GatewayApprovalKind.SystemAgent && decisions != listOf("allow-once", "deny")) return null
    if (kind == GatewayApprovalKind.SystemAgent && presentation.strictString("proposalHash")?.matches(Regex("[a-f0-9]{64}")) != true) return null
    if (kind == GatewayApprovalKind.Plugin && presentation.strictString("severity") !in setOf("info", "warning", "critical")) return null
    if (presentation.containsKey("hasReviewEvidence") && presentation.strictBoolean("hasReviewEvidence") == null) return null
    val agentId = presentation.optionalString("agentId", requireNonEmpty = true) ?: return null
    val external = if (presentation.containsKey("externalResolution")) presentation["externalResolution"].asObjectOrNull() ?: return null else null
    val externalDecisions =
      external
        ?.let {
          if (!it.hasExactKeys(setOf("label", "decisions")) || it.strictNonEmptyString("label") == null) return null
          val values = (it["decisions"] as? JsonArray)?.map { value -> value.asJsonStringOrNull() ?: return null } ?: return null
          if (values.size !in 1..2 || values.distinct().size != values.size || values.any { decision -> decision !in setOf("allow-once", "allow-always") }) return null
          values
        }.orEmpty()
    return GatewayExecApprovalSummary(
      id = id,
      commandText = verbatimText(description),
      commandPreview = presentation.strictNonEmptyString("detail"),
      allowedDecisions = decisions,
      agentId = agentId.value,
      createdAtMs = createdAtMs,
      expiresAtMs = expiresAtMs,
      kind = kind,
      title = title,
      externalResolutionLabel = external?.strictNonEmptyString("label"),
      externalResolutionDecisions = externalDecisions,
      scope = presentation["scope"]?.let { parseGatewayApprovalScope(it) ?: return null },
    )
  }
  if (!presentation.hasOnlyKeys(EXEC_APPROVAL_PRESENTATION_KEYS)) return null
  if (!presentation.keys.containsAll(EXEC_APPROVAL_PRESENTATION_REQUIRED_KEYS)) return null
  return parseExecApprovalCommand(presentation, id, createdAtMs, expiresAtMs)
}

private fun parseExecApprovalCommand(
  presentation: JsonObject,
  id: String,
  createdAtMs: Long,
  expiresAtMs: Long,
): GatewayExecApprovalSummary? {
  val commandText = presentation.strictNonEmptyString("commandText") ?: return null
  val allowedDecisions = parseAllowedDecisions(presentation["allowedDecisions"] as? JsonArray) ?: return null
  val commandPreview = presentation.optionalString("commandPreview") ?: return null
  val warningText = presentation.optionalString("warningText") ?: return null
  val host = presentation.optionalString("host") ?: return null
  val nodeId = presentation.optionalString("nodeId", requireNonEmpty = true) ?: return null
  val agentId = presentation.optionalString("agentId", requireNonEmpty = true) ?: return null
  return GatewayExecApprovalSummary(
    id = id,
    commandText = verbatimText(commandText),
    commandPreview = commandPreview.value?.takeIf { it != commandText },
    warningText = warningText.value,
    scope = presentation["scope"]?.let { parseGatewayApprovalScope(it, commandText, isLoginNotice(warningText.value)) ?: return null },
    allowedDecisions = allowedDecisions,
    host = host.value,
    nodeId = nodeId.value,
    agentId = agentId.value,
    createdAtMs = createdAtMs,
    expiresAtMs = expiresAtMs,
  )
}

private fun parseGatewayApprovalScope(
  value: JsonElement,
  execCommand: String? = null,
  login: Boolean = false,
): GatewayApprovalScope? {
  val scope = value as? JsonObject ?: return null
  return when (scope.strictString("kind")) {
    "standing-grant" -> {
      val automation = scope.strictNonEmptyString("automation") ?: return null
      if (login && automation.isBlank()) return null
      val command = scope.strictNonEmptyString("command") ?: return null
      val days = scope["expiresInDays"]?.let { scope.strictNonNegativeLong("expiresInDays")?.takeIf { it in 1..3650 } ?: return null }
      GatewayApprovalScope(
        summary =
          if (days == null) {
            nativeText("Always allow runs this exact command for \"\${automation}\" without asking, until revoked (revocable)", automation)
          } else {
            nativeText("Always allow runs this exact command for \"\${automation}\" without asking, for \${days} days (revocable)", automation, days)
          },
        command = execCommand ?: command,
        jobSummary =
          if (days == null) {
            nativeText("Job “\${automation}” · Standing grant term: until revoked", automation)
          } else {
            nativeText("Job “\${automation}” · Standing grant term: \${days} days (revocable)", automation, days)
          },
      )
    }

    "message-send" -> {
      val target = scope.strictNonEmptyString("target") ?: return null
      val count = scope.strictNonNegativeLong("recipientCount")?.takeIf { it in 1..1_000_000 } ?: return null
      GatewayApprovalScope(nativeText("Sends to \${count} recipient(s) via \${target}", count, target))
    }

    "payment" -> {
      val amount = scope.strictNonEmptyString("amount") ?: return null
      val currency = scope.strictNonEmptyString("currency") ?: return null
      val target = scope.strictNonEmptyString("target") ?: return null
      GatewayApprovalScope(nativeText("Pays \${amount} \${currency} to \${target}", amount, currency, target))
    }

    "external-post" -> {
      val target = scope.strictNonEmptyString("target") ?: return null
      GatewayApprovalScope(nativeText("Posts externally to \${target}", target))
    }

    else -> {
      null
    }
  }
}

private fun parseAllowedDecisions(items: JsonArray?): List<String>? {
  if (items == null || items.size !in 1..3) return null
  val decisions = items.map { item -> item.asJsonStringOrNull() ?: return null }
  if (decisions.distinct().size != decisions.size || "deny" !in decisions) return null
  return decisions.takeIf { values -> values.all { it in APPROVAL_DECISIONS } }
}

private data class OptionalString(
  val value: String?,
)

private fun JsonObject.optionalString(
  key: String,
  requireNonEmpty: Boolean = false,
): OptionalString? {
  val value = this[key]
  if (value == null || value is JsonNull) return OptionalString(null)
  val string = value.asJsonStringOrNull() ?: return null
  if (requireNonEmpty && string.isEmpty()) return null
  return OptionalString(string)
}

private fun JsonObject.strictString(key: String): String? = this[key].asJsonStringOrNull()

private fun JsonObject.strictNonEmptyString(key: String): String? =
  strictString(key)
    ?.takeIf { it.isNotEmpty() }

private fun JsonObject.strictApprovalId(key: String): String? =
  strictString(key)
    ?.takeIf(::isWellFormedGatewayApprovalId)

private fun JsonObject.strictBoolean(key: String): Boolean? =
  (this[key] as? JsonPrimitive)
    ?.takeUnless { it.isString }
    ?.booleanOrNull

private fun JsonObject.strictNonNegativeLong(key: String): Long? =
  (this[key] as? JsonPrimitive)
    ?.takeUnless { it.isString }
    ?.longOrNull
    ?.takeIf { it >= 0 }

// Closed-schema contract: the gateway protocol declares approval results with
// additionalProperties:false, so additive protocol changes hard-fail old clients by design.
private fun JsonObject.hasExactKeys(expected: Set<String>): Boolean = keys == expected

private fun JsonObject.hasOnlyKeys(allowed: Set<String>): Boolean = keys.all(allowed::contains)

internal fun isWellFormedGatewayApprovalId(value: String): Boolean =
  value.isNotEmpty() && value != "." && value != ".." &&
    // Valid UTF-16 pairs become supplementary code points; unmatched surrogates stay in this range.
    value.codePoints().noneMatch { it in 0xD800..0xDFFF }

private val APPROVAL_GET_RESULT_KEYS = setOf("approval", "reviewEvidence", "loginInput", "canDecide")

private val APPROVAL_RESOLVE_RESULT_KEYS = setOf("applied", "approval")

private val APPROVAL_SNAPSHOT_COMMON_KEYS =
  setOf("id", "urlPath", "status", "createdAtMs", "expiresAtMs", "presentation")

private val APPROVAL_SNAPSHOT_KEYS_BY_STATUS =
  mapOf("pending" to APPROVAL_SNAPSHOT_COMMON_KEYS) +
    GatewayApprovalTerminalStatus.entries.associate { status ->
      status.wireValue to
        (
          APPROVAL_SNAPSHOT_COMMON_KEYS + setOf("resolvedAtMs", "reason") +
            if (status.expectedDecisions == null) emptySet() else setOf("decision")
        )
    }

private val EXEC_APPROVAL_PRESENTATION_REQUIRED_KEYS = setOf("kind", "commandText", "allowedDecisions")

private val EXEC_APPROVAL_PRESENTATION_KEYS =
  EXEC_APPROVAL_PRESENTATION_REQUIRED_KEYS +
    setOf("commandPreview", "warningText", "host", "nodeId", "agentId", "scope")

private val PLUGIN_APPROVAL_PRESENTATION_KEYS = setOf("kind", "title", "description", "detail", "severity", "pluginId", "toolName", "agentId", "scope", "allowedDecisions", "externalResolution", "hasReviewEvidence")
private val SYSTEM_APPROVAL_PRESENTATION_KEYS = setOf("kind", "title", "description", "proposalHash", "agentId", "allowedDecisions")

private val APPROVAL_DECISIONS = setOf("allow-once", "allow-always", "deny")

private val APPROVAL_TERMINAL_REASONS =
  setOf(
    "user",
    "timeout",
    "malformed-verdict",
    "no-route",
    "run-aborted",
    "gateway-restart",
    "storage-corrupt",
  )
