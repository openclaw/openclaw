package ai.openclaw.app.ui

import ai.openclaw.app.BrowserSignInActivity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Intent
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import ai.openclaw.app.gateway.gatewayProxyDestination as browserDestination

internal typealias LaunchBrowserSignIn = (String) -> Unit

@Composable
internal fun BrowserSignInButton(
  viewModel: MainViewModel,
  endpoint: GatewayEndpoint,
  enabled: Boolean = true,
  signedIn: Boolean = false,
  onConnect: (LaunchBrowserSignIn) -> Unit,
) {
  val target = remember(endpoint) { runCatching { browserDestination(endpoint) }.getOrNull() } ?: return
  val activity = LocalActivity.current ?: return
  val app = activity.application as NodeApp
  var changing by remember(target) { mutableStateOf(false) }
  var error by remember(target) { mutableStateOf<String?>(null) }
  var confirmReplacement by remember(target) { mutableStateOf(false) }

  fun launch() {
    error = null
    onConnect { profile ->
      check(!activity.isFinishing && !activity.isDestroyed)
      activity.startActivity(Intent(activity, BrowserSignInActivity::class.java).putExtra(BrowserSignInActivity.ATTEMPT_ID, profile))
    }
  }

  if (confirmReplacement) {
    FoldAwarePrompt(
      onDismissRequest = { confirmReplacement = false },
      title = nativeString("Replace browser sign-in?"),
      text = {
        Text(nativeString("This signs you out of the current browser session. Signing in again clears local chats, unsent drafts, and device access for Gateways sharing this login. Server history stays intact."))
      },
      actions = {
        TextButton(onClick = { confirmReplacement = false }) { Text(nativeString("Cancel")) }
        TextButton(onClick = {
          confirmReplacement = false
          launch()
        }) { Text(nativeString("Replace sign-in")) }
      },
    )
  }
  Column {
    error?.let { Text(it, color = ClawTheme.colors.warning) }
    ClawSecondaryButton(
      enabled = enabled && !changing,
      text = nativeString("Sign in with browser"),
      onClick = {
        if (app.browserSessions.hasSession(target)) confirmReplacement = true else launch()
      },
      modifier = Modifier.fillMaxWidth(),
    )
    if (signedIn) {
      ClawSecondaryButton(
        text = nativeString("Sign out of saved browser session"),
        enabled = !changing,
        onClick = {
          changing = true
          error = null
          app.launchRuntimeTask {
            try {
              viewModel.signOutBrowserSession(target)
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (_: Exception) {
              withContext(Dispatchers.Main.immediate) { error = nativeString("Could not sign out. Try again.") }
            } finally {
              withContext(Dispatchers.Main.immediate) { changing = false }
            }
          }
        },
        modifier = Modifier.fillMaxWidth(),
      )
    }
  }
}
