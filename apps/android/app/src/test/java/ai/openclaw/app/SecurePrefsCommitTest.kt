package ai.openclaw.app

import ai.openclaw.app.gateway.BrowserSessionLifecycleTest
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayExternalAuthorizationException
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.ReverseProxyBrowserSessions
import ai.openclaw.app.gateway.admitBrowserOperator
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gateway.withBrowserRuntime
import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Credentials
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
import org.robolectric.util.ReflectionHelpers
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
class SecurePrefsCommitTest {
  @Test
  fun proxyEditsAreAtomicDestinationScopedAndKeepThePairedAccount() =
    runBlocking {
      val (prefs, backing) = fixture()
      val endpoint = GatewayEndpoint.manual("gateway.example", 443, true, "/team")
      val other = GatewayEndpoint.manual("other.example", 443, true)
      val gatewayAuth = GatewayCredentials(token = "gateway-token", password = "gateway-password")
      prefs.saveGatewayCredentials(endpoint.stableId, gatewayAuth)
      val tokens = DeviceAuthStore(prefs)
      assertTrue(tokens.saveToken(endpoint.stableId, "device", "operator", "paired-token"))
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "first")))
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(other, GatewayProxyCredentials("bob", "other")))
      val grant = requireNotNull(prefs.gatewayProxyAuthorization(endpoint))
      val request = Request.Builder().url("https://gateway.example/team").build()
      assertEquals(Credentials.basic("alice", "first", Charsets.UTF_8), grant.authorizeUpgrade(request).header("Authorization"))
      assertTrue(runCatching { grant.authorizeUpgrade(request.newBuilder().header("Authorization", "Bearer existing").build()) }.exceptionOrNull() is GatewayExternalAuthorizationException)
      for (url in listOf("http://gateway.example/team", "https://other.example/team", "https://gateway.example/team-other")) {
        assertThrows(GatewayExternalAuthorizationException::class.java) { grant.requireCurrent(request.newBuilder().url(url).build()) }
      }
      assertThrows(IllegalArgumentException::class.java) { prefs.loadGatewayProxyCredentials(endpoint.copy(tlsEnabled = false)) }
      assertThrows(IllegalStateException::class.java) { prefs.loadGatewayProxyCredentials(endpoint.copy(host = "other.example")) }
      assertThrows(IllegalArgumentException::class.java) { GatewayProxyCredentials("invalid:username", "secret") }
      assertEquals("GatewayProxyCredentials([redacted])", GatewayProxyCredentials("alice", "first").toString())

      backing.failNextCommit = true
      assertEquals(GatewayProxySaveResult.FAILED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "second")))
      assertEquals("first", prefs.loadGatewayProxyCredentials(endpoint)?.password)
      grant.requireCurrent(request)
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "second")))
      assertThrows(GatewayExternalAuthorizationException::class.java) { grant.requireCurrent(request) }
      val reopened = SecurePrefs(RuntimeEnvironment.getApplication(), securePrefsOverride = backing)
      assertEquals("second", reopened.loadGatewayProxyCredentials(endpoint)?.password)
      assertEquals("other", reopened.loadGatewayProxyCredentials(other)?.password)
      assertEquals(GatewayProxySaveResult.ACCOUNT_LOCKED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("bob", "other")))

      backing.failNextCommit = true
      assertEquals(GatewayProxySaveResult.FAILED, prefs.saveGatewayProxyCredentials(endpoint, null))
      assertEquals("second", prefs.loadGatewayProxyCredentials(endpoint)?.password)
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null))
      assertNull(prefs.loadGatewayProxyCredentials(endpoint))
      assertEquals(GatewayProxySaveResult.ACCOUNT_LOCKED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("bob", "other")))
      assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, GatewayProxyCredentials("alice", "restored")))
      assertEquals(gatewayAuth, prefs.loadGatewayCredentials(endpoint.stableId))
      assertEquals("paired-token", tokens.loadToken(endpoint.stableId, "device", "operator"))
      prefs.putString("gateway.proxy.basic.${other.stableId}", "unreadable")
      assertEquals(GatewayProxySaveResult.ACCOUNT_LOCKED, prefs.saveGatewayProxyCredentials(other, null))
    }

  @Test
  fun acknowledgedRemovalKeepsGatewayCredentials() {
    val (prefs, _) = fixture()
    prefs.saveGatewayCredentials("gateway-a", token = "gateway-token", bootstrapToken = "bootstrap-token")
    assertTrue(prefs.commitSecureStrings(mapOf("access-a" to "app-token", "access-b" to "other-app-token")))

    assertTrue(prefs.commitSecureStrings(mapOf("access-a" to null)))

    assertNull(prefs.getString("access-a"))
    assertEquals("other-app-token", prefs.getString("access-b"))
    assertEquals(GatewayCredentials(token = "gateway-token", bootstrapToken = "bootstrap-token"), prefs.loadGatewayCredentials("gateway-a"))
  }

  @Test
  fun failedRemovalRestoresMemoryAndReportsFailure() {
    val (prefs, backing) = fixture()
    assertTrue(prefs.commitSecureStrings(mapOf("access-a" to "app-token")))
    backing.failNextCommit = true

    assertFalse(prefs.commitSecureStrings(mapOf("access-a" to null, "access-b" to "new-token")))

    assertEquals("app-token", prefs.getString("access-a"))
    assertNull(prefs.getString("access-b"))
  }

  private val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, true)
  private val target by lazy { gatewayProxyDestination(endpoint) }
  private val backend = BrowserSessionLifecycleTest.Profiles()
  private val original = GatewayCredentials(token = "synthetic-original")
  private val replacement = GatewayCredentials(token = "synthetic-replacement")

  private fun controlledProfileStore(prefs: SecurePrefs) = CommitControlledPreferences(ReflectionHelpers.getField(prefs, "plainPrefs")).also { ReflectionHelpers.setField(prefs, "plainPrefs", it) }

  @Test
  fun failedDirectSelectionDoesNotOverrideBrowserLoginInMemory() {
    val (prefs, backing) = fixture()
    backing.failNextCommit = true
    assertEquals(GatewayProxySaveResult.FAILED, prefs.saveGatewayProxyCredentials(endpoint, null))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
  }

  @Test
  fun browserProfileWritePreservesTheSynchronousCommitResult() {
    val (prefs, secure) = fixture()
    val backing = controlledProfileStore(prefs)
    assertTrue(prefs.saveBrowserSessionProfile("https://gateway.example.test:443", "synthetic-profile"))
    assertTrue(prefs.commitBrowserSession(endpoint.stableId, "synthetic-profile", "synthetic-epoch"))
    backing.failNextCommit = true
    assertFalse(prefs.saveBrowserSessionProfile("https://gateway.example.test:443", "replacement-profile"))
    assertEquals("synthetic-profile", prefs.loadBrowserSessionProfiles()["https://gateway.example.test:443"])
    assertEquals("synthetic-epoch", prefs.loadBrowserCredentialEpoch("synthetic-profile"))
    assertEquals("synthetic-epoch", SecurePrefs(RuntimeEnvironment.getApplication(), secure).loadBrowserCredentialEpoch("synthetic-profile"))
  }

  @Test
  fun failedBrowserCommitDoesNotRetireThePreviousAccountBeforeRetry() {
    val (prefs, _) = fixture()
    val backing = controlledProfileStore(prefs)
    prefs.saveGatewayCredentials(endpoint.stableId, original)
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    var retirements = 0
    val login = owner.begin(target, endpoint, replacement) { { retirements++ } }
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    drainWithMainLooper {
      grant.authorizeUpgrade(Request.Builder().url(target).build())
      backing.failNextCommit = true
      assertTrue(runCatching { grant.admitGatewayRole("operator") { true } }.exceptionOrNull() is IllegalStateException)
      assertFalse(owner.hasSession(target))
      assertEquals(0, retirements)
      assertEquals(original, prefs.loadGatewayCredentials(endpoint.stableId))
      assertTrue(grant.admitGatewayRole("operator") { true })
      assertEquals(1, retirements)
      assertEquals(replacement, prefs.loadGatewayCredentials(endpoint.stableId))
      assertTrue(owner.isAdmitted(login))
    }
  }

  @Test
  fun failedFinalProfileWritePreservesPairedCredentialsOnRestart() {
    val (prefs, secure) = fixture()
    val plain = controlledProfileStore(prefs)
    val id = endpoint.stableId
    prefs.saveGatewayCredentials(id, original)
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    val tokens = DeviceAuthStore(prefs)
    assertTrue(tokens.saveToken(id, "device", "operator", "synthetic-direct"))
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    withBrowserRuntime(prefs, owner) { runtime ->
      var draft = "Unsent"
      val login =
        owner.begin(target, endpoint, replacement, prefs.gatewayRegistry.entries.value) { keep ->
          runtime.browserAccountCleanup(target, id, keep) { draft = "" }
        }
      val epochKey = "gateway.browserCredentialEpoch." + login.profileName
      plain.rejectActivation = epochKey
      secure.rejectActivation = epochKey
      drainWithMainLooper {
        assertTrue(runCatching { owner.admitBrowserOperator(login, endpoint) }.exceptionOrNull() is IllegalStateException)
      }
      assertFalse(owner.isAdmitted(login))
      assertEquals("Unsent", draft)
      assertEquals("synthetic-direct", tokens.loadToken(id, "device", "operator"))
      owner.cancel(login)
    }
    val reopened = SecurePrefs(RuntimeEnvironment.getApplication(), secure)
    val restarted = ReverseProxyBrowserSessions(reopened, backend)
    assertEquals(original, reopened.loadGatewayCredentials(id))
    assertNull(restarted.authorization(endpoint))
    val retry = restarted.begin(target, endpoint, replacement)
    runBlocking { restarted.admitBrowserOperator(retry, endpoint) }
    assertTrue(ReverseProxyBrowserSessions(reopened, backend).hasSession(target))
    assertEquals(replacement, reopened.loadGatewayCredentials(id))
  }

  @Test fun failedBasicStorageKeepsTheBrowserDraft() = verifyRejectedBrowserExit(GatewayProxyCredentials("synthetic", "synthetic"))

  @Test fun failedDirectStorageKeepsTheBrowserDraft() = verifyRejectedBrowserExit(null)

  private fun verifyRejectedBrowserExit(credentials: GatewayProxyCredentials?) {
    val (prefs, backing) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    withBrowserRuntime(prefs, owner) { runtime ->
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      val login = owner.begin(target)
      runBlocking { owner.admitBrowserOperator(login, endpoint) }
      owner.cancel(login)
      var draft = "Unsent"
      backing.failNextCommit = true
      drainWithMainLooper {
        val result = runtime.updateGatewayProxyCredentials(endpoint, credentials, clearComposer = { draft = "" })
        assertEquals(GatewayProxySaveResult.FAILED, result)
      }
      assertEquals("Unsent", draft)
      assertTrue(owner.hasSession(target))
      assertFalse(prefs.hasGatewayProxyCredentials(endpoint.stableId))
      assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
    }
  }

  @Test
  fun interruptedProxyEditNeverPublishesBasicCredentials() {
    val (prefs, _) = fixture()
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    owner.signOut(target)
    val basic = GatewayProxyCredentials("synthetic", "synthetic")
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, basic, stageBrowserExit = true))
    assertFalse(prefs.hasGatewayProxyCredentials(endpoint.stableId))
    assertNull(prefs.gatewayProxyPrincipal(endpoint.stableId))
    assertNull(prefs.loadGatewayProxyCredentials(endpoint))
    val restored = ReverseProxyBrowserSessions(prefs, backend)
    assertNotNull(restored.authorization(endpoint))
    assertFalse(prefs.usesDirectGatewayLogin(endpoint.stableId))
    assertNull(prefs.loadGatewayProxyCredentials(endpoint))
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, basic))
  }

  @Test
  fun directRetryReplacesPendingBasicWithoutBindingItsAccount() {
    val (prefs, _) = fixture()
    val basic = GatewayProxyCredentials("first", "synthetic")
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, basic, stageBrowserExit = true))
    assertEquals(GatewayProxySaveResult.SAVED, prefs.saveGatewayProxyCredentials(endpoint, null, stageBrowserExit = true))
    assertTrue(prefs.finishBrowserProxyEdit(endpoint.stableId, activate = true))
    assertTrue(prefs.usesDirectGatewayLogin(endpoint.stableId))
    assertNull(prefs.gatewayProxyPrincipal(endpoint.stableId))
  }

  @Test fun confirmedProxyChangeRecoversIfActivationFailsAfterCleanup() = checkProxyRecovery()

  @Test fun failedImmediateRetryKeepsTheConfirmedProxyChange() = checkProxyRecovery(retry = true)

  @Test fun confirmedProxyChangeRetainsItsGatewayReplacement() = checkProxyRecovery(setup = replacement)

  @Test fun confirmedProxyChangeSurvivesSupersessionDuringCleanup() = checkProxyRecovery(supersede = true)

  private fun checkProxyRecovery(
    setup: GatewayCredentials? = null,
    supersede: Boolean = false,
    retry: Boolean = false,
  ) {
    val (prefs, backing) = fixture()
    val id = endpoint.stableId
    prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
    prefs.saveGatewayCredentials(id, original)
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val login = owner.begin(target, endpoint)
    runBlocking { owner.admitBrowserOperator(login, endpoint) }
    owner.cancel(login)
    val basic = GatewayProxyCredentials("synthetic", "replacement")
    withBrowserRuntime(prefs, owner) { runtime ->
      drainWithMainLooper {
        var current = true
        val interrupt: suspend () -> Unit = { if (supersede) current = false else backing.failNextCommit = true }
        if (setup == null) {
          val result = runtime.updateGatewayProxyCredentials(endpoint, basic, clearComposer = { interrupt() }, isCurrent = { current })
          assertEquals(GatewayProxySaveResult.FAILED, result)
        } else {
          val operation = checkNotNull(runtime.beginGatewayConnectionOperation { true })
          val auth = NodeRuntime.GatewayConnectAuth(setup.token, setup.bootstrapToken, setup.password)
          assertFalse(
            runtime.configureGatewayAndConnect(endpoint, auth, operation, replaceAuth = true, changeProxy = true, proxyCredentials = basic, clearComposer = interrupt) {
              prefs.saveGatewayCredentials(id, setup)
            },
          )
        }
        if (retry) {
          backing.rejectActivation = "gateway.browserDirect.$id"
          assertEquals(GatewayProxySaveResult.FAILED, runtime.updateGatewayProxyCredentials(endpoint, GatewayProxyCredentials("retry", "rejected")))
          backing.rejectActivation = null
        }
      }
      assertFalse(prefs.hasGatewayProxyCredentials(id))
    }
    val restored = SecurePrefs(RuntimeEnvironment.getApplication(), backing)
    assertTrue(restored.hasStagedProxyEdit(id))
    val reopened = ReverseProxyBrowserSessions(restored, backend)
    assertFalse(restored.hasGatewayProxyCredentials(id))
    withBrowserRuntime(restored, reopened) {
      drainWithMainLooper {
        withTimeout(5_000) { reopened.signedInOrigins.first { it.isEmpty() } }
      }
      val recovered = restored.loadGatewayProxyCredentials(endpoint)
      assertEquals(basic.username, recovered?.username)
      assertEquals(basic.password, recovered?.password)
      assertEquals(setup ?: original, restored.loadGatewayCredentials(id))
    }
  }

  @Test
  fun failedReplacementCredentialCommitCannotActivateBrowserOnRestart() {
    val (prefs, backing) = fixture()
    prefs.saveGatewayCredentials(endpoint.stableId, original)
    val owner = ReverseProxyBrowserSessions(prefs, backend)
    val login = owner.begin(target, endpoint, replacement)
    login.cookies.setCookie(target.toString(), "session=synthetic")
    val grant = checkNotNull(owner.authorization(endpoint))
    drainWithMainLooper {
      grant.authorizeUpgrade(Request.Builder().url(target).build())
      backing.failNextCommit = true
      assertTrue(runCatching { grant.admitGatewayRole("operator") { true } }.isFailure)
    }
    assertFalse(owner.isAdmitted(login))
    assertFalse(ReverseProxyBrowserSessions(prefs, backend).hasSession(target))
    assertEquals(original, prefs.loadGatewayCredentials(endpoint.stableId))
  }

  private fun fixture(): Pair<SecurePrefs, CommitControlledPreferences> {
    val app = RuntimeEnvironment.getApplication()
    val backing = CommitControlledPreferences(app.getSharedPreferences("access-commit-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    return SecurePrefs(app, securePrefsOverride = backing) to backing
  }

  private class CommitControlledPreferences(
    private val delegate: SharedPreferences,
  ) : SharedPreferences by delegate {
    var rejectActivation: String? = null
    var failNextCommit = false

    override fun edit(): SharedPreferences.Editor {
      val editor = delegate.edit()
      return object : SharedPreferences.Editor by editor {
        private var rejected = false

        override fun putString(
          key: String?,
          value: String?,
        ): SharedPreferences.Editor {
          if (key == rejectActivation && !value.isNullOrEmpty()) rejected = true
          editor.putString(key, value)
          return this
        }

        override fun commit(): Boolean {
          if (!failNextCommit && !rejected) return editor.commit()
          failNextCommit = false
          // SharedPreferences publishes memory before reporting a failed disk commit.
          editor.apply()
          return false
        }
      }
    }
  }
}
