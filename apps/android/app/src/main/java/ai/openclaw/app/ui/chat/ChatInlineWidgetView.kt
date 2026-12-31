package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatWidgetPreview
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.ChatWidgetSurfaceRole
import ai.openclaw.app.gateway.GatewayTlsParams
import ai.openclaw.app.gateway.buildGatewayTlsConfig
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.AppDropdownMenu
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.BufferedSource
import java.io.ByteArrayInputStream
import java.net.URI
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit

private const val INLINE_WIDGET_PROFILE_PREFIX = "openclaw-inline-widget-"
private const val INLINE_WIDGET_DOCUMENT_MAX_BYTES = 10L * 1024 * 1024
private const val INLINE_WIDGET_FETCH_TIMEOUT_SECONDS = 8L
private const val HTTP_HEADER_ACCEPT = "Accept"
private const val HTTP_HEADER_CACHE_CONTROL = "Cache-Control"

// Socket closure may block and must finish after the widget's composition is gone.
private val inlineWidgetCleanupScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

internal fun closeWidgetClientAsync(client: OkHttpClient) {
  inlineWidgetCleanupScope.launch {
    client.dispatcher.cancelAll()
    client.connectionPool.evictAll()
  }
}

internal fun hasWidgetResourcePolicy(contentSecurityPolicy: String?): Boolean {
  val directives =
    contentSecurityPolicy
      ?.split(';')
      ?.map { it.trim().lowercase(Locale.US).split(Regex("\\s+")) }
      ?: return false
  val defaultSource = directives.firstOrNull { it.firstOrNull() == "default-src" }?.drop(1)
  val sandbox = directives.firstOrNull { it.firstOrNull() == "sandbox" }?.drop(1)
  return defaultSource == listOf("'none'") && sandbox == listOf("allow-scripts")
}

@Composable
internal fun ChatInlineWidget(
  preview: ChatWidgetPreview,
  resolverReady: Boolean,
  resolveResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
) {
  var resolvedResource by remember(preview.path) { mutableStateOf<ChatWidgetResource?>(null) }
  var unavailable by remember(preview.path) { mutableStateOf(false) }
  var recoveryAttempts by remember(preview.path) { mutableIntStateOf(0) }
  var refreshRequestId by remember(preview.path) { mutableStateOf<UUID?>(null) }
  var attempt by remember(preview.path) { mutableIntStateOf(0) }
  var expanded by remember(preview.path) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val isolatedProfileSupported = remember { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }

  fun handleFailure(
    resource: ChatWidgetResource,
    rendererGone: Boolean,
  ) {
    if (resolvedResource != resource) return
    if (rendererGone) {
      // onRenderProcessGone destroys the unusable WebView immediately. Drop
      // Compose's resource reference even when its replacement is in flight.
      resolvedResource = null
      unavailable = false
    }
    if (refreshRequestId != null) return
    if (recoveryAttempts >= ChatWidgetSurfaceRole.entries.size) {
      resolvedResource = null
      unavailable = true
      return
    }

    recoveryAttempts += 1
    val requestId = UUID.randomUUID()
    refreshRequestId = requestId
    scope.launch {
      val replacement = resolveResource(preview.path, resource)
      if (refreshRequestId != requestId) return@launch
      refreshRequestId = null
      resolvedResource = replacement
      unavailable = replacement == null
    }
  }

  LaunchedEffect(preview.path, resolverReady, attempt) {
    refreshRequestId = null
    if (!resolverReady) return@LaunchedEffect
    resolvedResource = resolveResource(preview.path, null)
    unavailable = resolvedResource == null
    recoveryAttempts = 0
  }

  val resource = resolvedResource
  when {
    resource != null && isolatedProfileSupported -> {
      ChatWidgetSurface(
        preview = preview,
        resource = resource,
        modifier =
          Modifier
            .fillMaxWidth()
            .height(preview.height.dp)
            .clip(RoundedCornerShape(14.dp))
            .border(1.dp, ClawTheme.colors.border, RoundedCornerShape(14.dp)),
        onFailure = { rendererGone -> handleFailure(resource, rendererGone) },
        onExpand = { expanded = true },
      )
      if (expanded) {
        ChatMediaSheet(preview.title?.trim()?.takeIf(String::isNotEmpty) ?: nativeString("Preview"), onDismiss = { expanded = false }) {
          ChatWidgetSurface(
            preview = preview,
            resource = resource,
            modifier = Modifier.fillMaxWidth().weight(1f),
            onFailure = { rendererGone -> handleFailure(resource, rendererGone) },
          )
        }
      }
    }

    unavailable || resource != null -> {
      ClawStatusStrip(
        text = nativeString("Preview unavailable"),
        modifier = Modifier.padding(vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_broken_image),
        inline = true,
        actionLabel = nativeString("Retry").takeIf { isolatedProfileSupported || resource == null },
        onAction = {
          expanded = false
          unavailable = false
          attempt += 1
        },
      )
    }

    else -> {
      Box(modifier = Modifier.fillMaxWidth().height(48.dp), contentAlignment = Alignment.Center) { ClawSpinner(nativeString("Loading preview"), color = ClawTheme.colors.textMuted) }
    }
  }
}

@Composable
private fun ChatWidgetSurface(
  preview: ChatWidgetPreview,
  resource: ChatWidgetResource,
  modifier: Modifier,
  onFailure: (Boolean) -> Unit,
  onExpand: (() -> Unit)? = null,
) {
  var exportTarget by remember(resource) { mutableStateOf<WebView?>(null) }
  var exportInFlight by remember(resource) { mutableStateOf(false) }
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val allowsScripts = preview.sandbox == "scripts"

  fun export(destination: ChatWidgetExportDestination) {
    val webView = exportTarget ?: return
    exportTarget = null
    exportInFlight = true
    scope.launch {
      // Let the popup dismiss before PixelCopy snapshots the activity window.
      withFrameNanos { }
      val result =
        try {
          Result.success(exportChatWidgetImage(context, webView, preview.title, destination))
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          Result.failure(error)
        }
      exportInFlight = false
      val message =
        when {
          result.isFailure && destination == ChatWidgetExportDestination.Clipboard -> nativeString("Could not copy widget image")
          result.isFailure -> nativeString("Could not save widget image")
          destination == ChatWidgetExportDestination.Clipboard -> nativeString("Widget image copied")
          else -> nativeString("Widget image saved to Downloads")
        }
      Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    }
  }

  Box(modifier.background(ClawTheme.colors.surface)) {
    // Resource identity owns the WebView, isolated profile, and cleanup handle together.
    key(resource, allowsScripts) {
      InlineWidgetWebView(
        resource = resource,
        allowsScripts = allowsScripts,
        onLongPress = { webView -> if (!exportInFlight) exportTarget = webView },
        onRelease = { webView -> if (exportTarget === webView) exportTarget = null },
        onFailure = { onFailure(false) },
        onRendererGone = {
          exportTarget = null
          onFailure(true)
        },
      )
    }
    onExpand?.let {
      Box(
        Modifier.align(Alignment.TopEnd).size(ClawTheme.spacing.touchTarget).clickable(role = Role.Button, onClick = it),
        contentAlignment = Alignment.Center,
      ) {
        Box(
          Modifier.size(28.dp).background(ChatMediaStage.copy(alpha = 0.4f), CircleShape).border(1.dp, Color.White.copy(alpha = 0.18f), CircleShape),
          contentAlignment = Alignment.Center,
        ) {
          Icon(
            ImageVector.vectorResource(R.drawable.ic_symbol_open_in_full),
            contentDescription = nativeString("Expand \${name}", preview.title?.trim()?.takeIf(String::isNotEmpty) ?: nativeString("Preview")),
            modifier = Modifier.size(15.dp),
            tint = Color.White,
          )
        }
      }
    }
    AppDropdownMenu(
      expanded = exportTarget != null,
      onDismissRequest = { exportTarget = null },
    ) {
      DropdownMenuItem(
        text = { Text(nativeString("Copy image")) },
        leadingIcon = { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_content_copy), contentDescription = null) },
        onClick = { export(ChatWidgetExportDestination.Clipboard) },
      )
      DropdownMenuItem(
        text = { Text(nativeString("Save image")) },
        leadingIcon = { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_download), contentDescription = null) },
        onClick = { export(ChatWidgetExportDestination.Downloads) },
      )
    }
  }
}

@SuppressLint("SetJavaScriptEnabled")
@Suppress("DEPRECATION")
@Composable
private fun InlineWidgetWebView(
  resource: ChatWidgetResource,
  allowsScripts: Boolean,
  onLongPress: (WebView) -> Unit,
  onRelease: (WebView) -> Unit,
  onFailure: () -> Unit,
  onRendererGone: () -> Unit,
) {
  val profileName = remember(resource, allowsScripts) { newInlineWidgetProfileName() }
  val handle = remember(profileName) { InlineWidgetWebViewHandle() }
  val currentOnLongPress by rememberUpdatedState(onLongPress)
  val currentOnRelease by rememberUpdatedState(onRelease)
  AndroidView(
    modifier = Modifier.fillMaxSize(),
    factory = { context ->
      val webView = createIsolatedWebView(context, profileName)
      val client =
        InlineWidgetWebViewClient(
          resource = resource,
          onFailure = onFailure,
          onRendererGone = onRendererGone,
        )
      handle.bind(client)
      webView.apply {
        setOnLongClickListener {
          currentOnLongPress(this)
          true
        }
        settings.setAllowContentAccess(false)
        settings.setAllowFileAccess(false)
        settings.setAllowFileAccessFromFileURLs(false)
        settings.setAllowUniversalAccessFromFileURLs(false)
        settings.setSafeBrowsingEnabled(true)
        settings.javaScriptEnabled = allowsScripts
        settings.domStorageEnabled = false
        settings.cacheMode = WebSettings.LOAD_NO_CACHE
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        isHorizontalScrollBarEnabled = false
        webViewClient = client
        loadUrl(resource.url)
      }
    },
    onRelease = { webView ->
      currentOnRelease(webView)
      handle.release(webView)
      deleteInlineWidgetProfile(profileName)
    },
  )
}

private class InlineWidgetWebViewHandle {
  private var client: InlineWidgetWebViewClient? = null

  fun bind(client: InlineWidgetWebViewClient) {
    this.client = client
  }

  fun release(view: WebView) {
    client?.release(view)
    client = null
  }
}

internal fun newInlineWidgetProfileName(): String = "$INLINE_WIDGET_PROFILE_PREFIX${UUID.randomUUID()}"

internal fun createIsolatedWebView(
  context: Context,
  profileName: String,
): WebView {
  pruneStaleInlineWidgetProfiles()
  check(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) { "isolated WebView profiles are unavailable" }
  return WebView(context).also { WebViewCompat.setProfile(it, profileName) }
}

private fun pruneStaleInlineWidgetProfiles() {
  if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
  val store = ProfileStore.getInstance()
  store.allProfileNames
    .asSequence()
    .filter { it.startsWith(INLINE_WIDGET_PROFILE_PREFIX) }
    .forEach { profileName -> runCatching { store.deleteProfile(profileName) } }
}

internal fun deleteInlineWidgetProfile(profileName: String) {
  if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
  val store = ProfileStore.getInstance()
  val deleted = runCatching { store.deleteProfile(profileName) }.getOrDefault(false)
  if (!deleted) {
    Handler(Looper.getMainLooper()).post {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        runCatching { ProfileStore.getInstance().deleteProfile(profileName) }
      }
    }
  }
}

private class InlineWidgetWebViewClient(
  private val resource: ChatWidgetResource,
  private val onFailure: () -> Unit,
  private val onRendererGone: () -> Unit,
) : WebViewClient() {
  private val documentClient = buildWidgetClient(resource.tls)

  @Volatile private var allowsStaticResources = false

  @Volatile private var released = false

  fun release(
    view: WebView,
    rendererGone: Boolean = false,
  ): Boolean {
    if (released) return false
    released = true
    view.setOnLongClickListener(null)
    if (rendererGone) {
      // A renderer-less WebView must be removed before asynchronous recovery.
      (view.parent as? ViewGroup)?.removeView(view)
    } else {
      view.stopLoading()
    }
    allowsStaticResources = false
    closeWidgetClientAsync(documentClient)
    if (!rendererGone) view.removeAllViews()
    view.destroy()
    return true
  }

  override fun onPageCommitVisible(
    view: WebView,
    url: String,
  ) {
    // Compose can retain the pre-navigation WebView layer until the first damage event.
    // Invalidate once committed so the initial widget frame paints without user input.
    view.postInvalidateOnAnimation()
  }

  override fun shouldOverrideUrlLoading(
    view: WebView,
    request: WebResourceRequest,
  ): Boolean =
    request.isForMainFrame &&
      (!request.method.equals("GET", ignoreCase = true) || !sameDocument(resource.url, request.url.toString()))

  override fun shouldInterceptRequest(
    view: WebView,
    request: WebResourceRequest,
  ): WebResourceResponse? {
    if (released) return widgetErrorResponse(statusCode = 403, reason = "Blocked")
    val scheme = request.url.scheme?.lowercase()
    if (scheme != "http" && scheme != "https") return null
    if (!request.isForMainFrame) {
      // The document's Gateway-authored CSP decides which static origins and resource types may load.
      return if (allowsStaticResources && scheme == "https" && request.method.equals("GET", ignoreCase = true)) {
        null
      } else {
        widgetErrorResponse(statusCode = 403, reason = "Blocked")
      }
    }
    val allowed =
      request.method.equals("GET", ignoreCase = true) &&
        sameDocument(resource.url, request.url.toString())
    if (!allowed) return widgetErrorResponse(statusCode = 403, reason = "Blocked")
    allowsStaticResources = false
    if (resource.tls != null && scheme != "https") return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
    val response = fetchWidgetDocument(client = documentClient, url = request.url.toString())
    if (released) return widgetErrorResponse(statusCode = 403, reason = "Blocked")
    allowsStaticResources = hasWidgetResourcePolicy(response.responseHeaders?.get("Content-Security-Policy"))
    return response
  }

  override fun onReceivedError(
    view: WebView,
    request: WebResourceRequest,
    error: WebResourceError,
  ) {
    if (request.isForMainFrame) onFailure()
  }

  override fun onReceivedHttpError(
    view: WebView,
    request: WebResourceRequest,
    errorResponse: WebResourceResponse,
  ) {
    if (request.isForMainFrame && errorResponse.statusCode >= 400) onFailure()
  }

  override fun onRenderProcessGone(
    view: WebView,
    detail: RenderProcessGoneDetail,
  ): Boolean {
    if (release(view, rendererGone = true)) onRendererGone()
    return true
  }
}

internal fun buildWidgetClient(params: GatewayTlsParams?): OkHttpClient {
  val builder = OkHttpClient.Builder()
  buildGatewayTlsConfig(params)?.let { tls ->
    builder.sslSocketFactory(tls.sslSocketFactory, tls.trustManager).hostnameVerifier(tls.hostnameVerifier)
  }
  return builder
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .cache(null)
    .callTimeout(INLINE_WIDGET_FETCH_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    .build()
}

internal fun fetchWidgetDocument(
  client: OkHttpClient,
  url: String,
): WebResourceResponse =
  try {
    val request =
      Request
        .Builder()
        .url(url)
        .header(HTTP_HEADER_ACCEPT, "text/html")
        .header(HTTP_HEADER_CACHE_CONTROL, "no-cache")
        .get()
        .build()
    client.newCall(request).execute().use { response ->
      if (!response.isSuccessful) return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
      val body = response.body
      val contentType = body.contentType() ?: return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
      val mimeType = "${contentType.type}/${contentType.subtype}".lowercase(Locale.US)
      if (mimeType != "text/html") return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
      val contentLength = body.contentLength()
      if (contentLength > INLINE_WIDGET_DOCUMENT_MAX_BYTES) return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
      val bytes =
        readBoundedWidgetDocument(
          source = body.source(),
          maxBytes = INLINE_WIDGET_DOCUMENT_MAX_BYTES.toInt(),
        ) ?: return widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
      val responseHeaders =
        listOf(
          "Cache-Control",
          "Content-Security-Policy",
          "Permissions-Policy",
          "Referrer-Policy",
          "X-Content-Type-Options",
        ).mapNotNull { name -> response.header(name)?.let { name to it } }.toMap()
      WebResourceResponse(
        mimeType,
        contentType.charset(Charsets.UTF_8)?.name() ?: Charsets.UTF_8.name(),
        response.code,
        response.message.ifBlank { "OK" },
        responseHeaders,
        ByteArrayInputStream(bytes),
      )
    }
  } catch (_: Exception) {
    widgetErrorResponse(statusCode = 502, reason = "Widget unavailable")
  }

internal fun readBoundedWidgetDocument(
  source: BufferedSource,
  maxBytes: Int,
): ByteArray? {
  require(maxBytes in 0 until Int.MAX_VALUE)
  val buffer = ByteArray(maxBytes + 1)
  var offset = 0
  while (offset < buffer.size) {
    val read = source.read(buffer, offset, buffer.size - offset)
    if (read == -1) break
    if (read == 0) return null
    offset += read
  }
  if (offset > maxBytes) return null
  return buffer.copyOf(offset)
}

private fun sameDocument(
  expected: String,
  candidate: String,
): Boolean {
  val expectedUri = runCatching { URI(expected) }.getOrNull() ?: return false
  val candidateUri = runCatching { URI(candidate) }.getOrNull() ?: return false
  return expectedUri.scheme == candidateUri.scheme &&
    expectedUri.rawAuthority == candidateUri.rawAuthority &&
    expectedUri.rawPath == candidateUri.rawPath &&
    expectedUri.rawQuery == candidateUri.rawQuery
}

private fun widgetErrorResponse(
  statusCode: Int,
  reason: String,
): WebResourceResponse =
  WebResourceResponse(
    "text/plain",
    "UTF-8",
    statusCode,
    reason,
    mapOf("Cache-Control" to "no-store"),
    ByteArrayInputStream(ByteArray(0)),
  )
