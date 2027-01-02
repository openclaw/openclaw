package ai.openclaw.app.node

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.GatewayCredentials
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.CHAT_HISTORY_KNOWN_MESSAGES_CAPABILITY
import ai.openclaw.app.chat.PERSONAL_SESSION_PINS_CAPABILITY
import ai.openclaw.app.gateway.GatewayClientInfo
import ai.openclaw.app.gateway.GatewayConnectOptions
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayTlsParams
import ai.openclaw.app.gateway.isLocalCleartextGatewayHost
import ai.openclaw.app.gateway.isLoopbackGatewayHost
import android.os.Build

/**
 * Builds gateway connect metadata from current Android permissions, settings, and device identity.
 */
class ConnectionManager internal constructor(
  private val prefs: SecurePrefs,
  private val advertisedCapabilities: () -> List<String>,
  private val advertisedCommands: () -> List<String>,
  private val inlineWidgetsAvailable: () -> Boolean,
  private val permissionSnapshot: () -> AndroidPermissionSnapshot,
  private val manualTls: (GatewayEndpoint) -> Boolean,
  private val credentials: (String) -> GatewayCredentials = prefs::loadGatewayCredentials,
) {
  companion object {
    internal val legacyOperatorScopes: List<String> =
      listOf(
        "operator.approvals",
        "operator.read",
        "operator.write",
      )

    internal val nativeClientOperatorScopes: List<String> =
      listOf(
        // admin matches iOS fresh token/password connects and is required for
        // sessions.patch (model switching); stored tokens keep their granted scopes.
        "operator.admin",
        "operator.approvals",
        "operator.questions",
        "operator.read",
        "operator.talk.secrets",
        "operator.write",
      )

    internal const val AGENT_KIND_CLIENT_CAPABILITY = "agent-kind"
    internal const val INLINE_WIDGETS_CLIENT_CAPABILITY = "inline-widgets"
    internal const val USAGE_REFRESHING_CLIENT_CAPABILITY = "usage-refreshing"
    internal const val MODEL_SELECTION_POLICY_CLIENT_CAPABILITY = "model-selection-policy"

    internal fun operatorScopesForStoredDeviceToken(storedScopes: List<String>): List<String> {
      val normalized =
        storedScopes
          .map { it.trim() }
          .filter { it.isNotEmpty() }
          .distinct()
      return normalized.ifEmpty { legacyOperatorScopes }
    }

    /**
     * Decide whether a discovered/manual endpoint must use pinned TLS or can stay local cleartext.
     */
    internal fun resolveTlsParamsForEndpoint(
      endpoint: GatewayEndpoint,
      storedFingerprint: String?,
      manualTlsEnabled: Boolean,
    ): GatewayTlsParams? {
      val stableId = endpoint.stableId
      val stored = storedFingerprint?.trim().takeIf { !it.isNullOrEmpty() }
      val isManual = stableId.startsWith("manual|")
      val cleartextAllowedHost =
        if (isManual) {
          isLocalCleartextGatewayHost(endpoint.host)
        } else {
          isLoopbackGatewayHost(endpoint.host)
        }

      if (isManual) {
        // Manual remote hosts default to TLS; only local manual hosts may honor the cleartext toggle.
        if (!manualTlsEnabled && cleartextAllowedHost) return null
      } else {
        val hinted = endpoint.tlsEnabled || !endpoint.tlsFingerprintSha256.isNullOrBlank()
        if (stored == null && !hinted && cleartextAllowedHost) return null
      }

      // TXT may require TLS, but only a stored pin is authoritative.
      return GatewayTlsParams(
        expectedFingerprint = stored,
      )
    }
  }

  fun buildPermissions(): Map<String, Boolean> = permissionSnapshot().gatewayPermissions()

  /**
   * Debug Android builds advertise a dev version so gateway logs do not look like release clients.
   */
  fun resolvedVersionName(): String {
    val versionName = BuildConfig.VERSION_NAME.trim().ifEmpty { "dev" }
    return if (BuildConfig.DEBUG && !versionName.contains("dev", ignoreCase = true)) {
      "$versionName-dev"
    } else {
      versionName
    }
  }

  fun buildUserAgent(): String {
    val version = resolvedVersionName()
    val release =
      Build.VERSION.RELEASE
        ?.trim()
        .orEmpty()
    val releaseLabel = if (release.isEmpty()) "unknown" else release
    return "OpenClawAndroid/$version (Android $releaseLabel; SDK ${Build.VERSION.SDK_INT})"
  }

  /** Client identity block shared by node and operator gateway sessions. */
  fun buildClientInfo(clientMode: String): GatewayClientInfo =
    GatewayClientInfo(
      id = "openclaw-android",
      displayName = prefs.displayName.value,
      version = resolvedVersionName(),
      platform = "android",
      mode = clientMode,
      instanceId = prefs.instanceId.value,
      deviceFamily = "Android",
      modelIdentifier = listOfNotNull(Build.MANUFACTURER, Build.MODEL).joinToString(" ").trim().ifEmpty { null },
    )

  fun buildNodeConnectOptions(): GatewayConnectOptions =
    GatewayConnectOptions(
      role = "node",
      scopes = emptyList(),
      caps = advertisedCapabilities(),
      commands = advertisedCommands(),
      permissions = buildPermissions(),
      client = buildClientInfo(clientMode = "node"),
      userAgent = buildUserAgent(),
    )

  fun buildOperatorConnectOptions(
    scopes: List<String> = nativeClientOperatorScopes,
  ): GatewayConnectOptions =
    GatewayConnectOptions(
      role = "operator",
      scopes = scopes,
      caps =
        buildList {
          add("ui-desktop-commands")
          add(AGENT_KIND_CLIENT_CAPABILITY)
          if (inlineWidgetsAvailable()) add(INLINE_WIDGETS_CLIENT_CAPABILITY)
          add(USAGE_REFRESHING_CLIENT_CAPABILITY)
          add(MODEL_SELECTION_POLICY_CLIENT_CAPABILITY)
          add("presence-deltas")
          add("session-scoped-stream-deltas")
          add("session-row-deltas")
          add("health-summary")
          add("question-form-message")
          add("session-event-field-refs")
          add(PERSONAL_SESSION_PINS_CAPABILITY)
          add(CHAT_HISTORY_KNOWN_MESSAGES_CAPABILITY)
        },
      commands = emptyList(),
      permissions = emptyMap(),
      client = buildClientInfo(clientMode = "ui"),
      userAgent = buildUserAgent(),
    )

  fun resolveTlsParams(endpoint: GatewayEndpoint): GatewayTlsParams? {
    val setup = credentials(endpoint.stableId).setupTlsFingerprint
    val expected = setup ?: prefs.loadGatewayTlsFingerprint(endpoint.stableId)
    val tls =
      if (prefs.hasGatewayProxyCredentials(endpoint.stableId)) {
        GatewayTlsParams(expectedFingerprint = expected, requireSystemTrust = true)
      } else {
        resolveTlsParamsForEndpoint(endpoint, storedFingerprint = expected, manualTlsEnabled = manualTls(endpoint))
      }
    return if (setup != null) tls?.copy(expectedFromSetupCode = true) else tls
  }
}
