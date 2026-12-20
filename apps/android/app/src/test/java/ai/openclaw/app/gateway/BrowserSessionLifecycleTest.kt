package ai.openclaw.app.gateway

import ai.openclaw.app.GatewayCredentials
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gatewayRegistryEntry
import android.content.Context
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BrowserSessionLifecycleTest {
  @Test
  fun canonicalBrowserUrlRetainsTheConfirmedIpv6GatewayIdentity() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val saved = GatewayEndpoint.manual("2001:0db8:0:0:0:0:0:1", 8443, true, "/team%20space")
    val login = owner.begin(gatewayProxyDestination(saved), saved)
    assertEquals("2001:db8::1", login.target.host)
    assertEquals(saved.stableId, login.endpoint.stableId)
    assertEquals("/team%20space", login.endpoint.contextPath)
    owner.cancel(login)
  }

  @Test fun onlyTheReviewedMountMayAdmitAPendingBrowserSession() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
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
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    owner.cancel(owner.begin(target))
    assertEquals(null, owner.authorization(endpoint))
    assertEquals(null, ReverseProxyBrowserSessions(prefs, backend).authorization(endpoint))
    owner.signOut(target)
    owner.cancel(owner.begin(target))
    assertEquals("", prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
    assertTrue(runCatching { owner.authorization(endpoint)?.authorizeHttp(request) }.exceptionOrNull() is GatewayExternalAuthorizationException)
  }

  @Test
  fun interruptedFirstEnrollmentKeepsThePairedDirectGatewayOnRestart() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    val login = owner.begin(target, existingGateways = prefs.gatewayRegistry.entries.value)
    assertEquals(login.profileName, owner.authorization(endpoint)?.pendingBrowserProfile)
    val restarted = ReverseProxyBrowserSessions(prefs, backend)
    assertFalse(login.profileName in backend.names())
    assertEquals(null, restarted.authorization(endpoint))
    assertFalse(restarted.hasSession(target))
  }

  @Test
  fun interruptedAccountCleanupCannotPublishTheNewProfileAfterRestart() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    var restoredDuringCleanup: Boolean? = null
    val login =
      owner.begin(target) {
        withContext(Dispatchers.Main.immediate) {
          restoredDuringCleanup = ReverseProxyBrowserSessions(prefs, backend).hasSession(target)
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
    val restarted = ReverseProxyBrowserSessions(prefs, backend)
    assertFalse(restarted.hasSession(target))
    assertEquals(null, restarted.authorization(endpoint))
  }

  @Test fun failedCleanupCannotEnableDirectLogin() = checkInterruptedProxyEdit(null)

  @Test fun failedCleanupCannotEnableBasicLogin() = checkInterruptedProxyEdit(GatewayProxyCredentials("synthetic", "synthetic"))

  private fun checkInterruptedProxyEdit(credentials: GatewayProxyCredentials?) {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
    try {
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      runBlocking {
        grant.authorizeUpgrade(request)
        assertTrue(grant.admitGatewayRole("operator") { true })
      }
      owner.cancel(login)
      var attempts = 0
      drainWithMainLooper {
        val result =
          runCatching {
            runtime.updateGatewayProxyCredentials(endpoint, credentials, clearComposer = {
              attempts++
              error("Cleanup interrupted")
            })
          }
        assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
        assertFalse(prefs.hasGatewayProxyCredentials(endpoint.stableId))
        assertEquals(GatewayProxySaveResult.FAILED, result.getOrThrow())
      }
      val restarted = ReverseProxyBrowserSessions(prefs, backend)
      assertTrue(restarted.hasSession(target))
      assertEquals("session=synthetic", checkNotNull(restarted.authorization(endpoint)).authorizeHttp(request).header("Cookie"))
      drainWithMainLooper {
        assertEquals(GatewayProxySaveResult.SAVED, runtime.updateGatewayProxyCredentials(endpoint, credentials, clearComposer = { attempts++ }))
      }
      assertEquals(2, attempts)
      assertFalse(owner.hasSession(target))
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test fun basicOnlySiblingCannotKeepTheLastBrowserProfile() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
      val basic = GatewayEndpoint.manual(target.host, target.port, true, "/basic")
      val credentials = GatewayProxyCredentials("synthetic", "synthetic")
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(basic, credentials))
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      grant.authorizeUpgrade(request)
      assertTrue(grant.admitGatewayRole("operator") { true })
      owner.cancel(login)
      owner.forgetGateway(endpoint.stableId, listOf(endpoint, basic).map { gatewayRegistryEntry(it, null) })
      assertFalse(owner.hasSession(target))
      assertFalse(login.profileName in backend.names())
      assertTrue(prefs.hasGatewayProxyCredentials(basic.stableId))
    }

  @Test fun loadedProfileLosesCookiesBeforeDeletionCanBeRetriedOnColdStart() =
    runBlocking {
      val (prefs, backend) = fixture()
      val loaded =
        object : BrowserProfileAccess by backend {
          override fun delete(name: String) = error("profile is still loaded")
        }
      val owner = ReverseProxyBrowserSessions(prefs, loaded)
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      grant.authorizeUpgrade(request)
      assertTrue(grant.admitGatewayRole("operator") { true })
      owner.cancel(login)
      owner.forgetGateway(endpoint.stableId, listOf(gatewayRegistryEntry(endpoint, null)))
      assertFalse(login.cookies.hasCookies())
      assertTrue(login.profileName in backend.names())
      assertTrue(prefs.loadBrowserSessionProfiles().isEmpty())
      ReverseProxyBrowserSessions(prefs, backend)
      assertFalse(login.profileName in backend.names())
    }

  @Test
  fun replacementSetupStaysProvisionalAndCannotRestoreASpentBootstrap() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
    val previous = GatewayCredentials(token = "synthetic-original")
    val pin = "aa".repeat(32)
    val replacement = GatewayCredentials(bootstrapToken = "synthetic-replacement", setupTlsFingerprint = pin)
    try {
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
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun forgetRetiresThePendingMountEvenWhenTheOriginStillHasAnotherGateway() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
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
  fun choosingNoneDuringPairingInvalidatesThePendingGrant() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
    try {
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
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun choosingNoneOptsOnlyTheReviewedMountOutOfSharedBrowserAuthentication() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/sibling")
    val entries = listOf(endpoint, sibling).map { gatewayRegistryEntry(it, null) }
    entries.forEach { prefs.gatewayRegistry.upsert(it) }
    val login = owner.begin(target)
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    runBlocking {
      grant.authorizeUpgrade(request)
      assertTrue(grant.admitGatewayRole("operator") { true })
    }
    owner.cancel(login)
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    assertEquals(null, owner.authorization(endpoint))
    val restored = ReverseProxyBrowserSessions(prefs, backend)
    assertEquals(null, restored.authorization(endpoint))
    val siblingRequest = Request.Builder().url(gatewayProxyDestination(sibling)).build()
    assertEquals("session=synthetic", checkNotNull(restored.authorization(sibling)).authorizeHttp(siblingRequest).header("Cookie"))
    runBlocking { restored.forgetGateway(sibling.stableId, entries) }
    assertFalse(restored.hasSession(target))
    val replacement = restored.begin(target, endpoint)
    replacement.cookies.setCookie(target.toString(), "session=replacement")
    val verified = checkNotNull(restored.authorization(endpoint))
    runBlocking {
      verified.authorizeUpgrade(request)
      assertTrue(verified.admitGatewayRole("operator") { true })
    }
    restored.cancel(replacement)
    assertEquals("session=replacement", checkNotNull(restored.authorization(endpoint)).authorizeHttp(request).header("Cookie"))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
    assertTrue(prefs.clearGatewayProxyCredentials(endpoint.stableId))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
  }

  @Test
  fun operatorAdmissionRetiresOnlyOldDataAndPreservesFreshSetupRoles() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
    val store = DeviceAuthStore(prefs)
    val cleared = mutableListOf<String>()
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/second")
    val basic = GatewayEndpoint.manual(target.host, target.port, true, "/basic")
    val other = GatewayEndpoint.manual(target.host, 9443, true)
    try {
      for (entry in listOf(endpoint, sibling, basic, other)) {
        prefs.gatewayRegistry.upsert(gatewayRegistryEntry(entry, null))
        assertTrue(store.saveToken(entry.stableId, "device", "operator", "synthetic-direct"))
      }
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(basic, GatewayProxyCredentials("synthetic", "synthetic")))
      val login = owner.begin(target, endpoint) { keep -> runtime.clearBrowserAccount(target, keep) { cleared.add(it) } }
      login.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      val scope = grant.deviceCredentialScope(endpoint.stableId)
      drainWithMainLooper {
        grant.authorizeUpgrade(request)
        assertTrue(grant.admitGatewayRole("node") { true })
        for (role in listOf("node", "operator")) assertTrue(store.saveToken(scope, "device", role, "synthetic-new"))
        assertTrue(cleared.isEmpty())
        assertFalse(grant.admitGatewayRole("operator") { false })
        assertTrue(cleared.isEmpty())
        assertTrue(grant.admitGatewayRole("operator") { true })
        assertTrue(grant.admitGatewayRole("operator") { true })
      }
      assertEquals(listOf(endpoint.stableId, sibling.stableId).sorted(), cleared.sorted())
      for (entry in listOf(endpoint, sibling)) assertEquals(null, store.loadToken(entry.stableId, "device", "operator"))
      for (entry in listOf(other, basic)) assertEquals("synthetic-direct", store.loadToken(entry.stableId, "device", "operator"))
      for (role in listOf("node", "operator")) assertEquals("synthetic-new", store.loadToken(scope, "device", role))
      owner.cancel(login)
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test
  fun forgettingAnEndpointAfterItChangedToHttpRetiresItsFormerHttpsProfile() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val local = GatewayEndpoint.manual("127.0.0.1", 8443, true, "/team")
    val url = gatewayProxyDestination(local)
    val login = owner.begin(url)
    login.cookies.setCookie(url.toString(), "session=synthetic")
    runBlocking {
      val grant = checkNotNull(owner.authorization(local))
      grant.authorizeUpgrade(Request.Builder().url(url).build())
      assertTrue(grant.admitGatewayRole("operator") { true })
      owner.cancel(login)
      owner.forgetGateway(local.stableId, listOf(gatewayRegistryEntry(local.copy(tlsEnabled = false), null)))
    }
    assertFalse(owner.hasSession(url))
    assertFalse(ReverseProxyBrowserSessions(prefs, backend).hasSession(url))
  }

  @Test
  fun forgettingOneMountKeepsTheRoleGrantsOfItsDottedSibling() {
    val (prefs, _) = fixture()
    val store = DeviceAuthStore(prefs)
    val mount = GatewayEndpoint.manual(target.host, target.port, true, "/team").stableId
    val sibling = GatewayEndpoint.manual(target.host, target.port, true, "/team.dev").stableId
    val epoch = ".browser.openclaw-proxy-profile.epoch"
    for (scope in listOf(mount, mount + epoch, sibling, sibling + epoch)) {
      assertTrue(store.saveToken(scope, "device", "operator", "synthetic", listOf("operator.read")))
    }
    store.clearGateway(mount)
    for (scope in listOf(mount, mount + epoch)) assertEquals(null, store.loadEntry(scope, "device", "operator"))
    for (scope in listOf(sibling, sibling + epoch)) assertEquals(listOf("operator.read"), store.loadEntry(scope, "device", "operator")?.scopes)
  }

  @Test
  fun forgetOnlyRetiresTheLastSavedGatewayOnAnHttpsOrigin() {
    val (prefs, backend) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val sibling = GatewayEndpoint.manual(target.host, target.port, tlsEnabled = true, contextPath = "/second")
    val other = GatewayEndpoint.manual(target.host, 9443, tlsEnabled = true)
    for (gateway in listOf(endpoint, sibling, other)) prefs.gatewayRegistry.upsert(gatewayRegistryEntry(gateway, null))
    val login = owner.begin(target)
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    runBlocking {
      grant.authorizeUpgrade(request)
      assertTrue(grant.admitGatewayRole("operator") { true })
    }
    owner.cancel(login)
    val otherTarget = target.newBuilder().port(other.port).build()
    val otherLogin = owner.begin(otherTarget)
    otherLogin.cookies.setCookie(otherTarget.toString(), "session=other")
    runBlocking {
      val otherGrant = checkNotNull(owner.authorization(other))
      otherGrant.authorizeUpgrade(Request.Builder().url(otherTarget).build())
      assertTrue(otherGrant.admitGatewayRole("operator") { true })
    }
    owner.cancel(otherLogin)
    val runtime = NodeRuntime(RuntimeEnvironment.getApplication(), prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner)
    try {
      drainWithMainLooper { assertTrue(runtime.forgetGateway(endpoint.stableId)) }
      assertTrue(owner.hasSession(target))
      assertEquals("session=synthetic", grant.authorizeHttp(request).header("Cookie"))
      drainWithMainLooper { assertTrue(runtime.forgetGateway(sibling.stableId)) }
      assertFalse(owner.hasSession(target))
      assertFalse(login.profileName in backend.names())
      assertFalse(target.browserSessionOrigin() in prefs.loadBrowserSessionProfiles())
      val reopened = ReverseProxyBrowserSessions(prefs, backend)
      assertFalse(reopened.hasSession(target))
      assertTrue(reopened.hasSession(otherTarget))
      val retained = prefs.gatewayRegistry.entries.value
      assertEquals(other.stableId, retained.single().stableId)
    } finally {
      closeNodeRuntimeTestFixture(runtime)
    }
  }

  @Test fun supersededAttemptCannotAcceptOrDeleteTheNewProfile() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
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

  @Test fun cookieChangeOrRetiredNativeAttemptCannotCommitLogin() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
      val attempt = owner.begin(target)
      attempt.cookies.setCookie(target.toString(), "session=first")
      val grant = checkNotNull(owner.authorization(endpoint))
      grant.authorizeUpgrade(request)
      attempt.cookies.setCookie(target.toString(), "session=second")
      assertFalse(grant.admitGatewayRole("operator") { true })
      assertFalse(owner.isAdmitted(attempt))
      val updated = checkNotNull(owner.authorization(endpoint))
      updated.authorizeUpgrade(request)
      assertFalse(updated.admitGatewayRole("operator") { false })
      assertEquals("", prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()])
    }

  @Test fun nodeGrantAndCookiesAreNotOperatorLoginButOperatorCommitIsIdempotent() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
      val attempt = owner.begin(target)
      attempt.cookies.setCookie(target.toString(), "session=synthetic")
      val grant = checkNotNull(owner.authorization(endpoint))
      grant.authorizeUpgrade(request)
      assertTrue(grant.admitGatewayRole("node") { true })
      assertFalse(owner.isAdmitted(attempt))
      assertFalse(attempt.admission.isCompleted)
      assertTrue(grant.admitGatewayRole("operator") { true })
      assertTrue(grant.admitGatewayRole("operator") { true })
      assertTrue(attempt.admission.await())
      assertEquals(1, backend.names().size)
      owner.cancel(attempt)
      assertTrue(owner.hasSession(target))
    }

  @Test fun acceptedEpochSurvivesOwnerRestartAndSignoutStaysFailClosed() =
    runBlocking {
      val (prefs, backend) = fixture()
      val first = ReverseProxyBrowserSessions(prefs, backend)
      val attempt = first.begin(target)
      attempt.cookies.setCookie(target.toString(), "session=synthetic")
      val original = checkNotNull(first.authorization(endpoint))
      original.authorizeUpgrade(request)
      assertTrue(original.admitGatewayRole("operator") { true })
      first.cancel(attempt)
      val reopened = ReverseProxyBrowserSessions(prefs, backend)
      val restored = checkNotNull(reopened.authorization(endpoint))
      assertEquals(original.deviceCredentialScope(endpoint.stableId), restored.deviceCredentialScope(endpoint.stableId))
      assertEquals("session=synthetic", restored.authorizeUpgrade(request).header("Cookie"))
      reopened.signOut(target)
      val afterSignout = ReverseProxyBrowserSessions(prefs, backend)
      assertFalse(afterSignout.hasSession(target))
      var denied = false
      try {
        checkNotNull(afterSignout.authorization(endpoint)).authorizeUpgrade(request)
      } catch (_: GatewayExternalAuthorizationException) {
        denied = true
      }
      assertTrue(denied)
    }

  @Test fun legacyAcceptedProfileKeepsRoleScopeAcrossCookieRotationAndRestart() {
    val (prefs, backend) = fixture()
    val name = "openclaw-proxy-legacy-accepted"
    checkNotNull(backend.cookies(name, true)).setCookie(target.toString(), "session=accepted")
    assertTrue(prefs.saveBrowserSessionProfile(target.browserSessionOrigin(), name))
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val grant = checkNotNull(owner.authorization(endpoint))
    val legacyScope = endpoint.stableId + ".browser." + name
    assertEquals(legacyScope, grant.deviceCredentialScope(endpoint.stableId))
    grant.receiveResponse(
      okhttp3.Response
        .Builder()
        .request(request)
        .protocol(okhttp3.Protocol.HTTP_1_1)
        .code(200)
        .message("OK")
        .addHeader("Set-Cookie", "session=rotated; Secure")
        .build(),
    )
    val restored = ReverseProxyBrowserSessions(prefs, backend)
    val afterRestart = checkNotNull(restored.authorization(endpoint))
    assertEquals(legacyScope, afterRestart.deviceCredentialScope(endpoint.stableId))
    assertEquals("session=rotated", afterRestart.authorizeHttp(request).header("Cookie"))
    assertEquals(setOf(target.browserSessionOrigin()), restored.signedInOrigins.value)
  }

  @Test fun delayedUpgradeCannotRebindAnExistingEpochToNewCookies() =
    runBlocking {
      val (prefs, backend) = fixture()
      val owner = ReverseProxyBrowserSessions(prefs, backend)
      val login = owner.begin(target)
      login.cookies.setCookie(target.toString(), "session=account-a")
      val nodeA = checkNotNull(owner.authorization(endpoint))
      nodeA.authorizeUpgrade(request)
      assertTrue(nodeA.admitGatewayRole("node") { true })
      val delayedOperatorA = checkNotNull(owner.authorization(endpoint))
      login.cookies.setCookie(target.toString(), "session=account-b")
      val upgraded = runCatching { delayedOperatorA.authorizeUpgrade(request) }
      assertTrue("An authorization captured under A must refuse B before upgrade", upgraded.exceptionOrNull() is GatewayExternalAuthorizationException)
      val operatorB = checkNotNull(owner.authorization(endpoint))
      operatorB.authorizeUpgrade(request)
      assertTrue(operatorB.admitGatewayRole("operator") { true })
      assertFalse(nodeA.admitGatewayRole("node") { true })
      assertFalse(nodeA.deviceCredentialScope(endpoint.stableId) == operatorB.deviceCredentialScope(endpoint.stableId))
    }

  private fun fixture(): Pair<SecurePrefs, Profiles> {
    val context = RuntimeEnvironment.getApplication()
    return SecurePrefs(context, context.getSharedPreferences("browser-owner-${UUID.randomUUID()}", Context.MODE_PRIVATE)) to Profiles()
  }

  internal class Profiles : BrowserProfileAccess {
    private val profiles = mutableMapOf<String, CookieManager>()

    override fun supported(): Boolean = true

    override fun cookies(
      name: String,
      create: Boolean,
    ): CookieManager? = if (create) profiles.getOrPut(name) { Cookies() } else profiles[name]

    override fun names(): Collection<String> = profiles.keys.toList()

    override fun delete(name: String) {
      profiles.remove(name)
    }
  }

  @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
  private class Cookies : CookieManager() {
    @Volatile private var cookie: String? = null

    override fun setAcceptCookie(accept: Boolean) {}

    override fun acceptCookie(): Boolean = true

    override fun setAcceptThirdPartyCookies(
      webview: WebView,
      accept: Boolean,
    ) {}

    override fun acceptThirdPartyCookies(webview: WebView): Boolean = false

    override fun setCookie(
      url: String,
      value: String,
    ) {
      cookie = value.substringBefore(';')
    }

    override fun setCookie(
      url: String,
      value: String,
      callback: ValueCallback<Boolean>?,
    ) {
      setCookie(url, value)
      callback?.onReceiveValue(true)
    }

    override fun getCookie(url: String): String? = cookie

    override fun removeSessionCookie() {
      cookie = null
    }

    override fun removeSessionCookies(callback: ValueCallback<Boolean>?) {
      cookie = null
      callback?.onReceiveValue(true)
    }

    override fun removeAllCookie() {
      cookie = null
    }

    override fun removeAllCookies(callback: ValueCallback<Boolean>?) {
      cookie = null
      callback?.onReceiveValue(true)
    }

    override fun hasCookies(): Boolean = cookie != null

    override fun removeExpiredCookie() {}

    override fun flush() {}
  }

  companion object {
    private val target = "https://gateway.example.test/".toHttpUrl()
    private val endpoint = GatewayEndpoint.manual(target.host, target.port, tlsEnabled = true)
    private val request = Request.Builder().url(target).build()
  }
}
