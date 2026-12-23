package ai.openclaw.app

import ai.openclaw.app.gateway.BrowserAdmissionPeer
import ai.openclaw.app.gateway.BrowserProfileAccess
import ai.openclaw.app.gateway.BrowserSessionLifecycleTest
import ai.openclaw.app.gateway.FixtureGatewayTls
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.ReverseProxyBrowserSessions
import ai.openclaw.app.gateway.admitBrowserOperator
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.gateway.browserTestPrefs
import ai.openclaw.app.gateway.gatewayProxyDestination
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Looper
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWebView
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(
  sdk = [34],
  instrumentedPackages = ["androidx.webkit"],
  shadows = [BrowserSignInFeatureShadow::class, BrowserSignInCompatShadow::class, BrowserSignInProfileStoreShadow::class, BrowserSignInWebViewShadow::class],
)
class BrowserSignInLifecycleTest {
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private var previousRuntime: NodeRuntime? = null
  private lateinit var owner: ReverseProxyBrowserSessions
  private lateinit var previousProfiles: BrowserProfileAccess
  private lateinit var profiles: BrowserSessionLifecycleTest.Profiles
  private var controller: ActivityController<BrowserSignInActivity>? = null
  private var target = "https://gateway.example.test/".toHttpUrl()
  private val endpoint get() = GatewayEndpoint.manual(target.host, target.port, tlsEnabled = true)
  private val activity get() = checkNotNull(controller).get()
  private val webView get() = ReflectionHelpers.getField<WebView?>(activity, "webView")
  private val awaitingAdmission get() = ReflectionHelpers.getField<Any?>(activity, "admissionWait") != null
  private val savedProfile get() = app.prefs.loadBrowserSessionProfiles()[target.browserSessionOrigin()]

  @Before
  fun bindRuntimeAndProfiles() {
    BrowserSignInFeatureShadow.supported = true
    BrowserSignInCompatShadow.attached.clear()
    app = RuntimeEnvironment.getApplication() as NodeApp
    BrowserSignInProfileStoreShadow.calls = 0
    previousRuntime = app.peekRuntime()
    val prefs = app.browserTestPrefs()
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    bindNodeRuntimeTestFixture(app, runtime)
    owner = app.browserSessions
    previousProfiles = ReflectionHelpers.getField(owner, "profiles")
    profiles = BrowserSessionLifecycleTest.Profiles()
    ReflectionHelpers.setField(owner, "profiles", profiles)
  }

  @After
  fun closeOwnedLifecycle() {
    try {
      controller?.pause()?.stop()?.destroy()
      shadowOf(Looper.getMainLooper()).idle()
    } finally {
      try {
        if (::owner.isInitialized) {
          owner.signOut(target)
          ReflectionHelpers.setField(owner, "profiles", previousProfiles)
        }
      } finally {
        try {
          if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
        } finally {
          if (::app.isInitialized) bindNodeRuntimeTestFixture(app, previousRuntime)
          BrowserSignInFeatureShadow.supported = true
          BrowserSignInCompatShadow.attached.clear()
          BrowserSignInProfileStoreShadow.calls = 0
        }
      }
    }
  }

  @Test
  fun rendererLossRetiresOnlyItsAttemptAndRejectsLateBrowserCallbacks() {
    val login = launch()
    val view = checkNotNull(webView)
    val client = view.webViewClient
    val platform = Shadow.extract<BrowserSignInWebViewShadow>(view)
    assertEquals(login.profileName, BrowserSignInCompatShadow.attached[view])
    assertTrue(view.settings.javaScriptEnabled)
    assertFalse(view.settings.allowFileAccess)
    assertFalse(view.settings.allowContentAccess)
    assertEquals(WebSettings.MIXED_CONTENT_NEVER_ALLOW, view.settings.mixedContentMode)

    assertTrue(client.onRenderProcessGone(view, CrashedSignInRenderer))

    assertNull(view.parent)
    assertNull(webView)
    assertEquals(1, platform.destroyCalls)
    assertFalse(owner.isCurrent(login))
    assertFalse(login.profileName in profiles.names())
    assertEquals("", savedProfile)
    val replacement = owner.begin(target)
    client.onPageStarted(view, "https://identity.example.test/login", null)
    client.onPageCommitVisible(view, target.toString())
    client.onPageFinished(view, target.toString())
    assertTrue(client.onRenderProcessGone(view, CrashedSignInRenderer))
    shadowOf(Looper.getMainLooper()).idle()
    assertEquals(1, platform.destroyCalls)
    assertTrue(owner.isCurrent(replacement))
    assertTrue(replacement.profileName in profiles.names())
    assertFalse(owner.hasSession(target))
    assertFalse(replacement.admission.isCompleted)
    assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).resultCode)
    owner.cancel(replacement)
  }

  @Test
  fun rendererLossAfterVerifiedNativeAdmissionKeepsTheAcceptedSession() =
    runBlocking {
      val login = launch()
      val view = checkNotNull(webView)
      owner.admitBrowserOperator(login, endpoint)

      assertTrue(view.webViewClient.onRenderProcessGone(view, CrashedSignInRenderer))

      assertTrue(owner.hasSession(target))
      assertTrue(login.profileName in profiles.names())
      assertEquals(login.profileName, savedProfile)
      assertEquals(Activity.RESULT_OK, shadowOf(activity).resultCode)
      assertNull(webView)
    }

  @Test
  fun gatewayCallbackQueryLoadsBeforeNativeVerification() {
    val login = launch()
    val view = checkNotNull(webView)
    val client = view.webViewClient
    val callback = "$target?code=synthetic"
    client.onPageStarted(view, "https://identity.example.test/login", null)
    assertFalse(client.shouldOverrideUrlLoading(view, request(callback)))
    assertFalse(awaitingAdmission)
    login.cookies.setCookie(target.toString(), "session=synthetic")
    client.onPageFinished(view, callback)
    assertTrue(awaitingAdmission)
    assertFalse(login.admission.isCompleted)
    assertFalse(activity.isFinishing)
  }

  @Test
  fun validHttpsRedirectReturnsOnlyAfterNativeAdmission() =
    runBlocking {
      val login = launch()
      val view = checkNotNull(webView)
      val client = view.webViewClient
      assertFalse(client.shouldOverrideUrlLoading(view, request("https://identity.example.test/login")))
      assertTrue(client.shouldOverrideUrlLoading(view, request("http://identity.example.test/login")))
      client.onPageStarted(view, "https://identity.example.test/login", null)
      assertFalse(client.shouldOverrideUrlLoading(view, request(target.toString() + "#return")))
      assertFalse(client.shouldOverrideUrlLoading(view, request(target.toString())))
      assertFalse(awaitingAdmission)
      client.onPageFinished(view, target.toString())
      assertTrue(awaitingAdmission)
      assertFalse(login.admission.isCompleted)
      assertFalse(owner.hasSession(target))
      assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).resultCode)
      owner.admitBrowserOperator(login, endpoint)
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(activity.isFinishing)
      assertEquals(Activity.RESULT_OK, shadowOf(activity).resultCode)
    }

  @Test
  @Config(instrumentedPackages = ["ai.openclaw.app.gateway.GatewayTlsKt"], shadows = [FixtureGatewayTls::class])
  fun bootstrapPairingReturnsToNativeApprovalWithoutAcceptingOrCancellingSignIn() {
    BrowserAdmissionPeer(runtime.prefs).use { gateway ->
      target = gatewayProxyDestination(gateway.endpoint)
      val login = launch()
      val browser = checkNotNull(controller)
      login.cookies.setCookie(target.toString(), "session=synthetic")

      gateway.exchange(owner, role = "node") { refuse(it, pairing = true) }
      assertFalse(activity.isFinishing)
      gateway.exchange(owner, role = "node", token = null, bootstrapToken = "synthetic-setup") { refuse(it, pairing = false) }
      assertFalse(activity.isFinishing)
      gateway.exchange(owner, role = "node", token = null, bootstrapToken = "synthetic-setup") { refuse(it, pairing = true) }
      assertTrue(activity.isFinishing)
      assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).resultCode)
      browser.pause().stop().destroy()
      controller = null
      assertTrue(owner.isCurrent(login))
      assertFalse(login.admission.isCompleted)
      assertFalse(owner.hasSession(target))
      assertEquals("", savedProfile)
      assertNull(owner.attempt(login.profileName))

      gateway.exchange(owner) { refuse(it, pairing = true) }
      assertTrue(owner.isAdmitted(login))
      assertEquals(login.profileName, savedProfile)
    }
  }

  @Test
  fun unsupportedWebViewCannotAttachOrNavigateAnUnisolatedBrowser() {
    val login = launch(supportedAtAttach = false)
    assertNull(webView)
    assertTrue(BrowserSignInCompatShadow.attached.isEmpty())
    assertFalse(owner.isCurrent(login))
    assertFalse(login.profileName in profiles.names())
    assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).resultCode)
  }

  @Test
  fun unsupportedPlatformProfileOperationsRefuseBeforeEnteringAndroidX() {
    BrowserSignInFeatureShadow.supported = false
    for (operation in listOf<() -> Any?>({ previousProfiles.cookies("synthetic", true) }, { previousProfiles.cookies("synthetic", false) }, { previousProfiles.names() }, { previousProfiles.delete("synthetic") })) {
      assertTrue(runCatching { operation() }.exceptionOrNull() is IllegalStateException)
    }
    assertEquals(0, BrowserSignInProfileStoreShadow.calls)
  }

  private fun request(url: String): WebResourceRequest =
    object : WebResourceRequest {
      override fun getUrl(): Uri = Uri.parse(url)

      override fun isForMainFrame(): Boolean = true

      override fun isRedirect(): Boolean = false

      override fun hasGesture(): Boolean = true

      override fun getMethod(): String = "GET"

      override fun getRequestHeaders(): Map<String, String> = emptyMap()
    }

  private fun launch(supportedAtAttach: Boolean = true): ReverseProxyBrowserSessions.Attempt {
    val login = owner.begin(target)
    BrowserSignInFeatureShadow.supported = supportedAtAttach
    controller =
      Robolectric.buildActivity(
        BrowserSignInActivity::class.java,
        Intent(app, BrowserSignInActivity::class.java).putExtra(BrowserSignInActivity.ATTEMPT_ID, login.profileName),
      )
    checkNotNull(controller).setup()
    return login
  }
}

@Implements(value = WebViewFeature::class, isInAndroidSdk = false)
class BrowserSignInFeatureShadow {
  companion object {
    var supported = true

    @JvmStatic
    @Implementation
    fun isFeatureSupported(feature: String): Boolean = supported && feature == WebViewFeature.MULTI_PROFILE
  }
}

@Implements(value = WebViewCompat::class, isInAndroidSdk = false)
class BrowserSignInCompatShadow {
  companion object {
    val attached = mutableMapOf<WebView, String>()

    @JvmStatic
    @Implementation
    fun setProfile(
      view: WebView,
      name: String,
    ) {
      attached[view] = name
    }
  }
}

@Implements(value = ProfileStore::class, isInAndroidSdk = false)
class BrowserSignInProfileStoreShadow {
  companion object {
    var calls = 0

    @JvmStatic
    @Implementation
    fun getInstance(): ProfileStore {
      calls += 1
      if (!BrowserSignInFeatureShadow.supported) throw AssertionError("Unsupported profile operation reached AndroidX")
      return object : ProfileStore by ReflectionHelpers.createNullProxy(ProfileStore::class.java) {
        override fun getAllProfileNames(): List<String> = emptyList()
      }
    }
  }
}

@Implements(WebView::class)
class BrowserSignInWebViewShadow : ShadowWebView() {
  var destroyCalls = 0

  @Implementation
  public override fun destroy() {
    destroyCalls += 1
    super.destroy()
  }
}

@Suppress("DEPRECATION")
private object CrashedSignInRenderer : RenderProcessGoneDetail() {
  override fun didCrash(): Boolean = true

  override fun rendererPriorityAtExit(): Int = WebView.RENDERER_PRIORITY_IMPORTANT
}
