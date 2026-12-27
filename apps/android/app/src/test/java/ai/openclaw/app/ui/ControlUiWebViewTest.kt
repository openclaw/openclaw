package ai.openclaw.app.ui

import ai.openclaw.app.AppearanceThemeMode
import ai.openclaw.app.GatewayControlPage
import android.content.res.Configuration
import android.net.Uri
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
class ControlUiWebViewTest {
  @Test
  @Config(sdk = [31])
  fun browserPreviewRetainsItsWebViewAndExternalNavigationRequiresAGesture() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    var interactive by mutableStateOf(false)
    val external = mutableListOf<String>()
    val url = "https://gateway.example.test/focus/browser?sessionKey=agent%3Amain%3Aproof&target=host&profile=openclaw&targetId=t1"
    controller.get().setContent {
      OpenClawTheme(themeMode = AppearanceThemeMode.System) {
        ControlUiWebView(
          page = GatewayControlPage(baseUrl = "https://gateway.example.test", tlsFingerprintSha256 = null),
          url = url,
          interactive = interactive,
          onExternalLink = external::add,
        )
      }
    }
    try {
      idleMainLooper()
      val preview = requireNotNull(findWebView(controller.get().window.decorView))
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS, preview.importantForAccessibility)
      interactive = true
      idleMainLooper()
      assertSame(preview, findWebView(controller.get().window.decorView))
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO, preview.importantForAccessibility)
      val client = preview.webViewClient
      assertFalse(client.shouldOverrideUrlLoading(preview, BrowserNavigationRequest(url)))
      assertTrue(client.shouldOverrideUrlLoading(preview, BrowserNavigationRequest("https://example.test/travel")))
      assertTrue(external.isEmpty())
      assertTrue(client.shouldOverrideUrlLoading(preview, BrowserNavigationRequest("https://example.test/travel", gesture = true)))
      assertEquals(listOf("https://example.test/travel"), external)
      assertTrue(client.shouldOverrideUrlLoading(preview, BrowserNavigationRequest("file:///private", gesture = true)))
      assertEquals(1, external.size)
      interactive = false
      idleMainLooper()
      assertSame(preview, findWebView(controller.get().window.decorView))
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
    }
  }

  @Test
  @Config(sdk = [31])
  fun desktopResizeRetainsTheViewerButTargetAndAuthenticationReplacementDoNot() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    var page by mutableStateOf(GatewayControlPage("https://gateway.example.test", null, connectAuth = { _, _ -> JsonObject(emptyMap()) }))
    var source by mutableStateOf("desktop-proof")
    var height by mutableStateOf(600.dp)
    var interactive by mutableStateOf(true)
    var showing by mutableStateOf(true)
    controller.get().setContent {
      OpenClawTheme(themeMode = AppearanceThemeMode.System) {
        Box(Modifier.height(height)) {
          ControlUiScreenFrame(
            title = "Desktop",
            icon = SettingsRoute.Desktop.icon,
            onBack = {},
            compact = height < 240.dp,
          ) {
            if (showing) {
              DesktopViewer(page = page, isConnected = true, source = source, interactive = interactive, onBack = { showing = false })
            }
          }
        }
      }
    }
    try {
      idleMainLooper()
      val original = requireNotNull(findWebView(controller.get().window.decorView))
      assertTrue(original.url.orEmpty().startsWith("https://gateway.example.test/focus/desktop/source/desktop-proof"))
      height = 180.dp
      interactive = false
      idleMainLooper()
      assertSame(original, findWebView(controller.get().window.decorView))
      height = 600.dp
      interactive = true
      idleMainLooper()
      assertSame(original, findWebView(controller.get().window.decorView))

      source = "replacement-proof"
      idleMainLooper()
      val retargeted = requireNotNull(findWebView(controller.get().window.decorView))
      assertNotSame(original, retargeted)
      assertTrue(retargeted.url.orEmpty().startsWith("https://gateway.example.test/focus/desktop/source/replacement-proof"))
      page = GatewayControlPage("https://gateway.example.test", null, connectAuth = { _, _ -> JsonObject(emptyMap()) })
      idleMainLooper()
      assertNotSame(retargeted, findWebView(controller.get().window.decorView))

      val active = requireNotNull(findWebView(controller.get().window.decorView))
      val client = active.webViewClient
      assertTrue(client.shouldOverrideUrlLoading(active, BrowserNavigationRequest("https://external.example.test/")))
      idleMainLooper()
      assertSame(active, findWebView(controller.get().window.decorView))
      assertTrue(client.shouldOverrideUrlLoading(active, BrowserNavigationRequest("https://gateway.example.test/")))
      idleMainLooper()
      assertNull(findWebView(controller.get().window.decorView))

      showing = true
      idleMainLooper()
      val reopened = requireNotNull(findWebView(controller.get().window.decorView))
      assertNotSame(active, reopened)
      assertTrue(reopened.url.orEmpty().startsWith("https://gateway.example.test/focus/desktop/source/replacement-proof"))
      assertTrue(client.shouldOverrideUrlLoading(active, BrowserNavigationRequest("https://gateway.example.test/")))
      idleMainLooper()
      assertSame(reopened, findWebView(controller.get().window.decorView))

      page = page.copy(tlsFingerprintSha256 = "task-proof-pin")
      idleMainLooper()
      assertNull(findWebView(controller.get().window.decorView))
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
    }
  }

  @Test
  @Config(sdk = [31], qualifiers = "w411dp-h915dp-mdpi")
  fun dashboardPageUsesTheFullWidth() {
    listOf(true to 411, false to 363).forEach { (fullWidthContent, expectedWidth) ->
      val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
      var headerActionsRight = 0f
      controller.get().setContent {
        OpenClawTheme(themeMode = AppearanceThemeMode.System) {
          Box(Modifier.width(411.dp).height(600.dp)) {
            ControlUiScreenFrame(
              title = "Dashboard",
              icon = SettingsRoute.Desktop.icon,
              onBack = {},
              headerActions = {
                Box(Modifier.size(1.dp).onGloballyPositioned { headerActionsRight = it.boundsInRoot().right })
              },
              fullWidthContent = fullWidthContent,
            ) {
              TestControlUiWebView()
            }
          }
        }
      }
      try {
        idleMainLooper()
        val webView = requireNotNull(findWebView(controller.get().window.decorView))
        assertEquals("page width, fullWidthContent=$fullWidthContent", expectedWidth, webView.measuredWidth)
        assertEquals("header inset, fullWidthContent=$fullWidthContent", 354f, headerActionsRight, 0f)
      } finally {
        controller.pause().stop().destroy()
        idleMainLooper()
      }
    }
  }

  @Test
  @Config(sdk = [31])
  fun viewportSizedPagesDoNotUseWrapContentLayout() {
    val mounted = mountControlUiWebView(AppearanceThemeMode.System)
    try {
      assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, mounted.webView.layoutParams.height)
    } finally {
      mounted.close()
    }
  }

  @Test
  @Config(sdk = [31], qualifiers = "notnight")
  fun darkAndSystemAppearancesConfigureWebViewForLightSystem() {
    assertMountedAppearance(AppearanceThemeMode.Dark, dark = true)
    assertMountedAppearance(AppearanceThemeMode.System, dark = false)
  }

  @Test
  @Config(sdk = [31], qualifiers = "night")
  fun lightAndSystemAppearancesConfigureWebViewForDarkSystem() {
    assertMountedAppearance(AppearanceThemeMode.Light, dark = false)
    assertMountedAppearance(AppearanceThemeMode.System, dark = true)
  }

  @Test
  @Config(sdk = [31], qualifiers = "notnight")
  fun appearanceChangeRecreatesWebViewWithUpdatedTheme() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    var mode by mutableStateOf(AppearanceThemeMode.Dark)
    try {
      controller.get().setContent {
        OpenClawTheme(themeMode = mode) {
          TestControlUiWebView()
        }
      }
      idleMainLooper()
      val darkWebView = requireNotNull(findWebView(controller.get().window.decorView))
      assertWebViewAppearance(darkWebView, dark = true)

      mode = AppearanceThemeMode.Light
      idleMainLooper()
      val lightWebView = requireNotNull(findWebView(controller.get().window.decorView))
      assertNotSame(darkWebView, lightWebView)
      assertWebViewAppearance(lightWebView, dark = false)
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
    }
  }

  @Test
  @Config(sdk = [31])
  fun rendererLossDetachesDeadWebViewAndCreatesReplacement() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    try {
      controller.get().setContent {
        OpenClawTheme(themeMode = AppearanceThemeMode.System) {
          TestControlUiWebView()
        }
      }
      idleMainLooper()
      val deadWebView = requireNotNull(findWebView(controller.get().window.decorView))

      assertTrue(
        deadWebView.webViewClient.onRenderProcessGone(
          deadWebView,
          CrashedRenderProcessDetail,
        ),
      )
      assertNull(deadWebView.parent)
      idleMainLooper()

      val replacement = requireNotNull(findWebView(controller.get().window.decorView))
      assertNotSame(deadWebView, replacement)
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
    }
  }

  private fun mountControlUiWebView(themeMode: AppearanceThemeMode): MountedControlUiWebView {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    controller.get().setContent {
      OpenClawTheme(themeMode = themeMode) {
        TestControlUiWebView()
      }
    }
    idleMainLooper()
    return MountedControlUiWebView(
      controller = controller,
      webView = requireNotNull(findWebView(controller.get().window.decorView)),
    )
  }

  private fun assertMountedAppearance(
    themeMode: AppearanceThemeMode,
    dark: Boolean,
  ) {
    val mounted = mountControlUiWebView(themeMode)
    try {
      assertWebViewAppearance(mounted.webView, dark)
    } finally {
      mounted.close()
    }
  }

  private fun assertWebViewAppearance(
    webView: WebView,
    dark: Boolean,
  ) {
    val expectedNightMode = if (dark) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
    assertEquals(expectedNightMode, webView.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK)

    val attributes = webView.context.theme.obtainStyledAttributes(intArrayOf(android.R.attr.isLightTheme))
    try {
      assertEquals(!dark, attributes.getBoolean(0, true))
    } finally {
      attributes.recycle()
    }
  }

  private fun findWebView(view: View): WebView? {
    if (view is WebView) return view
    if (view !is ViewGroup) return null
    for (index in 0 until view.childCount) {
      findWebView(view.getChildAt(index))?.let { return it }
    }
    return null
  }

  private fun idleMainLooper() {
    Snapshot.sendApplyNotifications()
    shadowOf(Looper.getMainLooper()).idle()
  }

  private data class MountedControlUiWebView(
    val controller: org.robolectric.android.controller.ActivityController<ComponentActivity>,
    val webView: WebView,
  ) {
    fun close() {
      controller.pause().stop().destroy()
      shadowOf(Looper.getMainLooper()).idle()
    }
  }
}

internal class BrowserNavigationRequest(
  rawUrl: String,
  private val gesture: Boolean = false,
) : WebResourceRequest {
  private val uri = Uri.parse(rawUrl)

  override fun getUrl(): Uri = uri

  override fun isForMainFrame(): Boolean = true

  override fun isRedirect(): Boolean = false

  override fun hasGesture(): Boolean = gesture

  override fun getMethod(): String = "GET"

  override fun getRequestHeaders(): Map<String, String> = emptyMap()
}

@Suppress("DEPRECATION")
private object CrashedRenderProcessDetail : RenderProcessGoneDetail() {
  override fun didCrash(): Boolean = true

  override fun rendererPriorityAtExit(): Int = WebView.RENDERER_PRIORITY_IMPORTANT
}

@androidx.compose.runtime.Composable
private fun TestControlUiWebView() {
  ControlUiWebView(
    page =
      GatewayControlPage(
        baseUrl = "http://127.0.0.1",
        tlsFingerprintSha256 = null,
      ),
    url = "about:blank",
  )
}
