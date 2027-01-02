package ai.openclaw.app.ui

import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.util.Log
import android.view.ContextThemeWrapper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.FileOutputStream

/** Names the hosted page above the web content. */
@Composable
internal fun ControlUiScreenFrame(
  title: String,
  onBack: () -> Unit,
  modifier: Modifier = Modifier,
  headerActions: @Composable RowScope.() -> Unit = {},
  compact: Boolean = false,
  headerVisible: Boolean = true,
  fullWidthContent: Boolean = false,
  content: @Composable BoxScope.() -> Unit,
) {
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    // Keep the content at one composition site when the header moves beside it.
    Layout(
      modifier = Modifier.fillMaxSize().then(modifier),
      content = {
        Box {
          if (headerVisible && compact) {
            ClawPlainIconButton(
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back),
              contentDescription = nativeString("Back"),
              onClick = onBack,
              modifier = Modifier.padding(4.dp),
            )
          } else if (headerVisible) {
            ClawTopBar(title = title, onNavigate = onBack, titleMaxLines = Int.MAX_VALUE, actions = headerActions)
          }
        }
        Box(modifier = Modifier.padding(horizontal = if (fullWidthContent) 0.dp else ClawTheme.spacing.lg).background(ClawTheme.colors.surfaceRaised), content = content)
      },
    ) { measurables, constraints ->
      val width = constraints.maxWidth
      val height = constraints.maxHeight
      val header = measurables[0].measure(Constraints(minWidth = if (compact) 0 else width, maxWidth = width, maxHeight = height))
      val contentLeft = if (compact) header.width else 0
      val contentTop = if (compact) 0 else header.height
      val body = measurables[1].measure(Constraints.fixed((width - contentLeft).coerceAtLeast(0), (height - contentTop).coerceAtLeast(0)))
      layout(width, height) {
        header.placeRelative(0, 0)
        body.placeRelative(contentLeft, contentTop)
      }
    }
  }
}

/** Authenticated, hardened WebView host for gateway-served Control UI pages. */
@SuppressLint("SetJavaScriptEnabled")
// Deprecated file-URL settings are still force-disabled defensively, like the canvas host.
@Suppress("DEPRECATION")
@Composable
internal fun ControlUiWebView(
  page: GatewayControlPage,
  url: String,
  modifier: Modifier = Modifier,
  interactive: Boolean = true,
  embedded: Boolean = false,
  back: ControlUiBack? = null,
  onUnhandledBack: (() -> Unit)? = null,
  onLeaveRoute: ((route: String) -> Boolean)? = null,
  onExternalLink: ((String) -> Unit)? = null,
  onDocumentTitle: ((String?) -> Unit)? = null,
  pageName: String? = null,
  onAuthRefused: (() -> Unit)? = null,
  terminalToolbar: TerminalToolbarBridge? = null,
) {
  val context = LocalContext.current
  val focusManager = LocalFocusManager.current
  val darkAppearance = LocalResolvedAppearanceIsDark.current
  val embeddedFormFactor =
    when {
      !embedded -> null
      LocalConfiguration.current.smallestScreenWidthDp >= 600 -> "pad"
      else -> "phone"
    }
  var rendererGeneration by remember { mutableIntStateOf(0) }
  val currentExternalLink by rememberUpdatedState(onExternalLink)
  val currentLeaveRoute by rememberUpdatedState(onLeaveRoute)
  val currentDocumentTitle by rememberUpdatedState(onDocumentTitle)
  val currentAuthRefused by rememberUpdatedState(onAuthRefused)
  var currentUrl by remember(page, url) { mutableStateOf(url) }
  val download =
    if (currentUrl.startsWith("${page.baseUrl.trimEnd('/')}/dashboard/")) {
      key(page, currentUrl) { rememberDashboardDownload() }
    } else {
      null
    }

  // A WebView reads prefers-color-scheme from the Context it was built with, so an appearance
  // flip has to rebuild it; keying on the resolved boolean keeps that to real dark/light changes.
  // The reload is safe because both Control UI surfaces reattach to server-side state: the shell
  // outlives the page, and the desktop session lingers on the Gateway long enough to re-observe.
  key(page, currentUrl, darkAppearance, embeddedFormFactor, rendererGeneration) {
    var activeView by remember { mutableStateOf<WebView?>(null) }
    var load by remember { mutableStateOf(ControlUiLoad.Opening) }
    val covered = pageName != null && load != ControlUiLoad.Shown
    if (onUnhandledBack != null) {
      val goBack = {
        val view = activeView
        if (view == null) {
          onUnhandledBack()
        } else {
          view.evaluateJavascript("window.dispatchEvent(new Event('openclaw:native-file-back', { cancelable: true }))") { result ->
            when {
              result == "false" || !view.isAttachedToWindow -> Unit
              embedded && view.canGoBack() -> view.goBack()
              else -> onUnhandledBack()
            }
          }
        }
      }
      SideEffect { back?.handler = goBack }
      BackHandler(enabled = interactive) { goBack() }
    }
    Box(modifier) {
      AndroidView(
        // Until its first frame, a WebView paints its background past its own bounds.
        modifier = Modifier.fillMaxSize().clipToBounds(),
        factory = {
          val webView =
            object : WebView(controlUiWebViewContext(context, darkAppearance)) {
              override fun dispatchTouchEvent(event: MotionEvent): Boolean {
                // The terminal cancels its own taps, so the page never asks Android for focus and the keyboard stays closed.
                if (terminalToolbar != null && event.actionMasked == MotionEvent.ACTION_DOWN && !hasFocus()) requestFocus()
                return super.dispatchTouchEvent(event)
              }

              override fun onDetachedFromWindow() {
                releaseControlUiInputFocus(this, focusManager)
                super.onDetachedFromWindow()
              }
            }
          // WRAP_CONTENT forces a zero-height CSS viewport even when Compose measures the view exactly.
          webView.layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
          val webSettings = webView.settings
          webSettings.setAllowContentAccess(false)
          webSettings.setAllowFileAccess(false)
          webSettings.setAllowFileAccessFromFileURLs(false)
          webSettings.setAllowUniversalAccessFromFileURLs(false)
          webSettings.setSafeBrowsingEnabled(true)
          webSettings.javaScriptEnabled = true
          webSettings.domStorageEnabled = true
          webSettings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
          webSettings.builtInZoomControls = false
          webSettings.displayZoomControls = false
          webSettings.setSupportZoom(false)
          if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(webSettings, false)
          }
          webView.overScrollMode = View.OVER_SCROLL_NEVER
          // The same client protects both terminal and dashboard pages. A pinned
          // gateway never admits embedded pages; see the refusal in installAuth.
          val client =
            ControlUiWebViewClient(
              page = page,
              navigationUrl = url.takeIf { onExternalLink != null },
              onExternalLink = { currentExternalLink?.invoke(it) },
              onNavigate = { nextUrl ->
                currentUrl = nextUrl
                rendererGeneration += 1
              },
              onLeaveRoute = { nextUrl ->
                val route = controlUiRoute(page.baseUrl, nextUrl)
                route != null && (embedded || controlUiPath(nextUrl) != controlUiPath(url)) && currentLeaveRoute?.invoke(route) == true
              },
              embedded = embeddedFormFactor,
              onRendererGone = { rendererGeneration += 1 },
              onLoad = { load = it },
              onAuthRefused = { currentAuthRefused?.invoke() },
              terminalToolbar = terminalToolbar,
            )
          webView.webViewClient = client
          if (onDocumentTitle != null || terminalToolbar != null) {
            webView.webChromeClient =
              object : WebChromeClient() {
                override fun onReceivedTitle(
                  view: WebView,
                  title: String?,
                ) {
                  currentDocumentTitle?.invoke(title.takeIf { client.isGatewayPage(view.url) })
                }

                override fun onShowFileChooser(
                  view: WebView,
                  callback: ValueCallback<Array<Uri>>,
                  params: FileChooserParams,
                ): Boolean {
                  val chooser = terminalToolbar?.fileChooser?.takeIf { client.isGatewayPage(view.url) } ?: return false
                  chooser.open(callback)
                  return true
                }
              }
          }
          if (client.installAuth(webView, download?.receive) && client.isGatewayPage(currentUrl)) {
            if (onUnhandledBack != null) activeView = webView
            webView.loadUrl(client.authenticatedUrl(currentUrl))
          } else if (pageName != null) {
            webView.post { currentAuthRefused?.invoke() }
          } else {
            // Never silently create a separately paired browser identity for an invalid route.
            // A pinned connection is an intentional restriction, so reconnecting cannot clear it.
            val message =
              if (client.refusesPinnedGateway) {
                nativeString("Embedded pages are unavailable on certificate-pinned gateways. Use the native screens instead.")
              } else {
                "Reconnect the app to reopen this gateway page."
              }
            webView.loadData(message, "text/plain", "UTF-8")
          }
          webView
        },
        update = { webView ->
          if (!interactive) releaseControlUiInputFocus(webView, focusManager)
          webView.importantForAccessibility = if (interactive && !covered) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
          webView.isFocusable = interactive
          webView.isFocusableInTouchMode = interactive
        },
        onRelease = { webView ->
          (webView.webViewClient as? ControlUiWebViewClient)?.release(webView)
        },
      )
      if (pageName != null && covered) ControlUiLoadCover(pageName, load, onReload = { rendererGeneration += 1 })
      download?.failedName?.let { name ->
        Box(modifier = Modifier.matchParentSize(), contentAlignment = Alignment.BottomCenter) {
          ClawStatusStrip(
            text = nativeString("Couldn’t save \$name", name),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
            status = ClawStatus.Danger,
            actionLabel = nativeString("Try again"),
            onAction = download.retry,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          )
        }
      }
    }
  }
}

private enum class ControlUiLoad { Opening, Shown, Failed }

/** A slow page keeps loading. Reload appears beside it instead of replacing the attempt. */
@Composable
private fun ControlUiLoadCover(
  pageName: String,
  load: ControlUiLoad,
  onReload: () -> Unit,
) {
  var slow by remember { mutableStateOf(false) }
  LaunchedEffect(Unit) {
    delay(SLOW_PAGE_MS)
    slow = true
  }
  Box(Modifier.fillMaxSize().background(ClawTheme.colors.surfaceRaised)) {
    if (load == ControlUiLoad.Failed) {
      WorkspaceMessage(
        title = nativeString("Couldn’t open \$page", pageName),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        iconSize = 38.dp,
        iconTint = ClawTheme.colors.danger,
      ) {
        ClawSecondaryButton(nativeString("Try again"), onReload)
      }
    } else {
      WorkspacePending(
        text = nativeString("Opening \$page", pageName),
        action = if (slow) ({ ClawTextButton(nativeString("Reload"), onReload) }) else null,
      )
    }
  }
}

private const val SLOW_PAGE_MS = 10_000L

private fun releaseControlUiInputFocus(
  webView: WebView,
  focusManager: FocusManager,
) {
  val inputMethod = webView.context.getSystemService(InputMethodManager::class.java)
  if (webView.hasFocus() || inputMethod?.isActive(webView) == true) {
    inputMethod?.hideSoftInputFromWindow(webView.windowToken, 0)
    // Clear the interop target before detach can restore focus to the chat editor.
    focusManager.clearFocus()
    webView.clearFocus()
  }
}

private fun controlUiWebViewContext(
  context: Context,
  darkAppearance: Boolean,
): Context {
  val configuration = Configuration(context.resources.configuration)
  val nightMode = if (darkAppearance) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
  configuration.uiMode = (configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or nightMode
  // WebView derives prefers-color-scheme from the host theme's isLightTheme value.
  // Reapplying the app's DayNight theme to this resolved configuration keeps that value authoritative.
  return ContextThemeWrapper(context.createConfigurationContext(configuration), R.style.Theme_OpenClawNode)
}

private const val NATIVE_GATEWAY_AUTH_BRIDGE = "OpenClawNativeGatewayAuth"
private const val DOWNLOAD_BRIDGE = "OpenClawDownload"

private class DashboardFile(
  val name: String,
  val data: ByteArray,
  val offset: Int,
)

private class DashboardDownload(
  val receive: (ByteArray) -> Unit,
  val failedName: String?,
  val retry: () -> Unit,
)

@Composable
private fun rememberDashboardDownload(): DashboardDownload {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  var file by remember { mutableStateOf<DashboardFile?>(null) }
  var failed by remember { mutableStateOf(false) }
  var retrying by remember { mutableStateOf(false) }
  val picker =
    rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      val pending = file ?: return@rememberLauncherForActivityResult
      val uri = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
      if (uri == null) {
        if (retrying) failed = true else file = null
        return@rememberLauncherForActivityResult
      }
      file = null
      scope.launch {
        try {
          withContext(Dispatchers.IO) {
            checkNotNull(context.contentResolver.openFileDescriptor(uri, "w")).use { target ->
              val output = FileOutputStream(target.fileDescriptor)
              output.write(pending.data, pending.offset, pending.data.size - pending.offset)
              if (target.statSize >= 0) output.fd.sync()
            }
          }
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          Log.w("OpenClaw", "Could not write the Dashboard download")
          if (file == null) {
            file = pending
            failed = true
          }
        }
      }
    }
  val choose = { pending: DashboardFile, again: Boolean ->
    file = pending
    failed = false
    retrying = again
    val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(pending.name.substringAfterLast('.').lowercase())
    picker.launch(
      Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(mime ?: "application/octet-stream")
        .putExtra(Intent.EXTRA_TITLE, pending.name),
    )
  }
  return DashboardDownload(
    receive = { data ->
      val end = data.indexOf(0)
      if ((file == null || failed) && end > 0) {
        val name =
          data
            .decodeToString(0, end)
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .ifBlank { "download" }
        choose(DashboardFile(name, data, end + 1), false)
      }
    },
    failedName = file?.name?.takeIf { failed },
    retry = { file?.takeIf { failed }?.let { choose(it, true) } },
  )
}

internal fun controlUiFocusUrlBuilder(
  baseUrl: String,
  surface: String,
): android.net.Uri.Builder =
  baseUrl
    .trimEnd('/')
    .toUri()
    .buildUpon()
    .clearQuery()
    .fragment(null)
    .appendPath("focus")
    .appendPath(surface)

// Encoded separators are valid session-key data, but must not hide traversal
// segments that a reverse proxy can decode outside the accepted Control UI mount.
private val controlUiDotSegmentPattern = Regex("""(?:^|/|%2f|%5c)(?:\.|%2e){1,2}(?=$|/|%2f|%5c)""", RegexOption.IGNORE_CASE)

private fun controlUiPath(url: String): String? =
  url
    .toHttpUrlOrNull()
    ?.encodedPath
    ?.takeUnless(controlUiDotSegmentPattern::containsMatchIn)

/** The path and query below the Control UI base path, as the web app names its own pages. */
internal fun controlUiRoute(
  baseUrl: String,
  url: String,
): String? {
  val base = controlUiPath(baseUrl)?.trimEnd('/') ?: return null
  val path = controlUiPath(url)?.takeIf { it.startsWith("$base/") }?.removePrefix(base) ?: return null
  return path +
    url
      .toHttpUrlOrNull()
      ?.encodedQuery
      ?.let { "?$it" }
      .orEmpty()
}

/** Lets the title bar's Back unwind a hosted page before leaving it. */
internal class ControlUiBack {
  var handler: (() -> Unit)? = null

  fun request(leave: () -> Unit) {
    handler?.invoke() ?: leave()
  }
}

/** scheme://host[:port] origin for WebView script rules; brackets IPv6 hosts. */
internal fun controlUiOriginRule(baseUrl: String): String? {
  val uri = baseUrl.toUri()
  val scheme = uri.scheme?.lowercase(java.util.Locale.US)?.takeIf { it == "http" || it == "https" } ?: return null
  val host = uri.host?.lowercase(java.util.Locale.US) ?: return null
  val hostPart = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
  val port = if (uri.port != -1) ":${uri.port}" else ""
  return "$scheme://$hostPart$port"
}

private fun sameControlUiOrigin(
  left: String,
  right: String,
): Boolean {
  val first = left.toHttpUrlOrNull() ?: return false
  val second = right.toHttpUrlOrNull() ?: return false
  return first.scheme == second.scheme && first.host == second.host && first.port == second.port
}

/** Released UIs consume the accepted shared fields; current UI selects native signing. */
internal fun controlUiStartupAuth(page: GatewayControlPage): JsonObject =
  buildJsonObject {
    put("gatewayUrl", page.baseUrl.replaceFirst("http", "ws"))
    put("nativeConnectAuth", true)
    // Before hello or after retirement, omit credentials instead of clearing the
    // released UI's own saved browser login. Never export a native device grant.
    val legacy = runCatching { page.legacyAuth?.invoke() }.getOrNull()
    legacy?.forEach { (key, value) -> put(key, value) }
    // The released UI otherwise prefers its cached token over an accepted password.
    if (legacy?.containsKey("password") == true) put("token", JsonNull)
  }

private class ControlUiWebViewClient(
  private val page: GatewayControlPage,
  private val navigationUrl: String? = null,
  private val onExternalLink: (String) -> Unit = {},
  private val onNavigate: (String) -> Unit,
  private val onLeaveRoute: (String) -> Boolean,
  private val embedded: String?,
  private val onRendererGone: () -> Unit,
  private val onLoad: (ControlUiLoad) -> Unit = {},
  private val onAuthRefused: () -> Unit = {},
  private val terminalToolbar: TerminalToolbarBridge? = null,
) : WebViewClient() {
  private var documentFailed = false
  private var released = false
  private var navigationRetired = false
  private var authInstalled = false
  private var documentStarted = false
  private var authScript: ScriptHandler? = null
  private var usesMessagePort = false
  private var authPort: WebMessagePort? = null
  private val gatewayUrl = page.baseUrl.replaceFirst("http", "ws")
  private val basePath = controlUiPath(page.baseUrl)?.trimEnd('/')

  fun isGatewayPage(url: String?): Boolean {
    val path = url?.let(::controlUiPath) ?: return false
    if (!sameControlUiOrigin(url, page.baseUrl)) return false
    val root = basePath ?: return false
    return path == root || path.startsWith("$root/")
  }

  fun authenticatedUrl(url: String): String {
    if (!usesMessagePort) return url
    val uri = url.toUri()
    val fields =
      uri.encodedFragment
        .orEmpty()
        .split('&')
        .filter { it.isNotEmpty() && it.substringBefore('=') != "nativeControlAuth" }
    // Public startup metadata selects native auth before any browser handshake.
    // Unlike a JavaScript interface, the message port below is sent only to the main frame.
    return uri
      .buildUpon()
      .encodedFragment((fields + "nativeControlAuth=${android.net.Uri.encode(gatewayUrl)}").joinToString("&"))
      .build()
      .toString()
  }

  /** True when the native connection enforces a TLS pin that this WebView cannot honor. */
  val refusesPinnedGateway: Boolean
    get() = page.tlsFingerprintSha256 != null

  fun installAuth(
    view: WebView,
    download: ((ByteArray) -> Unit)?,
  ): Boolean {
    // Successful platform-CA-trusted handshakes and the page's own WebSockets
    // never invoke onReceivedSslError, so a WebView cannot enforce the native
    // pin across every document and connection. Refuse to install embedded
    // auth, evaluate credentials, or load any remote page while the native
    // connection actually enforces that pin.
    if (refusesPinnedGateway) return false
    val origin = controlUiOriginRule(page.baseUrl) ?: return false
    val root = basePath ?: return false
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.addWebMessageListener(view, NATIVE_GATEWAY_AUTH_BRIDGE, setOf(origin)) { source, message, sourceOrigin, isMainFrame, reply ->
          if (message.type != WebMessageCompat.TYPE_STRING || !isActiveDocument(view) || source !== view || !isMainFrame ||
            !sameControlUiOrigin(sourceOrigin.toString(), page.baseUrl)
          ) {
            return@addWebMessageListener
          }
          val response = respondToChallenge(message.data) ?: return@addWebMessageListener
          if (isActiveDocument(view) && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            reply.postMessage(response)
          }
        }
        if (download != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
          WebViewCompat.addWebMessageListener(view, DOWNLOAD_BRIDGE, setOf(origin)) { source, message, sourceOrigin, isMainFrame, _ ->
            if (message.type != WebMessageCompat.TYPE_ARRAY_BUFFER || !isActiveDocument(view) || source !== view || !isMainFrame ||
              !sameControlUiOrigin(sourceOrigin.toString(), page.baseUrl)
            ) {
              return@addWebMessageListener
            }
            download(message.arrayBuffer)
          }
        }
        terminalToolbar?.install(view, origin) { source, sourceOrigin, isMainFrame ->
          source === view && isMainFrame && isActiveDocument(view) &&
            controlUiPath(view.url.orEmpty()) == "$root/focus/terminal" &&
            sameControlUiOrigin(sourceOrigin, page.baseUrl)
        }
        authInstalled = true
        val payload = controlUiStartupAuth(page)
        authScript =
          WebViewCompat.addDocumentStartJavaScript(
            view,
            """
            (() => {
              if (window.top !== window) return;
              const base = ${JsonPrimitive(root)};
              if (new RegExp(${JsonPrimitive(controlUiDotSegmentPattern.pattern)}, "i").test(location.pathname)) return;
              if (base && location.pathname !== base && !location.pathname.startsWith(base + "/")) return;
              Object.defineProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
                value: $payload,
                configurable: true,
              });
              ${embedded?.let { "window.__OPENCLAW_NATIVE_EMBED__ = { platform: 'android', formFactor: '$it' };" }.orEmpty()}
              if (window.$DOWNLOAD_BRIDGE) window.navigation?.addEventListener("navigate", async event => {
                const url = event.destination.url;
                if (event.downloadRequest == null || !url.startsWith("blob:")) return;
                event.preventDefault();
                const file = await (await fetch(url)).blob();
                const data = new Blob([event.downloadRequest || "download", "\0", file]);
                window.$DOWNLOAD_BRIDGE.postMessage(await data.arrayBuffer());
              });
            })();
            """.trimIndent(),
            setOf(origin),
          )
        return true
      }
    }
    // Platform WebMessagePort is available since API 23, below our minimum SDK.
    usesMessagePort = true
    return true
  }

  private fun isActiveDocument(view: WebView): Boolean = !released && !navigationRetired && isGatewayPage(view.url)

  private fun respondToChallenge(data: String?): String? {
    val request = runCatching { Json.parseToJsonElement(data.orEmpty()) as? JsonObject }.getOrNull()
    val id = (request?.get("id") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (id.isNullOrBlank() || id.length > 128) return null
    return buildJsonObject {
      put("id", id)
      try {
        require(request.keys == setOf("id", "nonce", "signedAt")) { "Invalid native connect request" }
        val nonce = (request["nonce"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val signedAt = (request["signedAt"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
        require(nonce != null && signedAt != null) { "Invalid gateway challenge" }
        val sign = checkNotNull(page.connectAuth) { "Reconnect the app to authenticate this page" }
        put("result", sign(nonce, signedAt))
      } catch (error: IllegalArgumentException) {
        put("error", "Invalid gateway challenge")
      } catch (error: IllegalStateException) {
        put("error", "Reconnect the app to authenticate this page")
        onAuthRefused()
      }
    }.toString()
  }

  override fun onPageCommitVisible(
    view: WebView,
    url: String?,
  ) {
    if (!documentFailed) onLoad(ControlUiLoad.Shown)
  }

  override fun onReceivedError(
    view: WebView,
    request: WebResourceRequest,
    error: WebResourceError,
  ) {
    if (request.isForMainFrame) failDocument()
  }

  override fun onReceivedHttpError(
    view: WebView,
    request: WebResourceRequest,
    errorResponse: WebResourceResponse,
  ) {
    if (!request.isForMainFrame) return
    // A proxy in front of the Gateway answers for the missing sign-in, not for the page.
    if (errorResponse.statusCode == 401 || errorResponse.statusCode == 403) onAuthRefused()
    failDocument()
  }

  override fun onReceivedSslError(
    view: WebView,
    handler: SslErrorHandler,
    error: SslError,
  ) {
    handler.cancel()
    failDocument()
  }

  private fun failDocument() {
    if (released || navigationRetired) return
    documentFailed = true
    onLoad(ControlUiLoad.Failed)
  }

  override fun onPageFinished(
    view: WebView,
    url: String?,
  ) {
    if (!usesMessagePort || !documentStarted || !isActiveDocument(view) || !isGatewayPage(url) || authPort != null) return
    val origin = controlUiOriginRule(page.baseUrl)?.toUri() ?: return
    val ports = view.createWebMessageChannel()
    val nativePort = ports[0]
    authPort = nativePort
    nativePort.setWebMessageCallback(
      object : WebMessagePort.WebMessageCallback() {
        override fun onMessage(
          port: WebMessagePort,
          message: WebMessage,
        ) {
          if (port !== authPort || !isActiveDocument(view)) return
          val response = respondToChallenge(message.data) ?: return
          if (port === authPort && isActiveDocument(view)) port.postMessage(WebMessage(response))
        }
      },
    )
    val payload =
      buildJsonObject {
        put("type", "openclaw.native-control-auth")
        put("gatewayUrl", gatewayUrl)
      }
    // Page scripts have installed their listener by onPageFinished. The platform
    // transfers only to this main-frame origin, never to subframes or a wildcard.
    // The transferred end now belongs to JavaScript; retirement closes our end.
    view.postWebMessage(WebMessage(payload.toString(), arrayOf(ports[1])), origin)
  }

  private fun retireAuth(view: WebView) {
    navigationRetired = true
    authPort?.close()
    authPort = null
    authScript?.remove()
    authScript = null
    if (authInstalled && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.removeWebMessageListener(view, NATIVE_GATEWAY_AUTH_BRIDGE)
      WebViewCompat.removeWebMessageListener(view, DOWNLOAD_BRIDGE)
      terminalToolbar?.retire(view)
    }
    authInstalled = false
  }

  override fun shouldOverrideUrlLoading(
    view: WebView,
    request: WebResourceRequest,
  ): Boolean {
    if (released || navigationRetired) return true
    if (!request.isForMainFrame) return false
    val nextUrl = request.url.toString()
    navigationUrl?.let { expected ->
      if (nextUrl == expected || nextUrl == authenticatedUrl(expected)) return false
      // A streamed page stays mounted; an external link must not retire its auth bridge.
      if (request.hasGesture() && request.url.scheme in setOf("http", "https")) {
        onExternalLink(nextUrl)
      }
      return true
    }
    if (!isGatewayPage(nextUrl)) return true
    // The app may show this destination itself, over a page that stays loaded.
    if (onLeaveRoute(nextUrl)) return true
    retireAuth(view)
    onNavigate(nextUrl)
    return true
  }

  override fun doUpdateVisitedHistory(
    view: WebView,
    url: String?,
    isReload: Boolean,
  ) {
    // Links inside the single-page app change history without asking shouldOverrideUrlLoading.
    if (embedded != null && !isReload && url != null && isActiveDocument(view) && onLeaveRoute(url) && view.canGoBack()) view.goBack()
  }

  override fun onPageStarted(
    view: WebView,
    url: String?,
    favicon: Bitmap?,
  ) {
    if (!isGatewayPage(url)) {
      retireAuth(view)
    } else if (documentStarted && !released && !navigationRetired) {
      // Full document navigation/reload gets a fresh bridge, unlike SPA history changes.
      // Queued callbacks from the old document retain only the retired listener.
      retireAuth(view)
      view.stopLoading()
      onNavigate(checkNotNull(url))
    }
    documentStarted = true
  }

  fun release(view: WebView) {
    if (released) return
    released = true
    retireAuth(view)
    view.stopLoading()
    view.destroy()
  }

  override fun onRenderProcessGone(
    view: WebView,
    detail: RenderProcessGoneDetail,
  ): Boolean {
    if (released) return true
    released = true
    retireAuth(view)
    // The renderer cannot be reused. Detach and destroy this instance before
    // advancing the Compose key so the authenticated page gets a fresh process.
    (view.parent as? ViewGroup)?.removeView(view)
    view.destroy()
    onRendererGone()
    return true
  }
}
