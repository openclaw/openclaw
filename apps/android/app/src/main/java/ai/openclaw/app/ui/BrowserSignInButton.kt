package ai.openclaw.app.ui

import ai.openclaw.app.BrowserSignInActivity
import ai.openclaw.app.NodeApp
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import ai.openclaw.app.gateway.gatewayProxyDestination as browserDestination

@Composable
internal fun BrowserSignInButton(
  endpoint: GatewayEndpoint,
  enabled: Boolean = true,
  signedIn: Boolean = false,
  onConnect: () -> Unit,
) {
  val target = remember(endpoint) { runCatching { browserDestination(endpoint) }.getOrNull() } ?: return
  val context = LocalContext.current
  val app = context.applicationContext as NodeApp
  val scope = rememberCoroutineScope()
  val launcher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { }
  var changing by remember(target) { mutableStateOf(false) }
  var error by remember(target) { mutableStateOf<String?>(null) }
  Column {
    error?.let { Text(it, color = ClawTheme.colors.warning) }
    ClawSecondaryButton(
      enabled = enabled && !changing,
      text = nativeString("Sign in with browser"),
      onClick = {
        changing = true
        error = null
        scope.launch {
          try {
            val login = app.beginBrowserSignIn(target)
            try {
              launcher.launch(Intent(context, BrowserSignInActivity::class.java).putExtra(BrowserSignInActivity.ATTEMPT_ID, login.profileName))
              onConnect()
            } catch (failure: Exception) {
              app.browserSessions.cancel(login)
              throw failure
            }
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            error = nativeString("Could not open browser sign-in.")
          } finally {
            changing = false
          }
        }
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
              app.signOutBrowserSession(target)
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
