package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import android.util.Base64
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.viewinterop.AndroidView

/** A diagram that pinches to zoom inside the space it is given. */
@Composable
internal fun ChatMermaidPreview(
  svg: String,
  background: Color,
) {
  var failed by remember(svg) { mutableStateOf(false) }
  if (failed) {
    ClawEmptyState(title = nativeString("Diagram preview unavailable"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_broken_image))
  } else {
    MermaidSvgView(svg, background, onFailure = { failed = true })
  }
}

// SVG stays an image document, not inline active markup. JavaScript and every network/
// file route are disabled; native WebView zoom keeps labels sharp without another engine.
@Suppress("DEPRECATION")
@Composable
private fun MermaidSvgView(
  svg: String,
  background: Color,
  onFailure: () -> Unit,
) {
  val html = remember(svg) { mermaidPreviewHtml(svg) }
  key(svg, background) {
    val handle = remember { MermaidPreviewHandle() }
    AndroidView(
      modifier = Modifier.fillMaxSize(),
      factory = { context ->
        WebView(context).apply {
          // WRAP_CONTENT forces WebView's CSS viewport height to zero, even with exact measured bounds.
          layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
          setBackgroundColor(background.toArgb())
          settings.apply {
            javaScriptEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            blockNetworkLoads = true
            domStorageEnabled = false
            databaseEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            builtInZoomControls = true
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(true)
            setSupportMultipleWindows(false)
          }
          webViewClient =
            object : WebViewClient() {
              override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?,
              ): Boolean = true

              override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
              ): WebResourceResponse? = if (request?.url?.scheme == "data") null else emptyRenderResponse()

              override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail,
              ): Boolean {
                handle.release(view)
                onFailure()
                return true
              }
            }
          loadDataWithBaseURL("$CHAT_RENDER_ORIGIN/mermaid-preview/", html, "text/html", "UTF-8", null)
        }
      },
      onRelease = handle::release,
    )
  }
}

private class MermaidPreviewHandle {
  private var released = false

  fun release(view: WebView) {
    if (released) return
    released = true
    (view.parent as? ViewGroup)?.removeView(view)
    view.destroy()
  }
}

private fun mermaidPreviewHtml(svg: String): String {
  // A diagram opens at its own size, or narrower to fit. Without a size it fills the width.
  val width = Regex("""viewBox="[^"\s]+\s+[^"\s]+\s+([0-9.]+)""").find(svg)?.let { "${it.groupValues[1]}px" } ?: "100%"
  val encoded = Base64.encodeToString(svg.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
  return """
    <!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=8, user-scalable=yes">
    <style>html,body{margin:0;min-height:100%;background:transparent}body{padding:8px 12px 24px;box-sizing:border-box}img{display:block;width:$width;max-width:100%;height:auto;margin:0 auto}</style>
    </head><body><img alt="" src="data:image/svg+xml;base64,$encoded"></body></html>
    """.trimIndent()
}
