package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject

internal const val CLAWHUB_INSTALL_REQUEST_TIMEOUT_MS = 125_000L
internal val CLAWHUB_SKILL_GATEWAY_METHODS = setOf("skills.search", "skills.detail", "skills.install")
internal const val CLAWHUB_DOWNLOAD_BLOCKED = "clawhub_download_blocked"
private const val CLAWHUB_SECURITY_UNAVAILABLE = "clawhub_security_unavailable"
internal const val CLAWHUB_UNSCANNED_TRUST_STATE = "not-scanned-by-clawhub"

/** What the Gateway host still lacks, named exactly as the Gateway reported it. */
data class GatewaySkillRequirements(
  val programs: List<String> = emptyList(),
  val anyPrograms: List<String> = emptyList(),
  val environment: List<String> = emptyList(),
  val settings: List<String> = emptyList(),
  val platforms: List<String> = emptyList(),
)

/** The one reason a skill can or cannot run. Policy outranks setup: a blocked skill is not missing a package. */
internal enum class GatewaySkillAvailability {
  Ready,
  Off,
  NeedsSetup,
  WrongPlatform,
  AgentRestricted,
  GatewayRestricted,
}

data class GatewaySkillSummary(
  val skillKey: String,
  val name: String,
  val description: String?,
  val source: String,
  val emoji: String?,
  val disabled: Boolean,
  val eligible: Boolean,
  val blockedByAllowlist: Boolean,
  val blockedByAgentFilter: Boolean,
  val bundled: Boolean,
  val missing: GatewaySkillRequirements = GatewaySkillRequirements(),
  val clawHubSlug: String? = null,
  val clawHubValid: Boolean = false,
  /** Exact reference this skill was installed from; an install-only source keeps its identity. */
  val clawHubRequestedReference: String? = null,
  val clawHubOwnerHandle: String? = null,
  val clawHubInstalledVersion: String? = null,
) {
  internal val availability: GatewaySkillAvailability
    get() =
      when {
        blockedByAllowlist -> GatewaySkillAvailability.GatewayRestricted
        blockedByAgentFilter -> GatewaySkillAvailability.AgentRestricted
        missing.platforms.isNotEmpty() -> GatewaySkillAvailability.WrongPlatform
        disabled -> GatewaySkillAvailability.Off
        !eligible || missing != GatewaySkillRequirements() -> GatewaySkillAvailability.NeedsSetup
        else -> GatewaySkillAvailability.Ready
      }
}

internal fun parseSkillSummaries(skills: JsonArray?): List<GatewaySkillSummary> =
  skills
    .mapObjects { obj ->
      val name = obj.nonBlankString("name") ?: return@mapObjects null
      val missing = obj["missing"] as? JsonObject
      val clawHub = obj["clawhub"] as? JsonObject
      GatewaySkillSummary(
        skillKey = obj.nonBlankString("skillKey") ?: name,
        name = name,
        description = obj.nonBlankString("description"),
        source = obj.nonBlankString("source") ?: "unknown",
        emoji = obj.nonBlankString("emoji"),
        disabled = obj.boolean("disabled"),
        eligible = obj.boolean("eligible"),
        blockedByAllowlist = obj.boolean("blockedByAllowlist"),
        blockedByAgentFilter = obj.boolean("blockedByAgentFilter"),
        bundled = obj.boolean("bundled"),
        missing =
          GatewaySkillRequirements(
            programs = missing.names("bins"),
            anyPrograms = missing.names("anyBins"),
            environment = missing.names("env"),
            settings = missing.names("config"),
            platforms = missing.names("os"),
          ),
        clawHubSlug =
          clawHub.nonBlankString("slug"),
        clawHubValid = clawHub.boolean("valid"),
        clawHubRequestedReference =
          clawHub.nonBlankString("requestedReference"),
        clawHubOwnerHandle =
          clawHub.nonBlankString("ownerHandle"),
        clawHubInstalledVersion =
          clawHub.nonBlankString("installedVersion"),
      )
    }

private fun JsonObject?.names(key: String): List<String> =
  (this?.get(key) as? JsonArray)
    ?.mapNotNull { it.asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty) }
    .orEmpty()

internal fun skillsStatusParams(agentId: String?): String =
  buildJsonObject {
    agentId?.trim()?.takeIf(String::isNotEmpty)?.let { put("agentId", JsonPrimitive(it)) }
  }.toString()

/** Reads the host system from the Gateway's own presence row; phones and nodes never stand in for it. */
internal fun parseGatewayHostPlatform(presence: JsonArray?): String? =
  presence
    .mapObjects { row -> row.nonBlankString("platform").takeIf { row.nonBlankString("mode") == "gateway" && row.nonBlankString("reason") == "self" } }
    .firstOrNull()
    ?.substringBefore(' ')
    ?.let(::skillPlatformName)

/** Product names for the platform ids skills declare and the Gateway reports. */
internal fun skillPlatformName(platform: String): String =
  when (platform.lowercase()) {
    "darwin", "macos" -> "macOS"
    "linux" -> "Linux"
    "win32", "windows" -> "Windows"
    else -> platform
  }

data class GatewayClawHubSkillSearchState(
  val query: String = "",
  val searching: Boolean = false,
  /** Null until ClawHub answers; an empty list means nothing matched. */
  val results: List<GatewayClawHubSkillSummary>? = null,
  val searchFailed: Boolean = false,
  /** Releases someone reviewed or tried to install, by the reference search returned. */
  val releases: Map<String, GatewayClawHubRelease> = emptyMap(),
  val openReference: String? = null,
) {
  val openRelease: GatewayClawHubRelease?
    get() = openReference?.let(releases::get)

  internal fun update(
    reference: String,
    transform: (GatewayClawHubRelease) -> GatewayClawHubRelease,
  ): GatewayClawHubSkillSearchState = releases[reference]?.let { copy(releases = releases + (reference to transform(it))) } ?: this
}

data class GatewayClawHubSkillSummary(
  val slug: String,
  val installRef: String?,
  val installOnly: Boolean?,
  val trustState: String?,
  val displayName: String,
  val summary: String?,
  val version: String?,
  val ownerHandle: String? = null,
) {
  /**
   * Several publishers can share one slug, so the Gateway-supplied reference is what identifies a
   * result, what distinguishes rows, and what install must send back. It names the result's own
   * source, so it is never rebuilt from owner and slug.
   */
  val reference: String
    get() = installRef?.trim()?.takeIf(String::isNotEmpty) ?: slug

  /**
   * Drives the affordance, so no client has to recognize external reference spellings itself.
   * Only an explicit install-only result skips the version review: a Gateway that predates this
   * field omits it, and those results must keep the reviewed-version flow they have always used.
   */
  val canReadDetails: Boolean
    get() = installOnly != true

  val isUnscannedSource: Boolean
    get() = trustState == CLAWHUB_UNSCANNED_TRUST_STATE

  /** An external source has no ClawHub publisher, so its exact reference stands in for one. */
  val publisher: String
    get() =
      when {
        !canReadDetails -> reference
        else -> clawHubPublisher(ownerHandle ?: parseClawHubSkillReference(reference)?.ownerHandle) ?: reference
      }
}

/** One release from review to its recorded outcome. Its page and its Browse row read the same stage. */
data class GatewayClawHubRelease(
  val reference: String,
  val installReference: String,
  val displayName: String,
  val publisher: String,
  val summary: String?,
  /** The exact version shown and sent. Only an external source has none. */
  val version: String?,
  val unscanned: Boolean,
  /** An external source has no details to review and records its reference instead of a version. */
  val installOnly: Boolean,
  /** Skills live in an agent's workspace, so install and readback must name the same agent. */
  val agentId: String?,
  val stage: GatewayClawHubReleaseStage,
)

sealed interface GatewayClawHubReleaseStage {
  data object Loading : GatewayClawHubReleaseStage

  data object LoadFailed : GatewayClawHubReleaseStage

  /** ClawHub no longer offers a version to install. Missing data is not proof of a block. */
  data object Unavailable : GatewayClawHubReleaseStage

  data object Ready : GatewayClawHubReleaseStage

  data object Installing : GatewayClawHubReleaseStage

  data class Installed(
    val auditDetails: String?,
  ) : GatewayClawHubReleaseStage

  data class Blocked(
    val auditDetails: String?,
  ) : GatewayClawHubReleaseStage

  data class Unverified(
    val auditDetails: String?,
  ) : GatewayClawHubReleaseStage

  data class Failed(
    val message: String,
  ) : GatewayClawHubReleaseStage

  /** The request may have been applied. Only a newer installed list can clear this for another try. */
  data object Unknown : GatewayClawHubReleaseStage
}

private fun clawHubPublisher(handle: String?): String? =
  handle
    ?.trim()
    ?.removePrefix("@")
    ?.takeIf(String::isNotEmpty)
    ?.let { "@$it" }

internal fun parseClawHubSearchResults(
  raw: String,
  json: Json,
): List<GatewayClawHubSkillSummary> {
  val root = json.parseToJsonElement(raw) as? JsonObject ?: return emptyList()
  return (root["results"] as? JsonArray)
    .mapObjects { value ->
      val slug = value.nonBlankString("slug") ?: return@mapObjects null
      val displayName = value.nonBlankString("displayName") ?: return@mapObjects null
      GatewayClawHubSkillSummary(
        slug = slug,
        installRef = value.nonBlankString("installRef"),
        installOnly = (value["installOnly"] as? JsonPrimitive)?.booleanOrNull,
        trustState = value.nonBlankString("trustState"),
        displayName = displayName,
        summary = value.nonBlankString("summary"),
        version = value.nonBlankString("version"),
        ownerHandle = value.nonBlankString("ownerHandle"),
      )
    }
}

internal fun GatewayClawHubSkillSummary.toRelease(
  agentId: String?,
  stage: GatewayClawHubReleaseStage,
): GatewayClawHubRelease =
  GatewayClawHubRelease(
    reference = reference,
    installReference = reference,
    displayName = displayName,
    publisher = publisher,
    summary = summary,
    version = version,
    unscanned = isUnscannedSource,
    installOnly = !canReadDetails,
    agentId = agentId,
    stage = stage,
  )

/** Binds the review to the version the detail response selected, never the older one search listed. */
internal fun GatewayClawHubRelease.withDetail(
  raw: String,
  json: Json,
): GatewayClawHubRelease {
  val root = json.parseToJsonElement(raw) as? JsonObject
  val skill = root?.get("skill") as? JsonObject
  val selected = root?.get("selectedRelease") as? JsonObject ?: root?.get("latestVersion") as? JsonObject
  val moderation = root?.get("moderation") as? JsonObject
  val downloadability = root?.get("downloadability") as? JsonObject
  val owner = root?.get("owner") as? JsonObject
  val ownerHandle = owner.nonBlankString("handle")
  val canonical = canonicalClawHubSkillReference(slug = skill.nonBlankString("slug") ?: installReference, ownerHandle = ownerHandle)
  val reviewed =
    copy(
      installReference = canonical ?: installReference,
      displayName = skill.nonBlankString("displayName") ?: displayName,
      publisher = clawHubPublisher(ownerHandle) ?: owner.nonBlankString("displayName") ?: publisher,
      summary = skill.nonBlankString("summary") ?: summary,
      version = selected.nonBlankString("version") ?: version,
    )
  return reviewed.copy(
    stage =
      when {
        moderation.boolean("isMalwareBlocked") -> GatewayClawHubReleaseStage.Blocked(moderation.nonBlankString("summary"))
        canonical == null || reviewed.version == null || downloadability.nonBlankString("status") == "unavailable" -> GatewayClawHubReleaseStage.Unavailable
        else -> GatewayClawHubReleaseStage.Ready
      },
  )
}

internal fun clawHubRejectionStage(error: ErrorShape): GatewayClawHubReleaseStage {
  val audit =
    error.details
      ?.clawhubWarning
      ?.trim()
      ?.takeIf(String::isNotEmpty)
  return when (error.details?.clawhubTrustCode) {
    CLAWHUB_DOWNLOAD_BLOCKED -> GatewayClawHubReleaseStage.Blocked(audit)
    CLAWHUB_SECURITY_UNAVAILABLE -> GatewayClawHubReleaseStage.Unverified(audit)
    else -> GatewayClawHubReleaseStage.Failed(listOfNotNull(error.message.trim().takeIf(String::isNotEmpty), audit).joinToString("\n\n"))
  }
}

internal fun clawHubSearchParams(query: String): String =
  buildJsonObject {
    query.trim().takeIf(String::isNotEmpty)?.let { put("query", JsonPrimitive(it)) }
    put("limit", JsonPrimitive(25))
  }.toString()

internal fun clawHubDetailParams(slug: String): String = buildJsonObject { put("slug", JsonPrimitive(slug)) }.toString()

internal fun clawHubInstallParams(
  slug: String,
  version: String?,
  agentId: String?,
): String =
  buildJsonObject {
    agentId?.trim()?.takeIf(String::isNotEmpty)?.let { put("agentId", JsonPrimitive(it)) }
    put("source", JsonPrimitive("clawhub"))
    put("slug", JsonPrimitive(slug))
    version?.trim()?.takeIf(String::isNotEmpty)?.let { put("version", JsonPrimitive(it)) }
    put("timeoutMs", JsonPrimitive(120_000))
  }.toString()

internal fun skillEnabledParams(
  skillKey: String,
  enabled: Boolean,
): String =
  buildJsonObject {
    put("skillKey", JsonPrimitive(skillKey))
    put("enabled", JsonPrimitive(enabled))
  }.toString()

/**
 * Finds the installed copy of one release. The Gateway records an external source by its exact
 * reference; a registry skill needs the same publisher, slug and version, so a namesake never counts.
 */
internal fun List<GatewaySkillSummary>.clawHubInstall(
  reference: String,
  version: String?,
): GatewaySkillSummary? {
  val requested = reference.trim().takeIf(String::isNotEmpty) ?: return null
  firstOrNull { it.clawHubValid && it.clawHubRequestedReference == requested }
    ?.takeIf { version == null || it.clawHubInstalledVersion == null || it.clawHubInstalledVersion == version }
    ?.let { return it }
  val parsed = parseClawHubSkillReference(requested) ?: return null
  return firstOrNull { it.matchesClawHubReference(parsed) && (version == null || it.clawHubInstalledVersion == version) }
}

private data class ClawHubSkillReference(
  val slug: String,
  val ownerHandle: String?,
)

private fun parseClawHubSkillReference(rawValue: String): ClawHubSkillReference? {
  val value = rawValue.trim()
  if (value.isEmpty()) return null
  if (!value.startsWith("@")) return ClawHubSkillReference(value, null)
  val parts = value.drop(1).split("/")
  if (parts.size != 2 || parts.any(String::isEmpty)) return null
  return ClawHubSkillReference(slug = parts[1], ownerHandle = parts[0].lowercase())
}

private fun canonicalClawHubSkillReference(
  slug: String,
  ownerHandle: String?,
): String? {
  val reference = parseClawHubSkillReference(slug) ?: return null
  val owner = ownerHandle?.trim()?.takeIf(String::isNotEmpty)?.lowercase() ?: reference.ownerHandle
  return owner?.let { "@$it/${reference.slug}" } ?: reference.slug
}

private fun GatewaySkillSummary.matchesClawHubReference(reference: ClawHubSkillReference): Boolean {
  if (!clawHubValid) return false
  val installedReference = clawHubSlug?.let(::parseClawHubSkillReference) ?: return false
  if (!installedReference.slug.equals(reference.slug, ignoreCase = true)) return false
  val requestedOwner = reference.ownerHandle ?: return true
  val installedOwner = installedReference.ownerHandle ?: clawHubOwnerHandle
  return installedOwner?.equals(requestedOwner, ignoreCase = true) == true
}
