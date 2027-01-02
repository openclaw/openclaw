@file:Suppress("DEPRECATION")

package ai.openclaw.app

import ai.openclaw.app.chat.ChatDisplayOptions
import ai.openclaw.app.chat.ChatEndPullDestination
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.gateway.GatewayBasicProxyAuthorization
import ai.openclaw.app.gateway.GatewayBootstrapHandoff
import ai.openclaw.app.gateway.GatewayCustomHeaders
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayIngressAuthorization
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxyPrincipal
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRegistryStore
import ai.openclaw.app.gateway.GatewayStoreMigration
import ai.openclaw.app.gateway.StoredGatewayProxyCredentials
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gateway.hasGatewayDeviceTokens
import ai.openclaw.app.node.parseHexColorArgb
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.VoiceWakePreferences
import android.app.UiModeManager
import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

data class AppearancePreferenceScope(
  val gatewayStableId: String,
  val profileId: String?,
) {
  init {
    require(gatewayStableId.isNotBlank())
    require(profileId == null || profileId.isNotBlank())
  }
}

@Serializable
internal data class PendingAppearancePreference(
  val gatewayStableId: String? = null,
  val profileId: String? = null,
  val key: String,
  val value: String? = null,
  /** The synced value this edit replaces; unknown for edits queued by an earlier release. */
  val previous: String? = null,
  val previousKnown: Boolean = false,
)

@Serializable
data class GatewayCredentials(
  val token: String? = null,
  val bootstrapToken: String? = null,
  val password: String? = null,
  val setupTlsFingerprint: String? = null,
) {
  internal fun normalized(): GatewayCredentials =
    copy(
      token = token?.trim()?.takeIf { it.isNotEmpty() },
      bootstrapToken = bootstrapToken?.trim()?.takeIf { it.isNotEmpty() },
      password = password?.trim()?.takeIf { it.isNotEmpty() },
      setupTlsFingerprint = setupTlsFingerprint?.trim()?.takeIf { it.isNotEmpty() },
    )
}

internal val defaultSidebarPages = listOf("threads", "automations", "usage")
private val previousSidebarPages = listOf("threads", "skills", "work")
private val previousSidebarOrder = previousSidebarPages + listOf("agents", "automations", "usage", "terminal", "desktop")

class SecurePrefs(
  context: Context,
  private val securePrefsOverride: SharedPreferences? = null,
) {
  private val gatewayCredentialLock = Any()
  private val gatewayCredentialRevisions = mutableMapOf<String, Long>()

  companion object {
    private const val noBrowserProfilesKey = "gateway.noBrowserProfiles"
    private const val displayNameKey = "node.displayName"
    private const val locationModeKey = "location.enabledMode"
    private const val plainPrefsName = "openclaw.node"
    private const val securePrefsName = "openclaw.node.secure"
    private const val notificationsForwardingEnabledKey = "notifications.forwarding.enabled"
    private const val defaultNotificationForwardingEnabled = false
    private const val notificationsForwardingModeKey = "notifications.forwarding.mode"
    private const val notificationsForwardingPackagesKey = "notifications.forwarding.packages"
    private const val notificationsForwardingQuietHoursEnabledKey =
      "notifications.forwarding.quietHoursEnabled"
    private const val notificationsForwardingQuietStartKey = "notifications.forwarding.quietStart"
    private const val notificationsForwardingQuietEndKey = "notifications.forwarding.quietEnd"
    private const val notificationsForwardingMaxEventsPerMinuteKey =
      "notifications.forwarding.maxEventsPerMinute"
    private const val notificationsForwardingSessionKeyPrefix = "notifications.forwarding.sessionKey"
    private const val installedAppsSharingEnabledKey = "device.apps.sharing.enabled"
    private const val installedAppsDisclosureConsentVersionKey =
      "device.apps.prominentDisclosure.consentVersion"
    private const val currentInstalledAppsDisclosureConsentVersion = 1
    private const val accessibilityControlEnabledKey = "mobileUi.accessibilityControl.enabled"
    private const val cameraEnabledKey = "camera.enabled"
    private const val preferredCameraFacingKey = "camera.preferredFacing"
    private const val voiceMicEnabledKey = "voice.micEnabled"
    private const val preferredAudioInputDeviceKey = "voice.preferredAudioInputDevice"
    private const val voiceWakeEnabledKey = "voiceWake.enabled"
    private const val voiceWakeWordsKey = "voiceWake.triggerWords"
    private const val appearanceTextScaleKey = "appearance.textScale"
    private const val appearanceThemeModeKey = "appearance.themeMode"
    private const val appearanceThemeFamilyKey = "appearance.themeFamily"
    private const val appearanceAccentArgbKey = "appearance.accentArgb"
    private const val gatewayAccentArgbKey = "appearance.gatewayAccentArgb"
    private const val gatewayAccentOwnerKey = "appearance.gatewayAccentOwner"
    private const val appearancePendingPreferencesKey = "appearance.pendingPreferences"
    private const val appearanceLocalOnlyKeysKey = "appearance.localOnlyKeys"
    private const val appearanceSyncMigrationVersionKey = "appearance.syncMigrationVersion"
    private const val currentAppearanceSyncMigrationVersion = 1
    private const val chatModelFavoritesKey = "chat.modelFavorites"
    private const val chatModelRecentsKey = "chat.modelRecents"
    private const val hiddenChatPluginResultsKey = "chat.hiddenPluginResults"
    private const val sessionCustomGroupsKey = "sessions.customGroups"
    private const val hiddenChatPullRequestsKey = "chat.hiddenPullRequests"
    private const val sidebarPageOrderKey = "sidebar.pageOrder"
    private const val sidebarVisiblePagesKey = "sidebar.visiblePages"
    private val appearanceSyncKeys = setOf("ui.theme", "ui.themeMode", "ui.accent")
    private const val maxChatModelRecents = 5
    private const val gatewayCustomHeadersKeyPrefix = "gateway.customHeaders."
  }

  private val appContext = context.applicationContext
  private val json = Json { ignoreUnknownKeys = true }

  // Non-secret UI/runtime preferences stay readable for migration and backup behavior.
  private val plainPrefs: SharedPreferences =
    appContext.getSharedPreferences(plainPrefsName, Context.MODE_PRIVATE)
  private val hadPlainPrefsBeforeInit = plainPrefs.all.isNotEmpty()

  // Gateway credentials and arbitrary secret strings are isolated behind EncryptedSharedPreferences.
  private val masterKey by lazy {
    MasterKey
      .Builder(appContext)
      .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
      .build()
  }
  private val securePrefs: SharedPreferences by lazy {
    securePrefsOverride ?: EncryptedSharedPreferences.create(
      appContext,
      securePrefsName,
      masterKey,
      EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
      EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )
  }

  val instanceId: StateFlow<String> = MutableStateFlow(loadOrCreateInstanceId())

  // Lazy so plain-preference reads never touch the encrypted store (Robolectric
  // has no AndroidKeyStore); the one-time legacy migration runs before the first
  // gateway-state read, which is the earliest the registry can be observed.
  val gatewayRegistry: GatewayRegistryStore by lazy {
    GatewayStoreMigration(this).run()
    GatewayRegistryStore(this)
  }

  private val _displayName =
    MutableStateFlow(loadOrMigrateDisplayName(context = context))
  val displayName: StateFlow<String> = _displayName

  private val _cameraEnabled = MutableStateFlow(loadCameraEnabled())
  val cameraEnabled: StateFlow<Boolean> = _cameraEnabled

  private val _locationMode = MutableStateFlow(loadLocationMode())
  val locationMode: StateFlow<LocationMode> = _locationMode

  private val _locationPreciseEnabled =
    MutableStateFlow(plainPrefs.getBoolean("location.preciseEnabled", true))
  val locationPreciseEnabled: StateFlow<Boolean> = _locationPreciseEnabled

  private val _preventSleep = MutableStateFlow(plainPrefs.getBoolean("screen.preventSleep", true))
  val preventSleep: StateFlow<Boolean> = _preventSleep

  private val _manualHost =
    MutableStateFlow(plainPrefs.getString("gateway.manual.host", "") ?: "")
  val manualHost: StateFlow<String> = _manualHost

  private val _manualPort =
    MutableStateFlow(plainPrefs.getInt("gateway.manual.port", 18789))
  val manualPort: StateFlow<Int> = _manualPort

  private val _manualTls =
    MutableStateFlow(plainPrefs.getBoolean("gateway.manual.tls", true))
  val manualTls: StateFlow<Boolean> = _manualTls

  private val _onboardingCompleted =
    MutableStateFlow(plainPrefs.getBoolean("onboarding.completed", false))
  val onboardingCompleted: StateFlow<Boolean> = _onboardingCompleted

  private val _lastDiscoveredStableId =
    MutableStateFlow(
      plainPrefs.getString("gateway.lastDiscoveredStableID", "") ?: "",
    )
  val lastDiscoveredStableId: StateFlow<String> = _lastDiscoveredStableId

  private val _installedAppsSharingEnabled =
    MutableStateFlow(loadInstalledAppsSharingEnabled())
  val installedAppsSharingEnabled: StateFlow<Boolean> = _installedAppsSharingEnabled

  private val _accessibilityControlEnabled =
    MutableStateFlow(plainPrefs.getBoolean(accessibilityControlEnabledKey, false))
  val accessibilityControlEnabled: StateFlow<Boolean> = _accessibilityControlEnabled

  private val _notificationForwardingEnabled =
    MutableStateFlow(plainPrefs.getBoolean(notificationsForwardingEnabledKey, defaultNotificationForwardingEnabled))
  val notificationForwardingEnabled: StateFlow<Boolean> = _notificationForwardingEnabled

  private val _notificationForwardingMode =
    MutableStateFlow(
      NotificationPackageFilterMode.fromRawValue(
        plainPrefs.getString(notificationsForwardingModeKey, null),
      ),
    )
  val notificationForwardingMode: StateFlow<NotificationPackageFilterMode> = _notificationForwardingMode

  private val _notificationForwardingPackages = MutableStateFlow(loadNotificationForwardingPackages())
  val notificationForwardingPackages: StateFlow<Set<String>> = _notificationForwardingPackages

  private val storedQuietStart =
    normalizeLocalHourMinute(plainPrefs.getString(notificationsForwardingQuietStartKey, "22:00").orEmpty())
  private val storedQuietEnd =
    normalizeLocalHourMinute(plainPrefs.getString(notificationsForwardingQuietEndKey, "07:00").orEmpty())
  private val storedQuietHoursEnabled =
    plainPrefs.getBoolean(notificationsForwardingQuietHoursEnabledKey, false) &&
      storedQuietStart != null && storedQuietEnd != null

  private val _notificationForwardingQuietHoursEnabled =
    MutableStateFlow(storedQuietHoursEnabled)
  val notificationForwardingQuietHoursEnabled: StateFlow<Boolean> = _notificationForwardingQuietHoursEnabled

  private val _notificationForwardingQuietStart = MutableStateFlow(storedQuietStart ?: "22:00")
  val notificationForwardingQuietStart: StateFlow<String> = _notificationForwardingQuietStart

  private val _notificationForwardingQuietEnd = MutableStateFlow(storedQuietEnd ?: "07:00")
  val notificationForwardingQuietEnd: StateFlow<String> = _notificationForwardingQuietEnd

  private val _notificationForwardingMaxEventsPerMinute =
    MutableStateFlow(plainPrefs.getInt(notificationsForwardingMaxEventsPerMinuteKey, 20).coerceAtLeast(1))
  val notificationForwardingMaxEventsPerMinute: StateFlow<Int> = _notificationForwardingMaxEventsPerMinute

  private val _voiceMicEnabled = MutableStateFlow(plainPrefs.getBoolean(voiceMicEnabledKey, false))
  val voiceMicEnabled: StateFlow<Boolean> = _voiceMicEnabled

  private val _voiceWakeEnabled = MutableStateFlow(plainPrefs.getBoolean(voiceWakeEnabledKey, false))
  val voiceWakeEnabled: StateFlow<Boolean> = _voiceWakeEnabled

  private val _voiceWakeWords = MutableStateFlow(loadVoiceWakeWords())
  val voiceWakeWords: StateFlow<List<String>> = _voiceWakeWords

  private val _chatTaskProgressVisible = MutableStateFlow(plainPrefs.getBoolean("chat.taskProgress.visible", true))
  val chatTaskProgressVisible: StateFlow<Boolean> = _chatTaskProgressVisible

  private val _speakerEnabled = MutableStateFlow(plainPrefs.getBoolean("voice.speakerEnabled", true))

  private val mutableChatDisplayOptions =
    MutableStateFlow(
      ChatDisplayOptions(
        showToolCalls = plainPrefs.getBoolean(chatDisplayKey(ChatDisplayPreference.ToolCalls), true),
        keepCommentary = plainPrefs.getBoolean(chatDisplayKey(ChatDisplayPreference.Commentary), true),
      ),
    )
  internal val chatDisplayOptions: StateFlow<ChatDisplayOptions> = mutableChatDisplayOptions

  private val _chatWrapCodeLines = MutableStateFlow(plainPrefs.getBoolean("chat.wrapCodeLines", true))
  val chatWrapCodeLines: StateFlow<Boolean> = _chatWrapCodeLines

  private val _chatEndPullEnabled = MutableStateFlow(plainPrefs.getBoolean("chat.endPull.enabled", false))
  val chatEndPullEnabled: StateFlow<Boolean> = _chatEndPullEnabled

  private val _chatEndPullDestination = MutableStateFlow(ChatEndPullDestination.fromRawValue(plainPrefs.getString("chat.endPull.destination", null)))
  val chatEndPullDestination: StateFlow<ChatEndPullDestination> = _chatEndPullDestination

  private val _chatFollowUpMode = MutableStateFlow(ChatFollowUpMode.fromRawValue(plainPrefs.getString("chat.followUpMode", null)))
  val chatFollowUpMode: StateFlow<ChatFollowUpMode> = _chatFollowUpMode
  val speakerEnabled: StateFlow<Boolean> = _speakerEnabled
  private val talkChimes = TalkChime.entries.associateWith { MutableStateFlow(plainPrefs.getBoolean(it.key, true)) }

  internal fun talkChimeEnabled(cue: TalkChime): StateFlow<Boolean> = talkChimes.getValue(cue)

  internal fun setTalkChimeEnabled(
    cue: TalkChime,
    enabled: Boolean,
  ) = talkChimes.getValue(cue).persistBoolean(cue.key, enabled)

  private val _preferredCameraFacing =
    MutableStateFlow(plainPrefs.getString(preferredCameraFacingKey, null).takeIf { it == "back" } ?: "front")
  val preferredCameraFacing: StateFlow<String> = _preferredCameraFacing

  private val _preferredAudioInputDevice =
    MutableStateFlow(plainPrefs.getString(preferredAudioInputDeviceKey, null)?.takeIf(String::isNotBlank))
  val preferredAudioInputDevice: StateFlow<String?> = _preferredAudioInputDevice

  private val _appearanceTextScale =
    MutableStateFlow(AppearanceTextScale.fromPercent(plainPrefs.all[appearanceTextScaleKey] as? Int))
  val appearanceTextScale: StateFlow<AppearanceTextScale> = _appearanceTextScale

  private val _appearanceThemeMode =
    MutableStateFlow(AppearanceThemeMode.fromRawValue(plainPrefs.getString(appearanceThemeModeKey, null)))
  val appearanceThemeMode: StateFlow<AppearanceThemeMode> = _appearanceThemeMode

  private val _appearanceThemeFamily =
    MutableStateFlow(AppearanceThemeFamily.fromRawValue(plainPrefs.getString(appearanceThemeFamilyKey, null)))
  val appearanceThemeFamily: StateFlow<AppearanceThemeFamily> = _appearanceThemeFamily

  private val _appearanceAccentArgb = MutableStateFlow(plainPrefs.takeIf { it.contains(appearanceAccentArgbKey) }?.getLong(appearanceAccentArgbKey, 0L))
  val appearanceAccentArgb: StateFlow<Long?> = _appearanceAccentArgb

  private val _gatewayAccentArgb by lazy {
    MutableStateFlow(if (plainPrefs.contains(gatewayAccentOwnerKey)) savedGatewayAccent(gatewayRegistry.activeStableId.value) else null)
  }
  val gatewayAccentArgb: StateFlow<Long?> get() = _gatewayAccentArgb
  private var pendingAppearancePreferences: List<PendingAppearancePreference> = loadPendingAppearancePreferences()
  private var localOnlyAppearancePreferenceKeys: Set<String> = loadLocalOnlyAppearancePreferenceKeys()
  private val appearancePreferenceRevisions = appearanceSyncKeys.associateWith { 0L }.toMutableMap()

  init {
    migrateAppearancePreferenceSyncState()
    syncApplicationNightMode(_appearanceThemeMode.value)
  }

  private val mutableAppearanceSyncRecord = MutableStateFlow(appearanceSyncRecord(fromGateway = false))
  internal val appearanceSyncRecord: StateFlow<AppearanceSyncRecord> = mutableAppearanceSyncRecord

  private val _modelFavorites = MutableStateFlow(loadStringList(chatModelFavoritesKey))
  val modelFavorites: StateFlow<List<String>> = _modelFavorites

  private val _modelRecents = MutableStateFlow(loadStringList(chatModelRecentsKey))
  val modelRecents: StateFlow<List<String>> = _modelRecents

  private val _hiddenChatPluginResults = MutableStateFlow(loadStringList(hiddenChatPluginResultsKey))
  val hiddenChatPluginResults: StateFlow<List<String>> = _hiddenChatPluginResults

  // Custom session group names the user created locally; assigned groups also
  // persist server-side via the session category field (mirrors web localStorage).
  private val _sessionCustomGroups = MutableStateFlow(loadStringList(sessionCustomGroupsKey))
  val sessionCustomGroups: StateFlow<List<String>> = _sessionCustomGroups

  private val hiddenChatPullRequestState = MutableStateFlow(loadStringList(hiddenChatPullRequestsKey))
  internal val hiddenChatPullRequests: StateFlow<List<String>> = hiddenChatPullRequestState

  private val _sidebarPages = MutableStateFlow(loadSidebarPages())
  val sidebarPages: StateFlow<List<String>> = _sidebarPages

  fun setLastDiscoveredStableId(value: String) = _lastDiscoveredStableId.persistString("gateway.lastDiscoveredStableID", value.trim())

  fun setDisplayName(value: String) = _displayName.persistString(displayNameKey, value.trim())

  fun setCameraEnabled(value: Boolean) = _cameraEnabled.persistBoolean(cameraEnabledKey, value)

  fun setLocationMode(mode: LocationMode) = _locationMode.persist(mode) { putString(locationModeKey, mode.rawValue) }

  fun setLocationPreciseEnabled(value: Boolean) = _locationPreciseEnabled.persistBoolean("location.preciseEnabled", value)

  fun setPreventSleep(value: Boolean) = _preventSleep.persistBoolean("screen.preventSleep", value)

  fun setManualEnabled(value: Boolean) = plainPrefs.edit { putBoolean("gateway.manual.enabled", value) }

  fun setManualHost(value: String) = _manualHost.persistString("gateway.manual.host", value.trim())

  fun setManualPort(value: Int) = _manualPort.persist(value) { putInt("gateway.manual.port", value) }

  fun setManualTls(value: Boolean) = _manualTls.persistBoolean("gateway.manual.tls", value)

  fun setOnboardingCompleted(value: Boolean) = _onboardingCompleted.persistBoolean("onboarding.completed", value)

  fun grantInstalledAppsDisclosureConsent() =
    _installedAppsSharingEnabled.persist(true) {
      putBoolean(installedAppsSharingEnabledKey, true)
      putInt(installedAppsDisclosureConsentVersionKey, currentInstalledAppsDisclosureConsentVersion)
    }

  fun revokeInstalledAppsDisclosureConsent() =
    _installedAppsSharingEnabled.persist(false) {
      putBoolean(installedAppsSharingEnabledKey, false)
      remove(installedAppsDisclosureConsentVersionKey)
    }

  fun setAccessibilityControlEnabled(value: Boolean) = _accessibilityControlEnabled.persistBoolean(accessibilityControlEnabledKey, value)

  private fun loadInstalledAppsSharingEnabled(): Boolean {
    val enabled = plainPrefs.getBoolean(installedAppsSharingEnabledKey, false)
    val consentVersion = plainPrefs.getInt(installedAppsDisclosureConsentVersionKey, 0)
    if (enabled && consentVersion == currentInstalledAppsDisclosureConsentVersion) return true

    // A shipped opt-in without this disclosure version cannot authorize package-inventory access.
    // Canonicalize both keys so every later enable starts with fresh affirmative consent.
    if (enabled || consentVersion != 0) {
      plainPrefs.edit {
        putBoolean(installedAppsSharingEnabledKey, false)
        remove(installedAppsDisclosureConsentVersionKey)
      }
    }
    return false
  }

  internal fun getNotificationForwardingPolicy(appPackageName: String): NotificationForwardingPolicy {
    val modeRaw = plainPrefs.getString(notificationsForwardingModeKey, null)
    val mode = NotificationPackageFilterMode.fromRawValue(modeRaw)

    val configuredPackages = loadNotificationForwardingPackages()
    val normalizedAppPackage = appPackageName.trim()
    // Always block OpenClaw's own notifications in blocklist mode to prevent forwarding loops.
    val defaultBlockedPackages =
      if (normalizedAppPackage.isNotEmpty()) setOf(normalizedAppPackage) else emptySet()

    val packages =
      when (mode) {
        NotificationPackageFilterMode.Allowlist -> configuredPackages
        NotificationPackageFilterMode.Blocklist -> configuredPackages + defaultBlockedPackages
      }

    val maxEvents = plainPrefs.getInt(notificationsForwardingMaxEventsPerMinuteKey, 20)
    val quietStart =
      normalizeLocalHourMinute(plainPrefs.getString(notificationsForwardingQuietStartKey, "22:00").orEmpty())
    val quietEnd =
      normalizeLocalHourMinute(plainPrefs.getString(notificationsForwardingQuietEndKey, "07:00").orEmpty())
    // NotificationListenerService owns a separate SecurePrefs facade, so resolve the persisted
    // pointer per event rather than trusting that facade's process-local registry flow.
    val sessionKey = loadNotificationForwardingSessionKey(gatewayRegistry.storedActiveStableId())

    val quietHoursEnabled =
      plainPrefs.getBoolean(notificationsForwardingQuietHoursEnabledKey, false) &&
        quietStart != null && quietEnd != null

    return NotificationForwardingPolicy(
      enabled = plainPrefs.getBoolean(notificationsForwardingEnabledKey, defaultNotificationForwardingEnabled),
      mode = mode,
      packages = packages,
      quietHoursEnabled = quietHoursEnabled,
      quietStart = quietStart ?: "22:00",
      quietEnd = quietEnd ?: "07:00",
      maxEventsPerMinute = maxEvents.coerceAtLeast(1),
      sessionKey = sessionKey,
      selfPackageName = normalizedAppPackage,
    )
  }

  internal fun setNotificationForwardingEnabled(value: Boolean) = _notificationForwardingEnabled.persistBoolean(notificationsForwardingEnabledKey, value)

  internal fun setNotificationForwardingMode(mode: NotificationPackageFilterMode) = _notificationForwardingMode.persist(mode) { putString(notificationsForwardingModeKey, mode.rawValue) }

  internal fun setNotificationForwardingPackages(packages: List<String>) {
    val sanitized =
      packages
        .asSequence()
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .distinct()
        .sorted()
        .toList()
    persistStringList(notificationsForwardingPackagesKey, sanitized)
    _notificationForwardingPackages.value = sanitized.toSet()
  }

  internal fun setNotificationForwardingQuietHours(
    enabled: Boolean,
    start: String,
    end: String,
  ): Boolean {
    if (!enabled) {
      _notificationForwardingQuietHoursEnabled.persistBoolean(notificationsForwardingQuietHoursEnabledKey, false)
      return true
    }
    val normalizedStart = normalizeLocalHourMinute(start) ?: return false
    val normalizedEnd = normalizeLocalHourMinute(end) ?: return false
    plainPrefs.edit {
      putBoolean(notificationsForwardingQuietHoursEnabledKey, enabled)
      putString(notificationsForwardingQuietStartKey, normalizedStart)
      putString(notificationsForwardingQuietEndKey, normalizedEnd)
    }
    _notificationForwardingQuietHoursEnabled.value = enabled
    _notificationForwardingQuietStart.value = normalizedStart
    _notificationForwardingQuietEnd.value = normalizedEnd
    return true
  }

  internal fun notificationForwardingSessionKey(): String? = loadNotificationForwardingSessionKey(gatewayRegistry.activeStableId.value)

  internal fun setNotificationForwardingSessionKey(value: String?) {
    val stableId = gatewayRegistry.activeStableId.value ?: return
    val normalized = value?.trim()?.takeIf { it.isNotEmpty() }
    plainPrefs.edit {
      putString(notificationForwardingSessionKeyKey(stableId), normalized.orEmpty())
    }
  }

  fun loadGatewayCredentials(stableId: String): GatewayCredentials {
    // The lazy migration can write credentials; initialize it before taking the
    // credential lock so concurrent first access cannot invert those locks.
    gatewayRegistry
    return synchronized(gatewayCredentialLock) {
      val raw = securePrefs.getString(gatewayCredentialsKey(stableId), null) ?: return GatewayCredentials()
      return runCatching { json.decodeFromString<GatewayCredentials>(raw).normalized() }.getOrDefault(GatewayCredentials())
    }
  }

  fun saveGatewayCredentials(
    stableId: String,
    credentials: GatewayCredentials,
  ) {
    synchronized(gatewayCredentialLock) {
      val key = gatewayCredentialsKey(stableId)
      gatewayCredentialRevisions[key] = (gatewayCredentialRevisions[key] ?: 0L) + 1L
      securePrefs.edit { putString(key, json.encodeToString(credentials.normalized())) }
    }
  }

  fun saveGatewayCredentials(
    stableId: String,
    token: String? = null,
    bootstrapToken: String? = null,
    password: String? = null,
    setupTlsFingerprint: String? = null,
  ) = saveGatewayCredentials(stableId, GatewayCredentials(token, bootstrapToken, password, setupTlsFingerprint))

  internal fun commitBrowserSession(
    stableId: String,
    profileName: String,
    epoch: String,
    replacement: GatewayCredentials? = null,
    pendingCleanup: Boolean = false,
  ): Boolean =
    synchronized(gatewayProxyLock) {
      if (hasStagedProxyEdit(stableId)) return false
      val updates = mutableMapOf(browserEpochKey(profileName) to epoch, directGatewayKey(stableId) to null)
      if (pendingCleanup) updates[browserCleanupKey(profileName)] = stableId
      commitGatewayLogin(stableId, updates, replacement)
    }

  private fun commitGatewayLogin(
    stableId: String,
    updates: Map<String, String?>,
    replacement: GatewayCredentials?,
  ): Boolean {
    if (replacement == null) return commitSecureStrings(updates)
    return synchronized(gatewayCredentialLock) {
      val key = gatewayCredentialsKey(stableId)
      if (!commitSecureStrings(updates + (key to json.encodeToString(replacement.normalized())))) return false
      gatewayCredentialRevisions[key] = (gatewayCredentialRevisions[key] ?: 0L) + 1L
      true
    }
  }

  internal fun loadBrowserSessionProfiles(): Map<String, String> =
    plainPrefs.all.entries
      .mapNotNull { (key, value) ->
        if (key.startsWith("gateway.browserProfile.") && value is String) {
          key.removePrefix("gateway.browserProfile.") to value
        } else {
          null
        }
      }.toMap()

  internal fun mayHaveBrowserProfiles(): Boolean = !plainPrefs.contains(noBrowserProfilesKey)

  internal fun recordNoBrowserProfiles() = plainPrefs.edit { putString(noBrowserProfilesKey, "checked") }

  internal fun saveBrowserSessionProfile(
    origin: String,
    profileName: String?,
    directGateways: Set<String> = emptySet(),
    pendingSignOut: Boolean = false,
  ): Boolean {
    val key = "gateway.browserProfile.$origin"
    val previous = plainPrefs.getString(key, null)
    if (directGateways.isNotEmpty() && !commitSecureStrings(directGateways.associate { directGatewayKey(it) to "direct" })) return false
    val updates = mutableMapOf(key to profileName)
    if (pendingSignOut || profileName == null) updates["gateway.browserSignOut.$origin"] = if (pendingSignOut) "pending" else null
    if (profileName != null) updates[noBrowserProfilesKey] = null
    if (!commitStrings(plainPrefs, updates)) return false
    if (!previous.isNullOrEmpty() && previous != profileName) removeSecureKeys(listOf(browserEpochKey(previous), browserCleanupKey(previous)))
    return true
  }

  internal fun hasPendingBrowserSignOut(origin: String): Boolean = plainPrefs.contains("gateway.browserSignOut.$origin")

  internal fun finishBrowserSignOut(origin: String): Boolean = commitStrings(plainPrefs, mapOf("gateway.browserSignOut.$origin" to null))

  private fun browserEpochKey(profileName: String): String = "gateway.browserCredentialEpoch.$profileName"

  internal fun loadBrowserCredentialEpoch(profileName: String): String? = securePrefs.getString(browserEpochKey(profileName), null)?.takeIf { it.isNotEmpty() }

  private fun browserCleanupKey(profileName: String): String = "gateway.browserCleanup.$profileName"

  internal fun pendingBrowserCleanup(profileName: String): String? = securePrefs.getString(browserCleanupKey(profileName), null)

  internal fun finishBrowserCleanup(profileName: String) {
    check(commitSecureStrings(mapOf(browserCleanupKey(profileName) to null))) { "Could not finish browser sign-in securely." }
  }

  private fun directGatewayKey(stableId: String): String = "gateway.browserDirect.${stableId.trim()}"

  internal fun usesDirectGatewayLogin(stableId: String): Boolean = securePrefs.getString(directGatewayKey(stableId), null) == "direct"

  internal fun usesBrowserIdentity(
    stableId: String,
    pending: Boolean = false,
  ): Boolean = (pending || !usesDirectGatewayLogin(stableId)) && gatewayProxyPrincipal(stableId) == null

  internal fun hasStagedProxyEdit(stableId: String): Boolean = securePrefs.getString(directGatewayKey(stableId), null) == "pending"

  internal fun stagedProxyEdits(): List<String> =
    securePrefs.all.mapNotNull { (key, value) ->
      if (key.startsWith("gateway.browserDirect.") && value == "pending") key.removePrefix("gateway.browserDirect.") else null
    }

  fun clearGatewayCredentials(stableId: String) {
    synchronized(gatewayCredentialLock) {
      val key = gatewayCredentialsKey(stableId)
      gatewayCredentialRevisions[key] = (gatewayCredentialRevisions[key] ?: 0L) + 1L
      securePrefs.edit { remove(key) }
    }
  }

  internal fun prepareGatewayBootstrapHandoff(
    stableId: String,
    bootstrapToken: String,
    allowStoredTokenRecovery: Boolean,
  ): GatewayBootstrapHandoff {
    gatewayRegistry
    return synchronized(gatewayCredentialLock) {
      val key = gatewayCredentialsKey(stableId)
      val revision = gatewayCredentialRevisions[key]
      val credentials = loadGatewayCredentials(stableId)
      GatewayBootstrapHandoff(allowStoredTokenRecovery) {
        synchronized(gatewayCredentialLock) {
          when {
            gatewayCredentialRevisions[key] != revision -> false
            credentials.bootstrapToken == null -> true
            credentials.bootstrapToken != bootstrapToken.trim() -> false
            else -> commitSecureStrings(mapOf(key to json.encodeToString(loadGatewayCredentials(stableId).copy(bootstrapToken = null))))
          }
        }
      }
    }
  }

  internal fun promoteGatewaySetupTlsFingerprint(
    stableId: String,
    fingerprint: String,
  ) {
    gatewayRegistry
    synchronized(gatewayCredentialLock) {
      val credentials = loadGatewayCredentials(stableId)
      if (credentials.setupTlsFingerprint != fingerprint) return
      plainPrefs.edit(commit = true) { putString("gateway.tls.$stableId", fingerprint) }
      commitSecureStrings(mapOf(gatewayCredentialsKey(stableId) to json.encodeToString(credentials.copy(setupTlsFingerprint = null))))
    }
  }

  private val gatewayProxyLock = Any()
  private val gatewayProxyRevisions = mutableMapOf<String, Long>()

  private fun hasActiveProxyRecord(stableId: String): Boolean = securePrefs.contains(gatewayProxyKey(stableId)) && !hasStagedProxyEdit(stableId)

  fun hasGatewayProxyCredentials(stableId: String): Boolean =
    synchronized(gatewayProxyLock) {
      val record = gatewayProxyRecord(stableId)
      // An unreadable record still counts so connecting surfaces its re-entry error.
      hasActiveProxyRecord(stableId) && (record == null || record.password != null)
    }

  fun loadGatewayProxyCredentials(endpoint: GatewayEndpoint): GatewayProxyCredentials? =
    synchronized(gatewayProxyLock) {
      if (!hasActiveProxyRecord(endpoint.stableId)) return@synchronized null
      val record = gatewayProxyRecord(endpoint.stableId) ?: throw IllegalStateException("Saved proxy login is unavailable. Forget this Gateway and add it again.")
      val password = record.password ?: return@synchronized null
      check(record.version == 1 && record.destination == gatewayProxyDestination(endpoint).toString()) {
        "Saved proxy login does not match this secure Gateway destination. Reconfigure proxy login."
      }
      GatewayProxyCredentials(record.username, password)
    }

  internal fun gatewayProxyPrincipal(stableId: String): GatewayProxyPrincipal? =
    synchronized(gatewayProxyLock) {
      if (!hasActiveProxyRecord(stableId)) return@synchronized null
      val record = gatewayProxyRecord(stableId)
      // Unreadable and mid-Forget bindings fail closed. Otherwise the handshake commits device tokens
      // before markConnected persists asynchronously, so either fact establishes the Gateway.
      val locked =
        record == null ||
          record.forgetPending ||
          gatewayRegistry.entries.value.any { it.stableId == stableId.trim() && it.lastConnectedAtMs > 0L } ||
          hasGatewayDeviceTokens(stableId)
      GatewayProxyPrincipal(record?.username, locked)
    }

  private fun proxySaveDestination(endpoint: GatewayEndpoint): String {
    check(loadGatewayCustomHeaders(endpoint.stableId).keys.none { name -> name.equals("Authorization", ignoreCase = true) }) {
      "Proxy login conflicts with an existing Authorization header."
    }
    return gatewayProxyDestination(endpoint).toString()
  }

  internal fun saveGatewayProxyCredentials(
    endpoint: GatewayEndpoint,
    credentials: GatewayProxyCredentials?,
    stageBrowserExit: Boolean = false,
    replacement: GatewayCredentials? = null,
  ): GatewayProxySaveResult =
    synchronized(gatewayProxyLock) {
      val id = endpoint.stableId
      if (!stageBrowserExit && hasStagedProxyEdit(id)) return@synchronized GatewayProxySaveResult.FAILED
      if (stageBrowserExit && (usesDirectGatewayLogin(id) || hasActiveProxyRecord(id))) return@synchronized GatewayProxySaveResult.ACCOUNT_LOCKED
      if (gatewayProxyPrincipal(id)?.admits(credentials) == false) return@synchronized GatewayProxySaveResult.ACCOUNT_LOCKED
      val record =
        if (credentials != null) {
          val forgetPending = gatewayProxyRecord(id)?.forgetPending == true
          StoredGatewayProxyCredentials(proxySaveDestination(endpoint), credentials.username, credentials.password, forgetPending = forgetPending)
        } else {
          // Remove keeps the account binding so switching accounts still requires Forget Gateway.
          if (stageBrowserExit) null else gatewayProxyAccountBinding(id)
        }
      val saved =
        when {
          stageBrowserExit -> commitGatewayProxyRecord(id, record, mapOf(directGatewayKey(id) to "pending"), replacement)
          record == null && endpoint.tlsEnabled -> commitSecureStrings(mapOf(directGatewayKey(id) to "direct"))
          else -> commitGatewayProxyRecord(id, record)
        }
      if (saved) GatewayProxySaveResult.SAVED else GatewayProxySaveResult.FAILED
    }

  internal fun finishBrowserProxyEdit(
    stableId: String,
    activate: Boolean,
  ): Boolean =
    synchronized(gatewayProxyLock) {
      if (!hasStagedProxyEdit(stableId)) return@synchronized !activate
      val basic = securePrefs.contains(gatewayProxyKey(stableId))
      val selection = mapOf(directGatewayKey(stableId) to if (activate && !basic) "direct" else null)
      if (!activate && basic) commitGatewayProxyRecord(stableId, null, selection) else commitSecureStrings(selection)
    }

  private fun gatewayProxyRecord(stableId: String): StoredGatewayProxyCredentials? =
    securePrefs.getString(gatewayProxyKey(stableId), null)?.let { raw ->
      runCatching { json.decodeFromString<StoredGatewayProxyCredentials>(raw) }.getOrNull()
    }

  private fun gatewayProxyAccountBinding(
    stableId: String,
    forgetPending: Boolean = false,
  ): StoredGatewayProxyCredentials? = gatewayProxyRecord(stableId)?.let { StoredGatewayProxyCredentials(it.destination, it.username, forgetPending = forgetPending || it.forgetPending) }

  private fun commitGatewayProxyRecord(
    stableId: String,
    record: StoredGatewayProxyCredentials?,
    selection: Map<String, String?> = emptyMap(),
    replacement: GatewayCredentials? = null,
  ): Boolean {
    val key = gatewayProxyKey(stableId)
    if (!commitGatewayLogin(stableId, selection + (key to record?.let { json.encodeToString(it) }), replacement)) return false
    gatewayProxyRevisions[key] = (gatewayProxyRevisions[key] ?: 0L) + 1L
    return true
  }

  /**
   * Forget retires the password with Gateway auth but keeps a locked binding until local Gateway data
   * is gone. An unreadable record stays as it is, already locked.
   */
  internal fun retireGatewayProxyPassword(stableId: String): Boolean =
    synchronized(gatewayProxyLock) {
      val binding = gatewayProxyAccountBinding(stableId, forgetPending = true) ?: return@synchronized true
      commitGatewayProxyRecord(stableId, binding)
    }

  internal fun clearGatewayProxyCredentials(stableId: String): Boolean =
    synchronized(gatewayProxyLock) {
      commitGatewayProxyRecord(stableId, null, mapOf(directGatewayKey(stableId) to null))
    }

  internal fun gatewayProxyAuthorization(endpoint: GatewayEndpoint): GatewayIngressAuthorization? =
    synchronized(gatewayProxyLock) {
      val credentials = loadGatewayProxyCredentials(endpoint) ?: return@synchronized null
      val key = gatewayProxyKey(endpoint.stableId)
      val revision = gatewayProxyRevisions[key]
      GatewayBasicProxyAuthorization(endpoint, credentials) {
        synchronized(gatewayProxyLock) {
          securePrefs.contains(key) && gatewayProxyRevisions[key] == revision
        }
      }
    }

  private fun gatewayProxyKey(stableId: String): String = "gateway.proxy.basic.${stableId.trim()}"

  /**
   * Custom proxy headers are per-gateway credentials (Cloudflare Access-style service tokens).
   * They live in the encrypted store like the other gateway secrets and are read at connect
   * time; never log their values.
   */
  fun loadGatewayCustomHeaders(stableId: String): Map<String, String> {
    val raw = securePrefs.getString(gatewayCustomHeadersKey(stableId), null) ?: return emptyMap()
    val stored =
      runCatching { json.decodeFromString<Map<String, String>>(raw) }.getOrElse { return emptyMap() }
    return GatewayCustomHeaders.sanitized(stored)
  }

  fun saveGatewayCustomHeaders(
    stableId: String,
    headers: Map<String, String>,
  ) {
    val key = gatewayCustomHeadersKey(stableId)
    val sanitized = GatewayCustomHeaders.sanitized(headers)
    securePrefs.edit {
      if (sanitized.isEmpty()) remove(key) else putString(key, json.encodeToString(sanitized))
    }
  }

  /** Forgets one gateway's proxy credentials; forgetting a gateway is the removal boundary. */
  fun clearGatewayCustomHeaders(stableId: String) {
    securePrefs.edit { remove(gatewayCustomHeadersKey(stableId)) }
  }

  private fun gatewayCustomHeadersKey(stableId: String) = "$gatewayCustomHeadersKeyPrefix${stableId.trim()}"

  /** Loads the pinned gateway TLS fingerprint for a discovered/manual stable endpoint id. */
  fun loadGatewayTlsFingerprint(stableId: String): String? = plainPrefs.getString("gateway.tls.$stableId", null)?.trim()?.takeIf { it.isNotEmpty() }

  /** Persists the gateway TLS fingerprint captured through TOFU or explicit trust. */
  fun saveGatewayTlsFingerprint(
    stableId: String,
    fingerprint: String,
  ) {
    plainPrefs.edit { putString("gateway.tls.$stableId", fingerprint.trim()) }
  }

  fun clearGatewayTlsFingerprint(stableId: String) {
    plainPrefs.edit { remove("gateway.tls.$stableId") }
  }

  /** Who this device last signed in as, so its own messages stay recognizable without a connection. */
  internal fun loadGatewayProfileId(stableId: String): String? = plainPrefs.getString("gateway.profile.$stableId", null)

  internal fun saveGatewayProfileId(
    stableId: String,
    profileId: String?,
  ) {
    plainPrefs.edit { putString("gateway.profile.$stableId", profileId) }
  }

  fun clearNotificationForwardingSessionKey(stableId: String) {
    plainPrefs.edit { remove(notificationForwardingSessionKeyKey(stableId)) }
  }

  fun getString(key: String): String? = securePrefs.getString(key, null)

  fun putString(
    key: String,
    value: String,
  ) {
    securePrefs.edit { putString(key, value) }
  }

  // KTX edit(commit = true) discards commit's Boolean; the identity migration fails closed on it.
  @Suppress("UseKtx")
  internal fun putStringSynchronously(
    key: String,
    value: String,
  ): Boolean = securePrefs.edit().putString(key, value).commit()

  internal fun commitSecureStrings(values: Map<String, String?>): Boolean = commitStrings(securePrefs, values)

  private fun commitStrings(
    store: SharedPreferences,
    values: Map<String, String?>,
  ): Boolean =
    synchronized(store) {
      val previous = values.keys.associateWith { store.getString(it, null) }
      val editor = store.edit()
      values.forEach { (key, value) -> if (value == null) editor.remove(key) else editor.putString(key, value) }
      val committed = runCatching { editor.commit() }.getOrDefault(false)
      if (!committed) {
        // commit(false) can still publish its changes in memory. Keep failed handoffs
        // from looking complete to a later reconnect in this process.
        store.edit {
          previous.forEach { (key, value) -> if (value == null) remove(key) else putString(key, value) }
        }
      }
      return committed
    }

  fun remove(key: String) {
    securePrefs.edit { remove(key) }
  }

  internal fun containsSecureKey(key: String): Boolean = securePrefs.contains(key)

  internal fun secureKeys(): Set<String> = securePrefs.all.keys

  internal fun removeSecureKeys(keys: List<String>) {
    securePrefs.edit { keys.forEach { remove(it) } }
  }

  internal fun moveSecureString(
    sourceKey: String,
    destinationKey: String?,
  ) {
    val value = securePrefs.getString(sourceKey, null)
    securePrefs.edit {
      if (destinationKey != null && value != null) putString(destinationKey, value)
      remove(sourceKey)
    }
  }

  internal fun getPlainString(key: String): String? = plainPrefs.getString(key, null)

  internal fun getPlainBoolean(
    key: String,
    defaultValue: Boolean,
  ): Boolean = plainPrefs.getBoolean(key, defaultValue)

  internal fun getPlainInt(
    key: String,
    defaultValue: Int,
  ): Int = plainPrefs.getInt(key, defaultValue)

  internal fun movePlainString(
    sourceKey: String,
    destinationKey: String?,
  ) {
    val value = plainPrefs.getString(sourceKey, null)?.trim()?.takeIf { it.isNotEmpty() }
    plainPrefs.edit(commit = true) {
      if (destinationKey != null && value != null) putString(destinationKey, value)
      remove(sourceKey)
    }
  }

  private fun gatewayCredentialsKey(stableId: String): String {
    val normalized = stableId.trim()
    require(normalized.isNotEmpty()) { "Gateway stable id cannot be empty" }
    return "gateway.credentials.$normalized"
  }

  private fun notificationForwardingSessionKeyKey(stableId: String): String = "$notificationsForwardingSessionKeyPrefix.$stableId"

  private fun loadNotificationForwardingSessionKey(stableId: String?): String? =
    stableId
      ?.let(::notificationForwardingSessionKeyKey)
      ?.let { plainPrefs.getString(it, null) }
      ?.trim()
      ?.takeIf { it.isNotEmpty() }

  private fun loadOrCreateInstanceId(): String {
    val existing = plainPrefs.getString("node.instanceId", null)?.trim()
    if (!existing.isNullOrBlank()) return existing
    // Instance id is not secret; it scopes local credentials and survives display-name changes.
    val fresh = UUID.randomUUID().toString()
    plainPrefs.edit { putString("node.instanceId", fresh) }
    return fresh
  }

  private fun loadOrMigrateDisplayName(context: Context): String {
    val existing = plainPrefs.getString(displayNameKey, null)?.trim().orEmpty()
    if (existing.isNotEmpty() && existing != "Android Node") return existing

    // Replace the historical generic name with a device-specific default once.
    val resolved = DeviceNames.bestDefaultNodeName(context)

    plainPrefs.edit { putString(displayNameKey, resolved) }
    return resolved
  }

  fun setVoiceMicEnabled(value: Boolean) = _voiceMicEnabled.persistBoolean(voiceMicEnabledKey, value)

  fun setVoiceWakeEnabled(value: Boolean) = _voiceWakeEnabled.persistBoolean(voiceWakeEnabledKey, value)

  fun setVoiceWakeWords(words: List<String>) = _voiceWakeWords.persistStringList(voiceWakeWordsKey, VoiceWakePreferences.sanitizeTriggerWords(words))

  fun setChatWrapCodeLines(value: Boolean) = _chatWrapCodeLines.persistBoolean("chat.wrapCodeLines", value)

  fun setChatEndPullEnabled(value: Boolean) = _chatEndPullEnabled.persistBoolean("chat.endPull.enabled", value)

  fun setChatEndPullDestination(value: ChatEndPullDestination) = _chatEndPullDestination.persist(value) { putString("chat.endPull.destination", value.rawValue) }

  internal fun setChatFollowUpMode(value: ChatFollowUpMode) {
    plainPrefs.edit { putString("chat.followUpMode", value.rawValue) }
    _chatFollowUpMode.value = value
  }

  private fun chatDisplayKey(preference: ChatDisplayPreference) = "chat.display.${preference.key}"

  // A choice not yet confirmed by the Gateway it was made for outranks the shared one, across restarts and read-only access.
  private fun chatDisplayOwedKey(preference: ChatDisplayPreference) = "chat.display.owed.${preference.key}"

  /** The Gateway that has not accepted this phone's choice yet, or null when the choice is a shared one. */
  internal fun chatDisplayPreferenceOwedTo(preference: ChatDisplayPreference): String? = plainPrefs.getString(chatDisplayOwedKey(preference), null)

  internal fun chatDisplayPreference(preference: ChatDisplayPreference): Boolean =
    when (preference) {
      ChatDisplayPreference.ToolCalls -> mutableChatDisplayOptions.value.showToolCalls
      ChatDisplayPreference.Commentary -> mutableChatDisplayOptions.value.keepCommentary
    }

  @Synchronized
  internal fun setChatDisplayPreference(
    preference: ChatDisplayPreference,
    value: Boolean,
  ) = saveChatDisplayPreference(preference, value, owedTo = gatewayRegistry.activeStableId.value.orEmpty())

  @Synchronized
  internal fun adoptChatDisplayPreference(
    preference: ChatDisplayPreference,
    value: Boolean,
  ) {
    if (chatDisplayPreferenceOwedTo(preference) == null) saveChatDisplayPreference(preference, value, owedTo = null)
  }

  @Synchronized
  internal fun markChatDisplayPreferenceShared(
    preference: ChatDisplayPreference,
    value: Boolean,
  ) {
    if (chatDisplayPreference(preference) == value) saveChatDisplayPreference(preference, value, owedTo = null)
  }

  private fun saveChatDisplayPreference(
    preference: ChatDisplayPreference,
    value: Boolean,
    owedTo: String?,
  ) {
    val next =
      when (preference) {
        ChatDisplayPreference.ToolCalls -> mutableChatDisplayOptions.value.copy(showToolCalls = value)
        ChatDisplayPreference.Commentary -> mutableChatDisplayOptions.value.copy(keepCommentary = value)
      }
    mutableChatDisplayOptions.persist(next) {
      putBoolean(chatDisplayKey(preference), value)
      putString(chatDisplayOwedKey(preference), owedTo)
    }
  }

  fun setChatTaskProgressVisible(value: Boolean) = _chatTaskProgressVisible.persistBoolean("chat.taskProgress.visible", value)

  fun setSpeakerEnabled(value: Boolean) = _speakerEnabled.persistBoolean("voice.speakerEnabled", value)

  fun setPreferredCameraFacing(value: String) = _preferredCameraFacing.persistString(preferredCameraFacingKey, value.takeIf { it == "back" } ?: "front")

  fun setPreferredAudioInputDevice(value: String?) {
    val key = value?.takeIf(String::isNotBlank)
    _preferredAudioInputDevice.persist(key) {
      if (key == null) remove(preferredAudioInputDeviceKey) else putString(preferredAudioInputDeviceKey, key)
    }
  }

  private fun loadVoiceWakeWords(): List<String> {
    val stored = plainPrefs.getString(voiceWakeWordsKey, null) ?: return VoiceWakePreferences.defaultTriggerWords
    val decoded =
      runCatching {
        (json.parseToJsonElement(stored) as? JsonArray)
          ?.mapNotNull { (it as? JsonPrimitive)?.content }
      }.getOrNull()
    return VoiceWakePreferences.sanitizeTriggerWords(decoded.orEmpty())
  }

  private fun loadPendingAppearancePreferences(): List<PendingAppearancePreference> {
    val stored = plainPrefs.getString(appearancePendingPreferencesKey, null) ?: return emptyList()
    val decoded =
      runCatching { json.decodeFromString<List<PendingAppearancePreference>>(stored) }.getOrNull()
        ?: return emptyList()
    return deduplicatePendingAppearancePreferences(
      decoded.filter { preference ->
        preference.key in appearanceSyncKeys &&
          !preference.gatewayStableId.isNullOrBlank() &&
          !preference.profileId.isNullOrBlank()
      },
    )
  }

  private fun savedGatewayAccent(stableId: String?): Long? =
    if (stableId != null && gatewayAccentOwner() == stableId && plainPrefs.contains(gatewayAccentArgbKey)) {
      plainPrefs.getLong(gatewayAccentArgbKey, 0L)
    } else {
      null
    }

  internal fun selectGatewayAccent(stableId: String?) {
    if (stableId == null) return clearGatewayAccent()
    _gatewayAccentArgb.value = savedGatewayAccent(stableId)
  }

  internal fun gatewayAccentOwner(): String? = plainPrefs.getString(gatewayAccentOwnerKey, null)

  internal fun clearGatewayAccent() =
    _gatewayAccentArgb.persist(null) {
      remove(gatewayAccentOwnerKey)
      remove(gatewayAccentArgbKey)
    }

  internal fun setGatewayAccentArgb(
    stableId: String,
    argb: Long?,
  ) {
    if (stableId != gatewayRegistry.activeStableId.value) return
    if (argb == null) return clearGatewayAccent()
    _gatewayAccentArgb.persist(argb) {
      putString(gatewayAccentOwnerKey, stableId)
      putLong(gatewayAccentArgbKey, argb)
    }
  }

  @Synchronized
  fun setAppearanceTextScale(scale: AppearanceTextScale) = _appearanceTextScale.persist(scale) { putInt(appearanceTextScaleKey, scale.percent) }

  @Synchronized
  fun setAppearanceThemeMode(
    mode: AppearanceThemeMode,
    pendingSync: Boolean = false,
    pendingScope: AppearancePreferenceScope? = null,
    retainLocal: Boolean = false,
  ) {
    editAppearancePreference("ui.themeMode", mode.rawValue, pendingSync, pendingScope, retainLocal) {
      putString(appearanceThemeModeKey, mode.rawValue)
    }
    _appearanceThemeMode.value = mode
    syncApplicationNightMode(mode)
  }

  @Synchronized
  fun setAppearanceThemeFamily(
    family: AppearanceThemeFamily,
    pendingSync: Boolean = false,
    pendingScope: AppearancePreferenceScope? = null,
    retainLocal: Boolean = false,
  ) {
    editAppearancePreference("ui.theme", family.rawValue, pendingSync, pendingScope, retainLocal) {
      putString(appearanceThemeFamilyKey, family.rawValue)
    }
    _appearanceThemeFamily.value = family
  }

  @Synchronized
  fun setAppearanceAccentArgb(
    argb: Long?,
    pendingSync: Boolean = false,
    pendingScope: AppearancePreferenceScope? = null,
    retainLocal: Boolean = false,
  ) {
    editAppearancePreference("ui.accent", appearanceAccentPreferenceValue(argb), pendingSync, pendingScope, retainLocal) {
      if (argb == null) {
        remove(appearanceAccentArgbKey)
      } else {
        putLong(appearanceAccentArgbKey, argb)
      }
    }
    _appearanceAccentArgb.value = argb
  }

  private fun editAppearancePreference(
    key: String,
    value: String?,
    pendingSync: Boolean,
    pendingScope: AppearancePreferenceScope?,
    retainLocal: Boolean,
    writeValue: SharedPreferences.Editor.() -> Unit,
  ) {
    require(!pendingSync || !retainLocal)
    // Device-local edits have no profile owner and cannot retire any profile's queued writes.
    val nextPending =
      if (pendingSync) enqueuePendingAppearancePreference(key, value, pendingScope) else pendingAppearancePreferences
    val nextLocalOnly = updatedLocalOnlyAppearancePreferenceKeys(key, pendingSync, retainLocal)
    plainPrefs.edit {
      writeValue()
      if (pendingSync || retainLocal) {
        persistPendingAppearancePreferences(this, nextPending)
        persistLocalOnlyAppearancePreferenceKeys(this, nextLocalOnly)
      }
    }
    if (pendingSync || retainLocal) {
      pendingAppearancePreferences = nextPending
      localOnlyAppearancePreferenceKeys = nextLocalOnly
      incrementAppearancePreferenceRevision(key)
      mutableAppearanceSyncRecord.value = appearanceSyncRecord(fromGateway = false)
    }
  }

  private fun appearanceSyncRecord(fromGateway: Boolean) =
    AppearanceSyncRecord(
      pendingByGateway = pendingAppearancePreferences.groupBy { it.gatewayStableId.orEmpty() },
      localOnly = localOnlyAppearancePreferenceKeys,
      fromGateway = fromGateway,
    )

  private fun currentAppearancePreferenceValue(key: String): String? =
    when (key) {
      "ui.theme" -> _appearanceThemeFamily.value.rawValue
      "ui.themeMode" -> _appearanceThemeMode.value.rawValue
      else -> appearanceAccentPreferenceValue(_appearanceAccentArgb.value)
    }

  @Synchronized
  internal fun applyAppearanceThemeModeFromGateway(
    mode: AppearanceThemeMode,
    expectedRevision: Long,
  ): Boolean {
    if (!gatewayAppearancePreferenceMayApply("ui.themeMode", expectedRevision)) return false
    noteAppearanceFromGateway(changed = mode != _appearanceThemeMode.value)
    setAppearanceThemeMode(mode)
    return true
  }

  @Synchronized
  internal fun applyAppearanceThemeFamilyFromGateway(
    family: AppearanceThemeFamily,
    expectedRevision: Long,
  ): Boolean {
    if (!gatewayAppearancePreferenceMayApply("ui.theme", expectedRevision)) return false
    noteAppearanceFromGateway(changed = family != _appearanceThemeFamily.value)
    setAppearanceThemeFamily(family)
    return true
  }

  @Synchronized
  internal fun applyAppearanceAccentArgbFromGateway(
    argb: Long?,
    expectedRevision: Long,
  ): Boolean {
    if (!gatewayAppearancePreferenceMayApply("ui.accent", expectedRevision)) return false
    noteAppearanceFromGateway(changed = argb != _appearanceAccentArgb.value)
    setAppearanceAccentArgb(argb)
    return true
  }

  private fun noteAppearanceFromGateway(changed: Boolean) {
    if (changed) mutableAppearanceSyncRecord.value = appearanceSyncRecord(fromGateway = true)
  }

  private fun gatewayAppearancePreferenceMayApply(
    key: String,
    expectedRevision: Long,
  ): Boolean =
    appearancePreferenceRevisions[key] == expectedRevision &&
      key !in localOnlyAppearancePreferenceKeys

  @Synchronized
  internal fun isAppearancePreferenceLocalOnly(key: String): Boolean = key in localOnlyAppearancePreferenceKeys

  @Synchronized
  internal fun pendingAppearancePreferenceKeysForGateway(gatewayStableId: String): Set<String> =
    pendingAppearancePreferences
      .asSequence()
      .filter { preference -> preference.gatewayStableId == gatewayStableId }
      .mapTo(mutableSetOf(), PendingAppearancePreference::key)

  @Synchronized
  internal fun pendingAppearancePreferenceEntries(
    scope: AppearancePreferenceScope,
  ): Map<String, String?> =
    pendingAppearancePreferences
      .filter { it.matches(scope) }
      .associate { it.key to it.value }

  @Synchronized
  internal fun completePendingAppearancePreferenceWrite(
    key: String,
    expectedValue: String?,
    scope: AppearancePreferenceScope,
  ): Boolean {
    val current =
      pendingAppearancePreferences.lastOrNull { preference ->
        preference.key == key && preference.matches(scope)
      } ?: return false
    if (current.value != expectedValue) return false
    val next =
      pendingAppearancePreferences.filterNot { preference ->
        preference.key == key && preference.matches(scope)
      }
    // A profile acknowledgement retires its queue entry, not a newer device-local choice.
    val applyLocally = key !in localOnlyAppearancePreferenceKeys

    fun <T> complete(
      value: T,
      state: MutableStateFlow<T>,
      writeValue: SharedPreferences.Editor.() -> Unit,
    ) {
      plainPrefs.edit {
        if (applyLocally) writeValue()
        persistPendingAppearancePreferences(this, next)
      }
      if (applyLocally) state.value = value
    }

    when (key) {
      "ui.theme" -> {
        val family =
          AppearanceThemeFamily.entries.firstOrNull { it.rawValue == expectedValue }
            ?: return false
        complete(family, _appearanceThemeFamily) { putString(appearanceThemeFamilyKey, family.rawValue) }
      }

      "ui.themeMode" -> {
        val mode =
          AppearanceThemeMode.entries.firstOrNull { it.rawValue == expectedValue }
            ?: return false
        complete(mode, _appearanceThemeMode) { putString(appearanceThemeModeKey, mode.rawValue) }
        if (applyLocally) syncApplicationNightMode(mode)
      }

      "ui.accent" -> {
        val argb =
          when {
            expectedValue == null -> null
            else -> parseHexColorArgb(expectedValue) ?: return false
          }
        complete(argb, _appearanceAccentArgb) {
          if (argb == null) remove(appearanceAccentArgbKey) else putLong(appearanceAccentArgbKey, argb)
        }
      }

      else -> {
        return false
      }
    }
    pendingAppearancePreferences = next
    incrementAppearancePreferenceRevision(key)
    mutableAppearanceSyncRecord.value = appearanceSyncRecord(fromGateway = false)
    return true
  }

  @Synchronized
  internal fun appearancePreferenceRevision(key: String): Long = appearancePreferenceRevisions[key] ?: 0L

  private fun enqueuePendingAppearancePreference(
    key: String,
    value: String?,
    scope: AppearancePreferenceScope?,
  ): List<PendingAppearancePreference> {
    require(scope?.profileId != null) { "Appearance sync requires a confirmed profile" }
    val queued = pendingAppearancePreferences.lastOrNull { it.key == key && it.matches(scope) }
    return deduplicatePendingAppearancePreferences(
      pendingAppearancePreferences +
        PendingAppearancePreference(
          gatewayStableId = scope.gatewayStableId,
          profileId = scope.profileId,
          key = key,
          value = value,
          previous = if (queued == null) currentAppearancePreferenceValue(key) else queued.previous,
          previousKnown = queued?.previousKnown ?: (key !in localOnlyAppearancePreferenceKeys),
        ),
    )
  }

  private fun deduplicatePendingAppearancePreferences(
    preferences: List<PendingAppearancePreference>,
  ): List<PendingAppearancePreference> =
    preferences
      .associateBy { Triple(it.gatewayStableId, it.profileId, it.key) }
      .values
      .toList()

  private fun PendingAppearancePreference.matches(scope: AppearancePreferenceScope): Boolean = gatewayStableId == scope.gatewayStableId && profileId == scope.profileId

  private fun loadLocalOnlyAppearancePreferenceKeys(): Set<String> =
    plainPrefs
      .getStringSet(appearanceLocalOnlyKeysKey, emptySet())
      .orEmpty()
      .filterTo(mutableSetOf(), appearanceSyncKeys::contains)

  private fun syncApplicationNightMode(mode: AppearanceThemeMode) {
    appContext.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(applicationNightModeFor(mode))
  }

  private fun migrateAppearancePreferenceSyncState() {
    val storedVersion = plainPrefs.getInt(appearanceSyncMigrationVersionKey, 0)
    if (storedVersion >= currentAppearanceSyncMigrationVersion) return
    val shouldKeepThemeModeLocal =
      plainPrefs.contains(appearanceThemeModeKey) &&
        pendingAppearancePreferences.none { it.key == "ui.themeMode" } &&
        "ui.themeMode" !in localOnlyAppearancePreferenceKeys
    val nextLocalOnly =
      if (shouldKeepThemeModeLocal) {
        localOnlyAppearancePreferenceKeys + "ui.themeMode"
      } else {
        localOnlyAppearancePreferenceKeys
      }
    plainPrefs.edit {
      if (nextLocalOnly != localOnlyAppearancePreferenceKeys) {
        persistLocalOnlyAppearancePreferenceKeys(this, nextLocalOnly)
      }
      putInt(appearanceSyncMigrationVersionKey, currentAppearanceSyncMigrationVersion)
    }
    localOnlyAppearancePreferenceKeys = nextLocalOnly
  }

  private fun updatedLocalOnlyAppearancePreferenceKeys(
    key: String,
    pendingSync: Boolean,
    retainLocal: Boolean,
  ): Set<String> =
    when {
      pendingSync -> localOnlyAppearancePreferenceKeys - key
      retainLocal -> localOnlyAppearancePreferenceKeys + key
      else -> localOnlyAppearancePreferenceKeys
    }

  private fun persistPendingAppearancePreferences(
    editor: SharedPreferences.Editor,
    preferences: List<PendingAppearancePreference>,
  ) {
    if (preferences.isEmpty()) {
      editor.remove(appearancePendingPreferencesKey)
    } else {
      editor.putString(appearancePendingPreferencesKey, json.encodeToString(preferences))
    }
  }

  private fun persistLocalOnlyAppearancePreferenceKeys(
    editor: SharedPreferences.Editor,
    keys: Set<String>,
  ) {
    if (keys.isEmpty()) {
      editor.remove(appearanceLocalOnlyKeysKey)
    } else {
      editor.putStringSet(appearanceLocalOnlyKeysKey, keys)
    }
  }

  private fun incrementAppearancePreferenceRevision(key: String) {
    appearancePreferenceRevisions[key] = (appearancePreferenceRevisions[key] ?: 0L) + 1L
  }

  fun toggleModelFavorite(ref: String) {
    val trimmed = ref.trim()
    if (trimmed.isEmpty()) return
    val next =
      if (trimmed in _modelFavorites.value) {
        _modelFavorites.value - trimmed
      } else {
        _modelFavorites.value + trimmed
      }
    _modelFavorites.persistStringList(chatModelFavoritesKey, next)
  }

  fun recordModelRecent(ref: String) {
    val trimmed = ref.trim()
    if (trimmed.isEmpty()) return
    _modelRecents.persistStringList(chatModelRecentsKey, (listOf(trimmed) + _modelRecents.value.filterNot { it == trimmed }).take(maxChatModelRecents))
  }

  fun setChatPluginResultHidden(
    resultKey: String,
    hidden: Boolean,
  ) {
    val others = _hiddenChatPluginResults.value - resultKey
    _hiddenChatPluginResults.persistStringList(hiddenChatPluginResultsKey, if (hidden) others + resultKey else others)
  }

  fun setSessionCustomGroups(groups: List<String>) = _sessionCustomGroups.persistStringList(sessionCustomGroupsKey, groups.map(String::trim).filter { it.isNotEmpty() }.distinct())

  internal fun setChatPullRequestHidden(
    id: String,
    hidden: Boolean,
  ) {
    val ids = hiddenChatPullRequestState.value.filterNot { it == id } + listOfNotNull(id.takeIf { hidden })
    persistStringList(hiddenChatPullRequestsKey, ids)
    hiddenChatPullRequestState.value = ids
  }

  fun setSidebarPages(pageIds: List<String>) {
    val pages = pageIds.distinct()
    val stored = listOf("home") + pages
    val order = loadStringList(sidebarPageOrderKey).distinct()
    val visible = pages.iterator()
    val reordered = order.map { if (it in pages) visible.next() else it }
    persistStringList(sidebarPageOrderKey, (reordered + visible.asSequence().toList() + "home").distinct())
    persistStringList(sidebarVisiblePagesKey, stored)
    _sidebarPages.value = pages
  }

  private fun loadSidebarPages(): List<String> {
    if (!plainPrefs.contains(sidebarPageOrderKey) && !plainPrefs.contains(sidebarVisiblePagesKey)) return defaultSidebarPages
    val visible = (loadStringList(sidebarVisiblePagesKey) - "settings").ifEmpty { previousSidebarPages }
    return (loadStringList(sidebarPageOrderKey) + previousSidebarOrder + visible).distinct().filter { it in visible && it != "home" }
  }

  private fun MutableStateFlow<Boolean>.persistBoolean(
    key: String,
    next: Boolean,
  ) = persist(next) { putBoolean(key, next) }

  private fun MutableStateFlow<String>.persistString(
    key: String,
    next: String,
  ) = persist(next) { putString(key, next) }

  private inline fun <T> MutableStateFlow<T>.persist(
    next: T,
    writeValue: SharedPreferences.Editor.() -> Unit,
  ) {
    plainPrefs.edit(action = writeValue)
    value = next
  }

  private fun MutableStateFlow<List<String>>.persistStringList(
    key: String,
    next: List<String>,
  ) {
    this@SecurePrefs.persistStringList(key, next)
    value = next
  }

  private fun persistStringList(
    key: String,
    refs: List<String>,
  ) {
    val encoded = JsonArray(refs.map(::JsonPrimitive)).toString()
    plainPrefs.edit { putString(key, encoded) }
  }

  private fun loadNotificationForwardingPackages(): Set<String> = loadStringList(notificationsForwardingPackagesKey).toSet()

  private fun loadLocationMode(): LocationMode {
    val raw = plainPrefs.getString(locationModeKey, "off")
    val stored = LocationMode.fromRawValue(raw)
    val resolved =
      if (stored == LocationMode.Always && !SensitiveFeatureConfig.backgroundLocationEnabled) {
        LocationMode.WhileUsing
      } else {
        stored
      }
    if (resolved != stored) {
      plainPrefs.edit { putString(locationModeKey, resolved.rawValue) }
    }
    return resolved
  }

  private fun loadCameraEnabled(): Boolean {
    if (plainPrefs.contains(cameraEnabledKey)) {
      return plainPrefs.getBoolean(cameraEnabledKey, false)
    }
    plainPrefs.edit { putBoolean(cameraEnabledKey, hadPlainPrefsBeforeInit) }
    return hadPlainPrefsBeforeInit
  }

  private fun loadStringList(key: String): List<String> {
    val raw = plainPrefs.getString(key, null)?.trim()
    if (raw.isNullOrEmpty()) return emptyList()
    return try {
      val array = json.parseToJsonElement(raw) as? JsonArray ?: return emptyList()
      array
        .mapNotNull { it.asStringOrNull()?.trim()?.takeIf(String::isNotEmpty) }
        .distinct()
    } catch (_: Throwable) {
      emptyList()
    }
  }
}

internal fun applicationNightModeFor(themeMode: AppearanceThemeMode): Int =
  when (themeMode) {
    AppearanceThemeMode.System -> UiModeManager.MODE_NIGHT_AUTO
    AppearanceThemeMode.Dark -> UiModeManager.MODE_NIGHT_YES
    AppearanceThemeMode.Light -> UiModeManager.MODE_NIGHT_NO
  }
