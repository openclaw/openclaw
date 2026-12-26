package ai.openclaw.app.gateway

import ai.openclaw.app.GatewayCredentials
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gatewayRegistryEntry
import android.content.Context
import android.webkit.CookieManager
import android.webkit.RoboCookieManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID

internal fun Request.rotation(status: Int) =
  okhttp3.Response
    .Builder()
    .request(this)
    .protocol(okhttp3.Protocol.HTTP_1_1)
    .code(status)
    .message("OK")
    .addHeader("Set-Cookie", "session=rotated; Secure")
    .build()

internal fun NodeApp.browserTestPrefs(): SecurePrefs =
  prefs.also {
    ReflectionHelpers.setField(it, "securePrefsOverride", getSharedPreferences("browser-${UUID.randomUUID()}", Context.MODE_PRIVATE))
  }

internal fun withBrowserRuntime(
  prefs: SecurePrefs,
  owner: ReverseProxyBrowserSessions,
  block: (NodeRuntime) -> Unit,
) {
  val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
  try {
    block(runtime)
  } finally {
    closeNodeRuntimeTestFixture(runtime)
  }
}

internal suspend fun ReverseProxyBrowserSessions.admitBrowserOperator(
  login: ReverseProxyBrowserSessions.Attempt,
  endpoint: GatewayEndpoint,
  cookie: String = "session=synthetic",
): GatewayIngressAuthorization {
  val target = gatewayProxyDestination(endpoint)
  login.cookies.setCookie(target.toString(), cookie)
  val grant = checkNotNull(authorization(endpoint))
  grant.authorizeUpgrade(Request.Builder().url(target).build())
  assertTrue(grant.admitGatewayRole("operator") { true })
  return grant
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BrowserSessionLifecycleTest {
  private val backend = Profiles()
  private val prefs by lazy {
    val context = RuntimeEnvironment.getApplication()
    SecurePrefs(context, context.getSharedPreferences("browser-owner-${UUID.randomUUID()}", Context.MODE_PRIVATE))
  }
  private val owner by lazy { openSessions() }

  private fun openSessions() = ReverseProxyBrowserSessions(prefs, backend)

  @Test
  fun canonicalBrowserUrlRetainsTheConfirmedIpv6GatewayIdentity() {
    val saved = GatewayEndpoint.manual("2001:0db8:0:0:0:0:0:1", 8443, true, "/team%20space")
    val login = owner.begin(gatewayProxyDestination(saved), saved)
    assertEquals("2001:db8::1", login.target.host)
    assertEquals(saved.stableId, login.endpoint.stableId)
    assertEquals("/team%20space", login.endpoint.contextPath)
    owner.cancel(login)
  }

  @Test fun onlyTheReviewedMountMayAdmitAPendingBrowserSession() =
    runBlocking {
      val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/sibling")
      val otherRequest = Request.Builder().url(target.resolve("/sibling")!!).build()
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val pending = checkNotNull(owner.authorization(endpoint))
      pending.authorizeUpgrade(request)
      val other = checkNotNull(owner.authorization(sibling))
      assertTrue(runCatching { other.authorizeUpgrade(otherRequest) }.exceptionOrNull() is GatewayExternalAuthorizationException)
      assertFalse(other.admitGatewayRole("operator") { true })
      assertFalse(login.admission.isCompleted)
      assertTrue(pending.admitGatewayRole("operator") { true })
      assertEquals("session=synthetic", checkNotNull(owner.authorization(sibling)).authorizeUpgrade(otherRequest).header("Cookie"))
    }

  @Test
  fun cancellingFirstSignInRestoresDirectAccessButNeverRestoresAReplacedAccount() {
    owner.cancel(owner.begin(target))
    assertEquals(null, owner.authorization(endpoint))
    assertEquals(null, openSessions().authorization(endpoint))
    owner.signOut(target)
    owner.cancel(owner.begin(target))
    assertEquals("", prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
    assertTrue(runCatching { owner.authorization(endpoint)?.authorizeHttp(request) }.exceptionOrNull() is GatewayExternalAuthorizationException)
  }

  @Test
  fun interruptedFirstEnrollmentKeepsThePairedDirectGatewayOnRestart() {
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    val login = owner.begin(target, existingGateways = prefs.gatewayRegistry.entries.value)
    assertEquals(login.profileName, owner.authorization(endpoint)?.pendingBrowserProfile)
    val restarted = openSessions()
    assertFalse(login.profileName in backend.names())
    assertEquals(null, restarted.authorization(endpoint))
    assertFalse(restarted.hasSession(target))
  }

  @Test
  fun interruptedAccountCleanupCannotPublishTheNewProfileAfterRestart() {
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    var restoredDuringCleanup: Boolean? = null
    val login =
      owner.begin(target) {
        withContext(Dispatchers.Main.immediate) {
          restoredDuringCleanup = openSessions().hasSession(target)
        }
        error("Cleanup interrupted")
      }
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    drainWithMainLooper {
      grant.authorizeUpgrade(request)
      assertEquals("Cleanup interrupted", runCatching { grant.admitGatewayRole("operator") { true } }.exceptionOrNull()?.message)
    }
    assertEquals(false, restoredDuringCleanup)
    assertFalse(owner.isAdmitted(login))
    val restarted = openSessions()
    assertFalse(restarted.hasSession(target))
    assertEquals(null, restarted.authorization(endpoint))
  }

  @Test
  fun interruptedVerifiedSignInResumesCleanupBeforePublishingTheBrowserProfile() {
    val id = endpoint.stableId
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    val store = DeviceAuthStore(prefs)
    assertTrue(store.saveToken(id, "device", "operator", "previous"))
    val replacement = GatewayCredentials(token = "verified")
    val login =
      owner.begin(target, endpoint, replacement, prefs.gatewayRegistry.entries.value) { scope ->
        {
          assertTrue(store.saveToken(scope, "device", "operator", "fresh"))
          error("Cleanup interrupted")
        }
      }
    drainWithMainLooper {
      assertEquals("Cleanup interrupted", runCatching { owner.admitBrowserOperator(login, endpoint) }.exceptionOrNull()?.message)
    }
    assertEquals(replacement, prefs.loadGatewayCredentials(id))
    val restored = openSessions()
    assertFalse(restored.hasSession(target))
    assertThrows(GatewayExternalAuthorizationException::class.java) { checkNotNull(restored.authorization(endpoint)).requireCurrent(request) }
    withBrowserRuntime(prefs, restored) {
      drainWithMainLooper { withTimeout(5_000) { restored.signedInOrigins.first { target.browserSessionOrigin() in it } } }
      val active = checkNotNull(restored.authorization(endpoint))
      assertNull(store.loadToken(id, "device", "operator"))
      assertEquals("fresh", store.loadToken(active.deviceCredentialScope(id), "device", "operator"))
      assertEquals("session=synthetic", active.authorizeHttp(request).header("Cookie"))
      assertTrue(openSessions().hasSession(target))
    }
  }

  @Test fun failedCleanupCannotEnableDirectLogin() = checkInterruptedProxyEdit(null)

  @Test fun failedCleanupCannotEnableBasicLogin() = checkInterruptedProxyEdit(GatewayProxyCredentials("synthetic", "synthetic"))

  private fun checkInterruptedProxyEdit(credentials: GatewayProxyCredentials?) {
    withBrowserRuntime(prefs, owner) { runtime ->
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val login = owner.begin(target)
      runBlocking { owner.admitBrowserOperator(login, endpoint) }
      owner.cancel(login)
      var attempts = 0
      drainWithMainLooper {
        val result =
          runtime.updateGatewayProxyCredentials(endpoint, credentials, clearComposer = {
            attempts++
            error("Cleanup interrupted")
          })
        assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
        assertFalse(prefs.hasGatewayProxyCredentials(endpoint.stableId))
        assertEquals(GatewayProxySaveResult.FAILED, result)
      }
      val restarted = openSessions()
      assertTrue(restarted.hasSession(target))
      assertEquals("session=synthetic", checkNotNull(restarted.authorization(endpoint)).authorizeHttp(request).header("Cookie"))
      drainWithMainLooper {
        assertEquals(GatewayProxySaveResult.SAVED, runtime.updateGatewayProxyCredentials(endpoint, credentials, clearComposer = { attempts++ }))
      }
      assertEquals(2, attempts)
      assertFalse(owner.hasSession(target))
    }
  }

  @Test fun basicOnlySiblingCannotKeepTheLastBrowserProfile() =
    runBlocking {
      val basic = GatewayEndpoint.manual(target.host, target.port, true, "/basic")
      val credentials = GatewayProxyCredentials("synthetic", "synthetic")
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(basic, credentials))
      val login = owner.begin(target)
      owner.admitBrowserOperator(login, endpoint)
      owner.cancel(login)
      owner.forgetGateway(endpoint.stableId, listOf(endpoint, basic).map { gatewayRegistryEntry(it, null) })
      assertFalse(owner.hasSession(target))
      assertFalse(login.profileName in backend.names())
      assertTrue(prefs.hasGatewayProxyCredentials(basic.stableId))
    }

  @Test
  fun coldStartAsksWebViewOnlyWhileABrowserProfileMayExist() {
    var asked = 0
    var deletable = true
    val counting =
      object : BrowserProfileAccess by backend {
        override fun supported() = true.also { asked++ }

        override fun delete(name: String) = if (deletable) backend.delete(name) else error("profile is still loaded")
      }

    fun coldStart(): ReverseProxyBrowserSessions {
      asked = 0
      return ReverseProxyBrowserSessions(prefs, counting)
    }

    backend.cookies("openclaw-proxy-before-update", true)
    coldStart()
    assertEquals("The first start after an update has to look for leftovers", 1, asked)
    assertTrue(backend.names().isEmpty())
    coldStart()
    assertEquals("A start that deleted something has to be confirmed", 1, asked)
    val clean = coldStart()
    assertEquals(0, asked)

    deletable = false
    val login = clean.begin(target)
    clean.cancel(login)
    assertTrue(prefs.loadBrowserSessionProfiles().isEmpty())
    coldStart()
    assertTrue("A failed cleanup must be retried", login.profileName in backend.names())
    deletable = true
    coldStart()
    assertEquals(1, asked)
    assertFalse(login.profileName in backend.names())
    coldStart()
    assertEquals(1, asked)
    val confirmed = coldStart()
    assertEquals(0, asked)

    val interrupted = confirmed.begin(target)
    val restarted = coldStart()
    assertFalse("A sign-in cut off by a restart must be cleaned up", interrupted.profileName in backend.names())
    runBlocking { restarted.admitBrowserOperator(restarted.begin(target, endpoint), endpoint) }
    repeat(2) {
      assertTrue("A saved sign-in must be restored on every start", coldStart().hasSession(target))
      assertEquals(1, asked)
    }

    coldStart().signOut(target)
    coldStart()
    assertEquals(1, asked)
    val signedOut = coldStart()
    assertEquals(0, asked)
    assertTrue("A signed-out gateway keeps its browser identity", signedOut.hasConfiguredOrigins())
    assertFalse(signedOut.hasSession(target))
  }

  @Test fun loadedProfileLosesCookiesBeforeDeletionCanBeRetriedOnColdStart() =
    runBlocking {
      val loaded =
        object : BrowserProfileAccess by backend {
          override fun delete(name: String) = error("profile is still loaded")
        }
      val loadedOwner = ReverseProxyBrowserSessions(prefs, loaded)
      val login = loadedOwner.begin(target)
      loadedOwner.admitBrowserOperator(login, endpoint)
      loadedOwner.cancel(login)
      loadedOwner.forgetGateway(endpoint.stableId, listOf(gatewayRegistryEntry(endpoint, null)))
      assertFalse(login.cookies.hasCookies())
      assertTrue(login.profileName in backend.names())
      assertTrue(prefs.loadBrowserSessionProfiles().isEmpty())
      openSessions()
      assertFalse(login.profileName in backend.names())
    }

  @Test
  fun replacementSetupStaysProvisionalAndCannotRestoreASpentBootstrap() {
    val previous = GatewayCredentials(token = "synthetic-original")
    val pin = "aa".repeat(32)
    val replacement = GatewayCredentials(bootstrapToken = "synthetic-replacement", setupTlsFingerprint = pin)
    withBrowserRuntime(prefs, owner) { runtime ->
      prefs.saveGatewayCredentials(endpoint.stableId, previous)
      val dismissed = owner.begin(target, endpoint, replacement)
      val stale = checkNotNull(runtime.resolveGatewayConnectAuth(endpoint).bootstrapHandoff)
      owner.cancel(dismissed)
      assertFalse(stale.complete())
      assertEquals(previous.token, runtime.resolveGatewayConnectAuth(endpoint).token)
      val login = owner.begin(target, endpoint, replacement)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val staged = runtime.resolveGatewayConnectAuth(endpoint)
      assertEquals(replacement.bootstrapToken, staged.bootstrapToken)
      assertEquals(null, staged.token)
      assertFalse(checkNotNull(staged.bootstrapHandoff).allowStoredTokenRecovery)
      val grant = checkNotNull(owner.authorization(endpoint))
      runBlocking {
        grant.authorizeUpgrade(request)
        assertTrue(grant.admitGatewayRole("node") { true })
        assertTrue(checkNotNull(staged.bootstrapHandoff).complete())
        assertEquals(previous, prefs.loadGatewayCredentials(endpoint.stableId))
        assertEquals(null, runtime.resolveGatewayConnectAuth(endpoint).bootstrapToken)
        assertTrue(grant.admitGatewayRole("operator") { true })
      }
      assertEquals(GatewayCredentials(), prefs.loadGatewayCredentials(endpoint.stableId))
      assertEquals(pin, prefs.loadGatewayTlsFingerprint(endpoint.stableId))
      owner.cancel(login)
    }
  }

  @Test
  fun forgetRetiresThePendingMountEvenWhenTheOriginStillHasAnotherGateway() {
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/retained")
    val entries = listOf(endpoint, sibling).map { gatewayRegistryEntry(it, null) }
    val login = owner.begin(target, endpoint, GatewayCredentials(bootstrapToken = "synthetic"))
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    runBlocking {
      grant.authorizeUpgrade(request)
      grant.onBootstrapPairing { true }
      owner.forgetGateway(endpoint.stableId, entries)
      assertFalse(owner.isCurrent(login))
      assertEquals(null, login.replacement)
      assertFalse(grant.admitGatewayRole("operator") { true })
    }
    assertFalse(login.profileName in backend.names())
    assertFalse(owner.hasSession(target))
  }

  @Test
  fun freshDirectSetupRetiresAnOlderBrowserPairingForTheSameGateway() {
    val direct = GatewayCredentials(bootstrapToken = "synthetic-fresh")
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    val stale = owner.begin(target, endpoint, GatewayCredentials(bootstrapToken = "synthetic-stale"), prefs.gatewayRegistry.entries.value)
    stale.cookies.setCookie(target.toString(), "session=synthetic")
    val browser = checkNotNull(owner.authorization(endpoint))
    withBrowserRuntime(prefs, owner) { runtime ->
      drainWithMainLooper {
        browser.authorizeUpgrade(request)
        browser.onBootstrapPairing { true }
        assertTrue(stale.pairing.isCompleted)
        val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
        val auth = NodeRuntime.GatewayConnectAuth(null, direct.bootstrapToken, null)
        assertTrue(
          runtime.configureGatewayAndConnect(endpoint, auth, operation, replaceAuth = true, clearComposer = {}) {
            prefs.saveGatewayCredentials(endpoint.stableId, direct)
          },
        )
        assertEquals(direct.bootstrapToken, runtime.resolveGatewayConnectAuth(endpoint).bootstrapToken)
        assertFalse(browser.admitGatewayRole("operator") { true })
      }
      assertFalse(owner.isCurrent(stale))
      assertEquals(null, owner.authorization(endpoint))
    }
  }

  @Test
  fun choosingNoneDuringPairingInvalidatesThePendingGrant() {
    withBrowserRuntime(prefs, owner) { runtime ->
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      drainWithMainLooper {
        grant.authorizeUpgrade(request)
        grant.onBootstrapPairing { true }
        assertTrue(login.pairing.isCompleted)
        assertEquals(GatewayProxySaveResult.SAVED, runtime.updateGatewayProxyCredentials(endpoint, null))
        assertFalse(grant.admitGatewayRole("operator") { true })
      }
      assertFalse(owner.isCurrent(login))
      assertEquals(null, owner.authorization(endpoint))
      assertFalse(login.profileName in backend.names())
    }
  }

  @Test
  fun choosingNoneOptsOnlyTheReviewedMountOutOfSharedBrowserAuthentication() {
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/sibling")
    val entries = listOf(endpoint, sibling).map { gatewayRegistryEntry(it, null) }
    entries.forEach { prefs.gatewayRegistry.upsert(it) }
    val login = owner.begin(target)
    runBlocking { owner.admitBrowserOperator(login, endpoint) }
    owner.cancel(login)
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    assertEquals(null, owner.authorization(endpoint))
    val restored = openSessions()
    assertEquals(null, restored.authorization(endpoint))
    val siblingRequest = Request.Builder().url(gatewayProxyDestination(sibling)).build()
    assertEquals("session=synthetic", checkNotNull(restored.authorization(sibling)).authorizeHttp(siblingRequest).header("Cookie"))
    runBlocking { restored.forgetGateway(sibling.stableId, entries) }
    assertFalse(restored.hasSession(target))
    val replacement = restored.begin(target, endpoint)
    runBlocking { restored.admitBrowserOperator(replacement, endpoint, "session=replacement") }
    restored.cancel(replacement)
    assertEquals("session=replacement", checkNotNull(restored.authorization(endpoint)).authorizeHttp(request).header("Cookie"))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    assertTrue(prefs.clearGatewayProxyCredentials(endpoint.stableId))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
  }

  @Test
  fun upgradingASavedDirectMountToHttpsDoesNotJoinTheSiblingBrowserAccount() {
    val http = GatewayEndpoint.manual("127.0.0.1", 18789, false, "/direct")
    val https = http.copy(tlsEnabled = true)
    val sibling = GatewayEndpoint.manual(http.host, http.port, true, "/browser")
    for (route in listOf(http, sibling)) prefs.gatewayRegistry.upsert(gatewayRegistryEntry(route, null))
    withBrowserRuntime(prefs, owner) { runtime ->
      val login = owner.begin(gatewayProxyDestination(sibling), sibling, existingGateways = prefs.gatewayRegistry.entries.value)
      runBlocking { owner.admitBrowserOperator(login, sibling) }
      owner.cancel(login)
      drainWithMainLooper {
        val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
        assertTrue(
          runtime.configureGatewayAndConnect(https, null, operation, replaceAuth = false, clearComposer = {}) {
            prefs.gatewayRegistry.upsert(gatewayRegistryEntry(https, null))
          },
        )
      }
      assertNull(owner.authorization(https))
      assertNull(openSessions().authorization(https))
      assertTrue(owner.hasSession(gatewayProxyDestination(sibling)))
    }
  }

  @Test
  fun operatorAdmissionRetiresOnlyOldDataAndPreservesFreshSetupRoles() {
    val store = DeviceAuthStore(prefs)
    val cleared = mutableListOf<String>()
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/second")
    val basic = GatewayEndpoint.manual(target.host, target.port, true, "/basic")
    val other = GatewayEndpoint.manual(target.host, 9443, true)
    withBrowserRuntime(prefs, owner) { runtime ->
      for (entry in listOf(endpoint, sibling, basic, other)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(entry, null))
        assertTrue(store.saveToken(entry.stableId, "device", "operator", "synthetic-direct"))
      }
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(basic, GatewayProxyCredentials("synthetic", "synthetic")))
      val login = owner.begin(target, endpoint) { keep -> runtime.browserAccountCleanup(target, endpoint.stableId, keep) { cleared.add(it) } }
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      val scope = grant.deviceCredentialScope(endpoint.stableId)
      drainWithMainLooper {
        grant.authorizeUpgrade(request)
        assertTrue(grant.admitGatewayRole("node") { true })
        assertFalse(owner.isAdmitted(login))
        assertFalse(login.admission.isCompleted)
        for (role in listOf("node", "operator")) assertTrue(store.saveToken(scope, "device", role, "synthetic-new"))
        assertTrue(cleared.isEmpty())
        assertFalse(grant.admitGatewayRole("operator") { false })
        assertTrue(cleared.isEmpty())
        assertTrue(grant.admitGatewayRole("operator") { true })
        assertTrue(grant.admitGatewayRole("operator") { true })
        assertTrue(login.admission.await())
      }
      assertEquals(1, backend.names().size)
      assertEquals(listOf(endpoint.stableId, sibling.stableId).sorted(), cleared.sorted())
      for (entry in listOf(endpoint, sibling)) assertEquals(null, store.loadToken(entry.stableId, "device", "operator"))
      for (entry in listOf(other, basic)) assertEquals("synthetic-direct", store.loadToken(entry.stableId, "device", "operator"))
      for (role in listOf("node", "operator")) assertEquals("synthetic-new", store.loadToken(scope, "device", role))
      owner.cancel(login)
      assertTrue(owner.hasSession(target))
    }
  }

  @Test
  fun forgettingAnEndpointAfterItChangedToHttpRetiresItsFormerHttpsProfile() {
    val local = GatewayEndpoint.manual("127.0.0.1", 8443, true, "/team")
    val url = gatewayProxyDestination(local)
    val login = owner.begin(url)
    runBlocking {
      owner.admitBrowserOperator(login, local)
      owner.cancel(login)
      owner.forgetGateway(local.stableId, listOf(gatewayRegistryEntry(local.copy(tlsEnabled = false), null)))
    }
    assertFalse(owner.hasSession(url))
    assertFalse(openSessions().hasSession(url))
  }

  @Test
  fun forgettingOneMountKeepsTheRoleGrantsOfItsDottedSibling() {
    val store = DeviceAuthStore(prefs)
    val mount = GatewayEndpoint.manual(target.host, target.port, true, "/team").stableId
    val siblings = listOf("/team.dev", "/team.browser.openclaw-proxy-archive").map { GatewayEndpoint.manual(target.host, target.port, true, it) }
    siblings.forEach { prefs.gatewayRegistry.upsert(gatewayRegistryEntry(it, null)) }
    val epoch = ".browser.openclaw-proxy-profile.epoch"
    val retained = siblings.flatMap { listOf(it.stableId, it.stableId + epoch) }
    for (scope in listOf(mount, mount + epoch) + retained) {
      assertTrue(store.saveToken(scope, "device", "operator", "synthetic", listOf("operator.read")))
    }
    store.clearGateway(mount)
    for (scope in listOf(mount, mount + epoch)) assertEquals(null, store.loadEntry(scope, "device", "operator"))
    for (scope in retained) assertEquals(listOf("operator.read"), store.loadEntry(scope, "device", "operator")?.scopes)
  }

  @Test
  fun forgetOnlyRetiresTheLastSavedGatewayOnAnHttpsOrigin() {
    val sibling = GatewayEndpoint.manual(target.host, target.port, tlsEnabled = true, contextPath = "/second")
    val other = GatewayEndpoint.manual(target.host, 9443, tlsEnabled = true)
    for (gateway in listOf(endpoint, sibling, other)) prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway, null))
    val login = owner.begin(target)
    val grant = runBlocking { owner.admitBrowserOperator(login, endpoint) }
    owner.cancel(login)
    val otherTarget = target.newBuilder().port(other.port).build()
    val otherLogin = owner.begin(otherTarget)
    runBlocking { owner.admitBrowserOperator(otherLogin, other, "session=other") }
    owner.cancel(otherLogin)
    withBrowserRuntime(prefs, owner) { runtime ->
      drainWithMainLooper { assertTrue(runtime.forgetGateway(endpoint.stableId)) }
      assertTrue(owner.hasSession(target))
      assertEquals("session=synthetic", grant.authorizeHttp(request).header("Cookie"))
      drainWithMainLooper { assertTrue(runtime.forgetGateway(sibling.stableId)) }
      assertFalse(owner.hasSession(target))
      assertFalse(login.profileName in backend.names())
      assertFalse(target.browserSessionOrigin() in prefs.loadBrowserSessionProfiles())
      val reopened = openSessions()
      assertFalse(reopened.hasSession(target))
      assertTrue(reopened.hasSession(otherTarget))
      val retained = prefs.gatewayRegistry.entries.value
      assertEquals(other.stableId, retained.single().stableId)
    }
  }

  @Test fun supersededAttemptCannotAcceptOrDeleteTheNewProfile() =
    runBlocking {
      val old = owner.begin(target)
      old.cookies.setCookie(target.toString(), "session=old")
      val stale = checkNotNull(owner.authorization(endpoint))
      stale.authorizeUpgrade(request)
      val fresh = owner.begin(target)
      fresh.cookies.setCookie(target.toString(), "session=fresh")
      assertFalse(stale.admitGatewayRole("operator") { true })
      val current = checkNotNull(owner.authorization(endpoint))
      current.authorizeUpgrade(request)
      assertTrue(current.admitGatewayRole("operator") { true })
      owner.cancel(old)
      assertTrue(owner.isAdmitted(fresh))
      assertTrue(fresh.profileName in backend.names())
      assertEquals(fresh.profileName, prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
    }

  @Test
  fun localSignoutRemainsFailClosedAcrossOwnerRestartWithoutOpeningWebView() {
    val target = "https://gateway.example.test:8443/".toHttpUrl()
    val endpoint = GatewayEndpoint.manual(target.host, target.port)
    val owner = ReverseProxyBrowserSessions(prefs)
    assertNull(owner.authorization(endpoint))

    owner.signOut(target)
    assertFalse(owner.hasSession(target))
    assertEquals(mapOf(target.browserSessionOrigin() to ""), prefs.loadBrowserSessionProfiles())
    val restored = ReverseProxyBrowserSessions(prefs)
    val authorization = restored.authorization(endpoint)
    assertNotNull(authorization)
    assertThrows(GatewayExternalAuthorizationException::class.java) {
      requireNotNull(authorization).authorizeHttp(Request.Builder().url(target).build())
    }
    assertNull(restored.authorization(GatewayEndpoint.manual("other.example.test", target.port)))
  }

  @Test fun acceptedEpochSurvivesOwnerRestartAndSignoutStaysFailClosed() =
    runBlocking {
      val attempt = owner.begin(target)
      val original = owner.admitBrowserOperator(attempt, endpoint)
      owner.cancel(attempt)
      val reopened = openSessions()
      val restored = checkNotNull(reopened.authorization(endpoint))
      assertEquals(original.deviceCredentialScope(endpoint.stableId), restored.deviceCredentialScope(endpoint.stableId))
      assertEquals("session=synthetic", restored.authorizeUpgrade(request).header("Cookie"))
      reopened.signOut(target)
      val afterSignout = openSessions()
      assertFalse(afterSignout.hasSession(target))
      val signedOut = checkNotNull(afterSignout.authorization(endpoint))
      assertTrue(runCatching { signedOut.authorizeUpgrade(request) }.exceptionOrNull() is GatewayExternalAuthorizationException)
    }

  @Test fun nodeCookieRotationStaysProvisionalUntilTheOperatorUsesIt() =
    runBlocking {
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=initial")
      val node = checkNotNull(owner.authorization(endpoint))
      val stale = checkNotNull(owner.authorization(endpoint))
      assertEquals("session=initial", node.authorizeUpgrade(request).header("Cookie"))
      node.receiveResponse(request.rotation(101))
      assertTrue(node.admitGatewayRole("node") { true })
      node.onBootstrapPairing { true }
      assertFalse(owner.hasSession(target))
      val operator = checkNotNull(owner.authorization(endpoint))
      assertEquals("session=rotated", operator.authorizeUpgrade(request).header("Cookie"))
      assertEquals(node.deviceCredentialScope(endpoint.stableId), operator.deviceCredentialScope(endpoint.stableId))
      assertFalse(stale.admitGatewayRole("operator") { true })
      assertTrue(operator.admitGatewayRole("operator") { true })
      assertTrue(owner.isAdmitted(login))
    }

  @Test fun legacyAcceptedProfileKeepsRoleScopeAcrossCookieRotationAndRestart() {
    val name = "openclaw-proxy-legacy-accepted"
    checkNotNull(backend.cookies(name, true)).setCookie(target.toString(), "session=accepted")
    assertTrue(prefs.saveBrowserSessionProfile(target.browserSessionOrigin(), name))
    assertTrue(prefs.commitBrowserSession(endpoint.stableId, name, name))
    val grant = checkNotNull(openSessions().authorization(endpoint))
    val legacyScope = endpoint.stableId + ".browser." + name
    assertEquals(legacyScope, grant.deviceCredentialScope(endpoint.stableId))
    grant.receiveResponse(request.rotation(200))
    val restored = openSessions()
    val afterRestart = checkNotNull(restored.authorization(endpoint))
    assertEquals(legacyScope, afterRestart.deviceCredentialScope(endpoint.stableId))
    assertEquals("session=rotated", afterRestart.authorizeHttp(request).header("Cookie"))
    assertEquals(setOf(target.browserSessionOrigin()), restored.signedInOrigins.value)
  }

  @Test fun delayedUpgradeCannotRebindAnExistingEpochToNewCookies() =
    runBlocking {
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=account-a")
      val nodeA = checkNotNull(owner.authorization(endpoint))
      nodeA.authorizeUpgrade(request)
      assertTrue(nodeA.admitGatewayRole("node") { true })
      val delayedOperatorA = checkNotNull(owner.authorization(endpoint))
      login.cookies.setCookie(target.toString(), "session=account-b")
      assertFalse(nodeA.admitGatewayRole("operator") { true })
      assertFalse(owner.isAdmitted(login))
      val upgraded = runCatching { delayedOperatorA.authorizeUpgrade(request) }
      assertTrue("An authorization captured under A must refuse B before upgrade", upgraded.exceptionOrNull() is GatewayExternalAuthorizationException)
      val operatorB = checkNotNull(owner.authorization(endpoint))
      operatorB.authorizeUpgrade(request)
      assertFalse(operatorB.admitGatewayRole("operator") { false })
      assertEquals("", prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
      assertTrue(operatorB.admitGatewayRole("operator") { true })
      assertFalse(nodeA.admitGatewayRole("node") { true })
      assertFalse(nodeA.deviceCredentialScope(endpoint.stableId) == operatorB.deviceCredentialScope(endpoint.stableId))
    }

  internal class Profiles : BrowserProfileAccess {
    private val profiles = mutableMapOf<String, CookieManager>()

    override fun supported(): Boolean = true

    override fun cookies(
      name: String,
      create: Boolean,
    ): CookieManager? = if (create) profiles.getOrPut(name) { RoboCookieManager() } else profiles[name]

    override fun names(): Collection<String> = profiles.keys.toList()

    override fun delete(name: String) {
      profiles.remove(name)
    }
  }

  companion object {
    private val target = "https://gateway.example.test/".toHttpUrl()
    private val endpoint = GatewayEndpoint.manual(target.host, target.port, tlsEnabled = true)
    private val request = Request.Builder().url(target).build()
  }
}
