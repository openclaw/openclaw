package ai.openclaw.app

import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTheme
import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal fun browserSecurityOrigin(url: String): String? =
  url
    .toHttpUrlOrNull()
    ?.takeIf { it.isHttps }
    ?.browserSessionOrigin()
    ?.removeSuffix("/")

@Composable
internal fun BrowserSignInScreen(
  currentUrl: String,
  error: String?,
  browser: View?,
  busy: Boolean,
  canContinue: Boolean,
  onCancel: () -> Unit,
  onContinue: () -> Unit,
) {
  val origin = browserSecurityOrigin(currentUrl) ?: nativeString("Opening secure sign-in")
  Surface(Modifier.fillMaxSize().testTag("browser-signin-root"), color = ClawTheme.colors.canvas, contentColor = ClawTheme.colors.text) {
    BoxWithConstraints(
      Modifier
        .fillMaxSize()
        .safeDrawingPadding()
        .imePadding()
        .padding(8.dp),
    ) {
      val compact = maxHeight < 400.dp
      Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().heightIn(max = 64.dp), verticalAlignment = Alignment.CenterVertically) {
          Text(
            origin,
            style = ClawTheme.type.body,
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
            modifier = Modifier.weight(1f).testTag("browser-security-origin").semantics { contentDescription = origin },
          )
          ClawPlainIconButton(Icons.Default.Close, nativeString("Cancel"), onClick = onCancel, enabled = !busy)
          if (compact) {
            ClawPlainIconButton(Icons.AutoMirrored.Filled.ArrowForward, nativeString("Continue in OpenClaw"), onClick = onContinue, enabled = canContinue)
          }
        }
        if (error != null && !compact) {
          Text(error, color = ClawTheme.colors.warning, style = ClawTheme.type.body, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.heightIn(max = 64.dp))
        }
        Box(Modifier.fillMaxWidth().weight(1f).clipToBounds()) {
          browser?.let { view ->
            AndroidView(factory = { view }, modifier = Modifier.fillMaxSize().testTag("browser-viewport"))
          }
          if (error != null && compact) {
            Surface(color = ClawTheme.colors.canvas) {
              Text(error, color = ClawTheme.colors.warning, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
          }
        }
        if (!compact) {
          Row(Modifier.fillMaxWidth().heightIn(max = 64.dp), verticalAlignment = Alignment.CenterVertically) {
            ClawPrimaryButton(nativeString("Continue in OpenClaw"), onClick = onContinue, enabled = canContinue, modifier = Modifier.weight(1f))
          }
        }
      }
    }
  }
}
