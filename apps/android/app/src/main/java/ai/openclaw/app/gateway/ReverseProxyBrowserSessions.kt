package ai.openclaw.app.gateway

import ai.openclaw.app.GatewayCredentials
import ai.openclaw.app.SecurePrefs
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

private const val PENDING_BROWSER_EPOCH = ""

internal class BrowserProfilesUnavailableException : IllegalStateException("Update Android System WebView to use browser sign-in.")

internal interface BrowserProfileAccess {
  fun supported(): Boolean

  fun cookies(
    name: String,
    create: Boolean,
  ): CookieManager?

  fun names(): Collection<String>

  fun delete(name: String)
}

private object AndroidBrowserProfileAccess : BrowserProfileAccess {
  override fun supported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

  override fun cookies(
    name: String,
    create: Boolean,
  ): CookieManager? =
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      val store = ProfileStore.getInstance()
      (if (create) store.getOrCreateProfile(name) else store.getProfile(name))?.cookieManager
    } else {
      throw BrowserProfilesUnavailableException()
    }

  override fun names(): Collection<String> =
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      ProfileStore.getInstance().allProfileNames
    } else {
      throw BrowserProfilesUnavailableException()
    }

  override fun delete(name: String) {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      val store = ProfileStore.getInstance()
      try {
        store.deleteProfile(name)
      } catch (_: IllegalStateException) {
        val profile = store.getProfile(name) ?: return
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
          WebStorageCompat.deleteBrowsingData(profile.webStorage) {}
        } else {
          profile.webStorage.deleteAllData()
        }
      }
    } else {
      throw BrowserProfilesUnavailableException()
    }
  }
}

internal fun GatewayRegistryEntry.browserOrigin(): String? {
  if (!tls || host == null || port == null) return null
  return "https://${formatGatewayAuthority(host, port)}".toHttpUrlOrNull()?.browserSessionOrigin()
}

internal class ReverseProxyBrowserSessions(
  private val prefs: SecurePrefs,
  private val profiles: BrowserProfileAccess = AndroidBrowserProfileAccess,
) {
  internal class Attempt internal constructor(
    val target: HttpUrl,
    val endpoint: GatewayEndpoint,
    val profileName: String,
    val cookies: CookieManager,
    val previouslyConfigured: Boolean,
    @Volatile internal var replacement: GatewayCredentials?,
    internal var onCancelled: ((String) -> Unit)?,
    internal var beforeAdmission: (suspend (String) -> Unit)?,
  ) {
    val pairing = CompletableDeferred<Unit>()
    val admission = CompletableDeferred<Boolean>()

    @Volatile internal var credentialEpoch: CookieEpoch? = null

    internal fun epochFor(cookie: String?): CookieEpoch =
      synchronized(this) {
        credentialEpoch?.takeIf { it.cookie == cookie } ?: CookieEpoch(cookie).also { credentialEpoch = it }
      }
  }

  internal class CookieEpoch(
    val cookie: String?,
  ) {
    val id: String = UUID.randomUUID().toString()
    val responseCookies = mutableListOf<Pair<HttpUrl, List<String>>>()
  }

  private class Session(
    val profileName: String,
    val cookies: CookieManager,
    val credentialEpoch: String,
  ) {
    val live = AtomicBoolean(true)
  }

  private val sessions = ConcurrentHashMap<String, Session>()
  private val _signedInOrigins = MutableStateFlow<Set<String>>(emptySet())
  val signedInOrigins = _signedInOrigins.asStateFlow()
  private val _pendingSignOuts = MutableStateFlow<Set<String>>(emptySet())
  val pendingSignOuts = _pendingSignOuts.asStateFlow()

  private fun publishSessions() {
    _signedInOrigins.value = sessions.keys.toSet()
    _pendingSignOuts.value = configuredOrigins.filterTo(mutableSetOf(), prefs::hasPendingBrowserSignOut)
  }

  private val configuredOrigins = ConcurrentHashMap.newKeySet<String>()
  private val attempts = ConcurrentHashMap<String, Attempt>()
  private val pendingByOrigin = ConcurrentHashMap<String, Attempt>()

  init {
    checkMainThread()
    prefs.discardInterruptedProxyEdits()
    val saved = prefs.loadBrowserSessionProfiles()
    configuredOrigins.addAll(saved.keys)
    if (isSupported()) {
      for ((origin, profileName) in saved) {
        if (profileName.isNotEmpty()) {
          val epoch = prefs.loadBrowserCredentialEpoch(profileName)
          if (epoch == PENDING_BROWSER_EPOCH) continue
          profiles.cookies(profileName, false)?.let { sessions[origin] = Session(profileName, it, epoch) }
        }
      }
      removeAbandonedProfiles()
    }
    publishSessions()
  }

  fun isSupported(): Boolean = profiles.supported()

  fun hasSession(target: HttpUrl): Boolean = sessions.containsKey(target.browserSessionOrigin())

  fun hasConfiguredOrigins(): Boolean = configuredOrigins.isNotEmpty()

  fun ownsAccountData(origin: String): Boolean = pendingByOrigin[origin]?.previouslyConfigured ?: (origin in configuredOrigins)

  fun pending(stableId: String): Attempt? = pendingByOrigin.values.firstOrNull { it.endpoint.stableId == stableId }

  fun isPending(stableId: String): Boolean = pending(stableId) != null

  fun begin(
    target: HttpUrl,
    endpoint: GatewayEndpoint = GatewayEndpoint.manual(target.host, target.port, true, target.encodedPath),
    replacement: GatewayCredentials? = null,
    existingGateways: List<GatewayRegistryEntry> = emptyList(),
    onCancelled: ((String) -> Unit)? = null,
    beforeAdmission: (suspend (String) -> Unit)? = null,
  ): Attempt {
    checkMainThread()
    require(target.scheme == "https" && target.username.isEmpty() && target.password.isEmpty())
    require(gatewayProxyDestination(endpoint) == target)
    if (!isSupported()) throw BrowserProfilesUnavailableException()
    val origin = target.browserSessionOrigin()
    check(origin !in pendingSignOuts.value) { "Finish signing out before signing in." }
    pendingByOrigin[origin]?.let { cancel(it) }
    val previouslyConfigured = origin in configuredOrigins
    val direct =
      if (previouslyConfigured) {
        emptySet()
      } else {
        existingGateways.filter { it.stableId == endpoint.stableId || it.browserOrigin() == origin }.mapTo(mutableSetOf()) { it.stableId }
      }
    check(prefs.saveBrowserSessionProfile(origin, "", directGateways = direct)) { "Could not start browser sign-in securely." }
    sessions.remove(origin)?.let(::retire)
    publishSessions()
    configuredOrigins.add(origin)
    val name = "openclaw-proxy-" + UUID.randomUUID().toString()
    val attempt = Attempt(target, endpoint, name, checkNotNull(profiles.cookies(name, true)), previouslyConfigured, replacement, onCancelled, beforeAdmission)
    attempts[name] = attempt
    pendingByOrigin[origin] = attempt
    return attempt
  }

  fun attempt(id: String?): Attempt? = id?.let(attempts::get)

  fun isAdmitted(attempt: Attempt): Boolean = sessions[attempt.target.browserSessionOrigin()]?.let { it.profileName == attempt.profileName && it.live.get() } == true

  fun isCurrent(attempt: Attempt): Boolean =
    pendingByOrigin[attempt.target.browserSessionOrigin()] === attempt ||
      sessions[attempt.target.browserSessionOrigin()]?.let { it.profileName == attempt.profileName && it.live.get() } == true

  private suspend fun acceptVerified(
    attempt: Attempt,
    epoch: CookieEpoch,
    proofIsCurrent: () -> Boolean,
  ): Boolean {
    checkMainThread()
    val origin = attempt.target.browserSessionOrigin()
    if (sessions[origin]?.let { it.profileName == attempt.profileName && it.credentialEpoch == epoch.id && it.live.get() } == true) return true

    fun current() = pendingByOrigin[origin] === attempt && attempt.credentialEpoch === epoch && proofIsCurrent()
    if (!current()) return false
    val stableId = attempt.endpoint.stableId
    attempt.cookies.flush()
    attempt.beforeAdmission?.let { prepare ->
      check(prefs.saveBrowserSessionProfile(origin, attempt.profileName, credentialEpoch = PENDING_BROWSER_EPOCH)) { "Could not prepare the browser session securely." }
      val keepScope = stableId + ".browser." + attempt.profileName + "." + epoch.id
      withContext(Dispatchers.Default) { prepare(keepScope) }
      if (!current()) return false
      attempt.beforeAdmission = null
    }
    val replacement = attempt.replacement
    if (replacement != null) {
      check(prefs.commitBrowserGatewayCredentials(stableId, replacement)) { "Could not save the Gateway login securely." }
    }
    check(prefs.saveBrowserSessionProfile(origin, attempt.profileName, epoch.id, stableId)) { "Could not save the browser session securely." }
    replacement?.setupTlsFingerprint?.let { prefs.promoteGatewaySetupTlsFingerprint(stableId, it) }
    attempt.replacement = null
    pendingByOrigin.remove(origin, attempt)
    attempt.onCancelled = null
    sessions.put(origin, Session(attempt.profileName, attempt.cookies, epoch.id))?.let(::retire)
    synchronized(epoch.responseCookies) {
      for ((url, headers) in epoch.responseCookies) for (header in headers) attempt.cookies.setCookie(url.toString(), header)
      epoch.responseCookies.clear()
      attempt.cookies.flush()
    }
    publishSessions()
    attempt.admission.complete(true)
    return true
  }

  fun cancel(
    attempt: Attempt,
    restoreDirect: Boolean = true,
  ) {
    checkMainThread()
    attempts.remove(attempt.profileName, attempt)
    attempt.beforeAdmission = null
    attempt.replacement = null
    val origin = attempt.target.browserSessionOrigin()
    if (pendingByOrigin.remove(origin, attempt)) {
      attempt.onCancelled?.invoke(attempt.profileName)
      attempt.onCancelled = null
      if (restoreDirect && !attempt.previouslyConfigured && prefs.saveBrowserSessionProfile(origin, null)) configuredOrigins.remove(origin)
    }
    if (!attempt.admission.isCompleted) {
      attempt.admission.complete(false)
      deleteProfile(attempt.profileName, attempt.cookies)
    }
  }

  fun signOut(
    target: HttpUrl,
    pendingCleanup: Boolean = false,
  ) = retireOrigin(target.browserSessionOrigin(), forget = false, pendingCleanup = pendingCleanup)

  fun finishSignOut(target: HttpUrl) {
    checkMainThread()
    check(prefs.finishBrowserSignOut(target.browserSessionOrigin())) { "Could not finish signing out." }
    publishSessions()
  }

  suspend fun forgetGateway(
    stableId: String,
    entries: List<GatewayRegistryEntry>,
    participates: (String) -> Boolean = { !prefs.usesDirectGatewayLogin(it) && prefs.gatewayProxyPrincipal(it) == null },
  ) {
    if (configuredOrigins.isEmpty()) return
    val forgotten = entries.firstOrNull { it.stableId == stableId } ?: return
    val origin = forgotten.copy(tls = true).browserOrigin() ?: return
    if (origin !in configuredOrigins) return
    withContext(Dispatchers.Main.immediate) { pending(stableId)?.let { cancel(it) } }
    val shared = entries.any { it.stableId != stableId && it.browserOrigin() == origin && participates(it.stableId) }
    if (shared) return
    withContext(Dispatchers.Main.immediate) { retireOrigin(origin, forget = true) }
  }

  private fun retireOrigin(
    origin: String,
    forget: Boolean,
    pendingCleanup: Boolean = false,
  ) {
    checkMainThread()
    pendingByOrigin[origin]?.let { cancel(it, restoreDirect = false) }
    sessions[origin]?.live?.set(false)
    check(prefs.saveBrowserSessionProfile(origin, if (forget) null else "", pendingSignOut = pendingCleanup)) { "Could not remove the saved browser session. Try again." }
    sessions.remove(origin)?.let(::retire)
    if (forget) configuredOrigins.remove(origin) else configuredOrigins.add(origin)
    publishSessions()
  }

  fun authorization(endpoint: GatewayEndpoint): GatewayIngressAuthorization? {
    if (configuredOrigins.isEmpty()) return null
    val url =
      Request
        .Builder()
        .url(buildGatewayWebSocketUrl(endpoint.host, endpoint.port, true, endpoint.contextPath))
        .build()
        .url
    val origin = url.browserSessionOrigin()
    if (origin !in configuredOrigins) return null
    pendingByOrigin[origin]?.takeIf { it.endpoint.stableId == endpoint.stableId && isBrowserGatewayReturn(it.target, url.toString()) }?.let { attempt ->
      val epoch = attempt.epochFor(attempt.cookies.getCookie(url.toString()))
      return PendingBrowserAuthorization(
        target = url,
        profileName = attempt.profileName,
        credentialEpoch = epoch.id,
        expectedCookie = epoch.cookie,
        current = { isCurrent(attempt) && attempt.credentialEpoch === epoch },
        accepted = { sessions[origin]?.let { it.profileName == attempt.profileName && it.credentialEpoch == epoch.id && it.live.get() } == true },
        cookieHeader = { requestUrl -> attempt.cookies.getCookie(requestUrl.toString()) },
        receiveCookies = { requestUrl, headers ->
          if (sessions[origin]?.let { it.profileName == attempt.profileName && it.credentialEpoch == epoch.id } == true) {
            for (header in headers) attempt.cookies.setCookie(requestUrl.toString(), header)
            if (headers.isNotEmpty()) attempt.cookies.flush()
          } else {
            synchronized(epoch.responseCookies) { epoch.responseCookies.add(requestUrl to headers) }
          }
        },
        returnToPairing = {
          if (attempts.remove(attempt.profileName, attempt)) attempt.pairing.complete(Unit)
        },
        acceptOperator = { current -> withContext(Dispatchers.Main.immediate) { acceptVerified(attempt, epoch, current) } },
      )
    }
    if (prefs.usesDirectGatewayLogin(endpoint.stableId)) return null
    val session = sessions[origin]
    return BrowserSessionAuthorization(
      origin = url,
      credentialEpoch = session?.let { if (it.credentialEpoch == it.profileName) it.profileName else it.profileName + "." + it.credentialEpoch },
      cookies = { requestUrl -> session?.cookies?.getCookie(requestUrl.toString()) },
      isCurrent = { session != null && session.live.get() && sessions[origin] === session && !prefs.usesDirectGatewayLogin(endpoint.stableId) },
      receiveCookies = { requestUrl, headers ->
        for (header in headers) session?.cookies?.setCookie(requestUrl.toString(), header)
        if (headers.isNotEmpty()) session?.cookies?.flush()
      },
    )
  }

  private fun retire(session: Session) {
    session.live.set(false)
    deleteProfile(session.profileName, session.cookies)
  }

  private fun removeAbandonedProfiles() {
    val retained = sessions.values.map { it.profileName }.toSet()
    val names =
      try {
        profiles.names()
      } catch (_: UnsupportedOperationException) {
        return
      }
    names
      .filter { it.startsWith("openclaw-proxy-") && it !in retained }
      .forEach { deleteProfile(it) }
  }

  private fun deleteProfile(
    name: String,
    cookies: CookieManager? = null,
  ) {
    cookies?.removeAllCookies { cookies.flush() }
    runCatching { profiles.delete(name) }
      .onFailure { Log.w("ReverseProxyBrowser", "Browser profile cleanup failed; it will be retried.") }
  }

  private fun checkMainThread() {
    check(Looper.myLooper() == Looper.getMainLooper())
  }
}
