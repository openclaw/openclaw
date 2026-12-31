package ai.openclaw.app.ui

import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val TERMINAL_TOOLBAR_BRIDGE = "OpenClawTerminalToolbar"

/** Lets the hosted terminal draw its own bar. The native bar stays until the page reports one. */
internal class TerminalToolbarBridge(
  val gatewayName: () -> String,
  val onVisibleChange: (Boolean) -> Unit,
  val onBack: () -> Unit,
  val fileChooser: TerminalFileChooser,
) {
  private var page: JavaScriptReplyProxy? = null

  var keyboardVisible = false
    set(value) {
      if (field == value) return
      field = value
      describeHost()
    }

  private fun describeHost() {
    page?.postMessage(
      buildJsonObject {
        put("gatewayName", gatewayName())
        put("keyboardVisible", keyboardVisible)
        put("choosesFiles", true)
      }.toString(),
    )
  }

  fun install(
    view: WebView,
    origin: String,
    accepts: (source: WebView, sourceOrigin: String, isMainFrame: Boolean) -> Boolean,
  ) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(view, TERMINAL_TOOLBAR_BRIDGE, setOf(origin)) { source, message, sourceOrigin, isMainFrame, reply ->
      if (message.type != WebMessageCompat.TYPE_STRING || !accepts(source, sourceOrigin.toString(), isMainFrame)) {
        return@addWebMessageListener
      }
      when (message.data) {
        "shown" -> {
          page = reply
          onVisibleChange(true)
          describeHost()
        }

        "hidden" -> {
          page = null
          onVisibleChange(false)
        }

        "back" -> {
          onBack()
        }
      }
    }
  }

  fun retire(view: WebView) {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.removeWebMessageListener(view, TERMINAL_TOOLBAR_BRIDGE)
    }
    page = null
    onVisibleChange(false)
  }
}
