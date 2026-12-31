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
  internal class Attempt(
    val target: HttpUrl,
    val endpoint: GatewayEndpoint,
    val profileName: String,
    val cookies: CookieManager,
    val previouslyConfigured: Boolean,
    @Volatile internal var replacement: GatewayCredentials?,
    internal var onCancelled: ((String, Boolean) -> Unit)?,
    internal var prepareCleanup: (suspend (String) -> suspend () -> Unit)?,
  ) {
    val origin = target.browserSessionOrigin()
    val pairing = CompletableDeferred<Unit>()
    val admission = CompletableDeferred<Boolean>()

    fun matches(url: HttpUrl): Boolean =
      url.isHttps && url.username.isEmpty() && url.password.isEmpty() && url.host == target.host && url.port == target.port &&
        url.encodedPath.trimEnd('/') == target.encodedPath.trimEnd('/')

    @Volatile internal var credentialEpoch: CookieEpoch? = null

    internal fun epochFor(cookie: String?): CookieEpoch =
      synchronized(this) {
        credentialEpoch?.takeIf { it.cookie == cookie } ?: CookieEpoch(cookie).also { credentialEpoch = it }
      }
  }

  internal class CookieEpoch(
    val cookie: String?,
    val id: String = UUID.randomUUID().toString(),
  )

  private class Session(
    val profileName: String,
    val cookies: CookieManager,
    val credentialEpoch: String,
  ) {
    @Volatile var live = true
  }

  private val sessions = ConcurrentHashMap<String, Session>()
  private val _signedInProfiles = MutableStateFlow<Map<String, String>>(emptyMap())
  val signedInProfiles = _signedInProfiles.asStateFlow()
  private val _signedInOrigins = MutableStateFlow<Set<String>>(emptySet())
  val signedInOrigins = _signedInOrigins.asStateFlow()
  private val _pendingSignOuts = MutableStateFlow<Set<String>>(emptySet())
  val pendingSignOuts = _pendingSignOuts.asStateFlow()

  private fun publishSessions() {
    val profilesByOrigin = sessions.filterValues { it.live }.mapValues { it.value.profileName }
    _signedInProfiles.value = profilesByOrigin
    _signedInOrigins.value = profilesByOrigin.keys
    _pendingSignOuts.value = configuredOrigins.filterTo(mutableSetOf(), prefs::hasPendingBrowserSignOut)
  }

  private val configuredOrigins = ConcurrentHashMap.newKeySet<String>()
  private val interruptedProxyOrigins = mutableSetOf<String>()
  private val attempts = ConcurrentHashMap<String, Attempt>()
  private val pendingByOrigin = ConcurrentHashMap<String, Attempt>()

  init {
    checkMainThread()
    val saved = prefs.loadBrowserSessionProfiles()
    if (saved.isNotEmpty()) {
      for (id in prefs.stagedProxyEdits()) {
        val origin =
          prefs.gatewayRegistry.entries.value
            .firstOrNull { it.stableId == id }
            ?.browserOrigin()
        if (origin != null && origin in saved) interruptedProxyOrigins.add(origin) else prefs.finishBrowserProxyEdit(id, activate = false)
      }
    }
    configuredOrigins.addAll(saved.keys)
    if (prefs.mayHaveBrowserProfiles() && isSupported()) {
      for ((origin, profileName) in saved) {
        if (profileName.isEmpty()) continue
        val epoch = prefs.loadBrowserCredentialEpoch(profileName) ?: continue
        val cookies = profiles.cookies(profileName, false) ?: continue
        sessions[origin] = Session(profileName, cookies, epoch).apply { live = prefs.pendingBrowserCleanup(profileName) == null }
      }
      removeAbandonedProfiles()
    }
    publishSessions()
  }

  fun isSupported(): Boolean = profiles.supported()

  fun hasSession(target: HttpUrl): Boolean = sessions[target.browserSessionOrigin()]?.live == true

  fun interruptedCleanups(): Set<String> = pendingSignOuts.value + sessions.filterValues { !it.live }.keys + interruptedProxyOrigins

  suspend fun resumeAdmission(
    target: HttpUrl,
    cleanup: suspend (String, String) -> Unit,
  ): Boolean {
    val origin = target.browserSessionOrigin()
    val session = sessions[origin]?.takeUnless { it.live } ?: return false
    val id = prefs.pendingBrowserCleanup(session.profileName) ?: return false
    cleanup(id, id + ".browser." + session.profileName + "." + session.credentialEpoch)
    withContext(Dispatchers.Main.immediate) {
      if (sessions[origin] === session) {
        prefs.finishBrowserCleanup(session.profileName)
        session.live = true
        publishSessions()
      }
    }
    return true
  }

  fun hasConfiguredOrigins(): Boolean = configuredOrigins.isNotEmpty()

  fun ownsAccountData(origin: String): Boolean = pendingByOrigin[origin]?.previouslyConfigured ?: (origin in configuredOrigins)

  fun pending(stableId: String): Attempt? = pendingByOrigin.values.firstOrNull { it.endpoint.stableId == stableId }

  fun isPending(stableId: String): Boolean = pending(stableId) != null

  fun begin(
    target: HttpUrl,
    endpoint: GatewayEndpoint = GatewayEndpoint.manual(target.host, target.port, true, target.encodedPath),
    replacement: GatewayCredentials? = null,
    existingGateways: List<GatewayRegistryEntry> = emptyList(),
    onCancelled: ((String, Boolean) -> Unit)? = null,
    prepareCleanup: (suspend (String) -> suspend () -> Unit)? = null,
  ): Attempt {
    checkMainThread()
    require(target.scheme == "https" && target.username.isEmpty() && target.password.isEmpty())
    require(gatewayProxyDestination(endpoint) == target)
    if (!isSupported()) throw BrowserProfilesUnavailableException()
    val origin = target.browserSessionOrigin()
    pendingByOrigin[origin]?.let { cancel(it) }
    check(origin !in pendingSignOuts.value && sessions[origin]?.live != false) { "Finish account cleanup before signing in." }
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
    val attempt = Attempt(target, endpoint, name, checkNotNull(profiles.cookies(name, true)), previouslyConfigured, replacement, onCancelled, prepareCleanup)
    attempts[name] = attempt
    pendingByOrigin[origin] = attempt
    return attempt
  }

  fun attempt(id: String?): Attempt? = id?.let(attempts::get)

  fun isAdmitted(attempt: Attempt): Boolean = sessions[attempt.origin]?.let { it.profileName == attempt.profileName && it.live } == true

  fun isCurrent(attempt: Attempt): Boolean = pendingByOrigin[attempt.origin] === attempt || isAdmitted(attempt)

  private suspend fun acceptVerified(
    attempt: Attempt,
    epoch: CookieEpoch,
    proofIsCurrent: () -> Boolean,
  ): Boolean {
    checkMainThread()
    val origin = attempt.origin
    if (attempt.admitted(epoch)) return true

    fun current() = pendingByOrigin[origin] === attempt && attempt.credentialEpoch === epoch && proofIsCurrent()
    if (!current()) return false
    val stableId = attempt.endpoint.stableId
    attempt.cookies.flush()
    check(prefs.saveBrowserSessionProfile(origin, attempt.profileName)) { "Could not prepare the browser session securely." }
    val cleanup =
      attempt.prepareCleanup?.let { prepare ->
        val keepScope = stableId + ".browser." + attempt.profileName + "." + epoch.id
        withContext(Dispatchers.Default) { prepare(keepScope) }
      }
    if (!current()) return false
    val replacement = attempt.replacement
    check(prefs.commitBrowserSession(stableId, attempt.profileName, epoch.id, replacement, pendingCleanup = cleanup != null)) { "Could not save the browser session securely." }
    if (cleanup != null) {
      withContext(Dispatchers.Default) { cleanup() }
      if (!current()) {
        if (pendingByOrigin[origin] === attempt) cancel(attempt, restoreDirect = false)
        return false
      }
      prefs.finishBrowserCleanup(attempt.profileName)
      attempt.prepareCleanup = null
    }
    replacement?.setupTlsFingerprint?.let { prefs.promoteGatewaySetupTlsFingerprint(stableId, it) }
    attempt.replacement = null
    pendingByOrigin.remove(origin, attempt)
    attempt.onCancelled = null
    sessions.put(origin, Session(attempt.profileName, attempt.cookies, epoch.id))?.let(::retire)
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
    attempt.prepareCleanup = null
    attempt.replacement = null
    val origin = attempt.origin
    if (pendingByOrigin.remove(origin, attempt)) {
      var restored = false
      try {
        if (prefs.pendingBrowserCleanup(attempt.profileName) != null) {
          check(prefs.saveBrowserSessionProfile(origin, "", pendingSignOut = true))
          publishSessions()
        } else if (restoreDirect && !attempt.previouslyConfigured && prefs.saveBrowserSessionProfile(origin, null)) {
          restored = configuredOrigins.remove(origin)
        }
      } finally {
        attempt.onCancelled?.invoke(attempt.profileName, restored)
        attempt.onCancelled = null
      }
    }
    if (attempt.admission.complete(false)) deleteProfile(attempt.profileName, attempt.cookies)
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
    participates: (String) -> Boolean = { prefs.usesBrowserIdentity(it, isPending(it)) },
  ) {
    if (configuredOrigins.isEmpty()) return
    val forgotten = entries.firstOrNull { it.stableId == stableId } ?: return
    val origin = forgotten.copy(tls = true).browserOrigin() ?: return
    if (origin !in configuredOrigins) return
    withContext(Dispatchers.Main.immediate) { pending(stableId)?.let { cancel(it) } }
    if (entries.any { it.stableId != stableId && it.browserOrigin() == origin && participates(it.stableId) }) return
    withContext(Dispatchers.Main.immediate) { retireOrigin(origin, forget = true) }
  }

  private fun retireOrigin(
    origin: String,
    forget: Boolean,
    pendingCleanup: Boolean = false,
  ) {
    checkMainThread()
    pendingByOrigin[origin]?.let { cancel(it, restoreDirect = false) }
    sessions[origin]?.live = false
    check(prefs.saveBrowserSessionProfile(origin, if (forget) null else "", pendingSignOut = pendingCleanup)) { "Could not remove the saved browser session. Try again." }
    sessions.remove(origin)?.let(::retire)
    if (forget) configuredOrigins.remove(origin) else configuredOrigins.add(origin)
    publishSessions()
  }

  fun authorization(endpoint: GatewayEndpoint): GatewayIngressAuthorization? {
    if (configuredOrigins.isEmpty()) return null
    val upgrade = buildGatewayWebSocketUrl(endpoint.host, endpoint.port, true, endpoint.contextPath)
    val url =
      Request
        .Builder()
        .url(upgrade)
        .build()
        .url
    val origin = url.browserSessionOrigin()
    if (origin !in configuredOrigins) return null
    val attempt = pendingByOrigin[origin]
    if (attempt?.endpoint?.stableId == endpoint.stableId && attempt.matches(url)) return pendingGrant(url, attempt)
    if (prefs.usesDirectGatewayLogin(endpoint.stableId)) return null
    val session = sessions[origin]?.takeUnless { prefs.hasStagedProxyEdit(endpoint.stableId) }
    return BrowserSessionAuthorization(
      origin = url,
      credentialEpoch = session?.let { if (it.credentialEpoch == it.profileName) it.profileName else it.profileName + "." + it.credentialEpoch },
      cookies = { requestUrl -> session?.cookies?.getCookie(requestUrl.toString()) },
      isCurrent = { session != null && session.live && sessions[origin] === session && !prefs.usesDirectGatewayLogin(endpoint.stableId) },
      receiveCookies = { requestUrl, headers -> session?.cookies?.storeResponse(requestUrl, headers) },
    )
  }

  private fun Attempt.admitted(epoch: CookieEpoch): Boolean = sessions[origin]?.let { it.live && it.profileName == profileName && it.credentialEpoch == epoch.id } == true

  private fun pendingGrant(
    target: HttpUrl,
    attempt: Attempt,
  ): GatewayIngressAuthorization {
    val cookies = attempt.cookies
    var epoch = attempt.epochFor(cookies.getCookie(target.toString()))
    val responseCookies = mutableListOf<String>()

    fun current() =
      attempt.credentialEpoch === epoch &&
        (attempt.admitted(epoch) || (pendingByOrigin[attempt.origin] === attempt && epoch.cookie == cookies.getCookie(target.toString())))
    val browser =
      BrowserSessionAuthorization(
        origin = target,
        credentialEpoch = attempt.profileName + "." + epoch.id,
        isCurrent = ::current,
        cookies = { if (attempt.admitted(epoch)) cookies.getCookie(it.toString()) else epoch.cookie },
        receiveCookies = { url, headers ->
          if (attempt.admitted(epoch)) cookies.storeResponse(url, headers) else synchronized(attempt) { responseCookies.addAll(headers) }
        },
      )
    return object : GatewayIngressAuthorization by browser {
      override val pendingBrowserProfile = attempt.profileName
      override val retryRotatedCookie: Boolean
        get() = attempt.credentialEpoch?.let { it !== epoch && it.id == epoch.id && isCurrent(attempt) } == true

      override fun authorizeHttp(request: Request): Request {
        if (!attempt.admitted(epoch)) throw GatewayExternalAuthorizationException()
        return browser.authorizeHttp(request)
      }

      override suspend fun admitGatewayRole(
        role: String,
        isCurrentNative: () -> Boolean,
      ): Boolean {
        if (!isCurrentNative()) return false
        synchronized(attempt) {
          if (!current()) return false
          if (responseCookies.isNotEmpty()) {
            cookies.storeResponse(target, responseCookies)
            responseCookies.clear()
            val updated = cookies.getCookie(target.toString())
            if (updated != epoch.cookie) {
              epoch = CookieEpoch(updated, epoch.id)
              attempt.credentialEpoch = epoch
            }
          }
        }
        if (role != "operator") return true
        return withContext(Dispatchers.Main.immediate) { acceptVerified(attempt, epoch) { current() && isCurrentNative() } }
      }

      override suspend fun onBootstrapPairing(isCurrentNative: () -> Boolean) {
        withContext(Dispatchers.Main.immediate) {
          if (current() && !attempt.admitted(epoch) && isCurrentNative() && attempts.remove(attempt.profileName, attempt)) attempt.pairing.complete(Unit)
        }
      }
    }
  }

  private fun CookieManager.storeResponse(
    url: HttpUrl,
    headers: List<String>,
  ) {
    for (header in headers) setCookie(url.toString(), header)
    if (headers.isNotEmpty()) flush()
  }

  private fun retire(session: Session) {
    session.live = false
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
    val owned = names.filter { it.startsWith("openclaw-proxy-") }
    owned.filter { it !in retained }.forEach { deleteProfile(it) }
    if (owned.isEmpty()) prefs.recordNoBrowserProfiles()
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
