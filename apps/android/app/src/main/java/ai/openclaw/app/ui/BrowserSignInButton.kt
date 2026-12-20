package ai.openclaw.app.ui

import ai.openclaw.app.BrowserSignInActivity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.browserSessionOrigin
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
import androidx.compose.runtime.collectAsState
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

private enum class BrowserConfirmation {
  Enroll,
  Replace,
  SignOut,
  Leave,
}

@Composable
private fun BrowserConfirmationPrompt(
  action: BrowserConfirmation,
  onCancel: () -> Unit,
  onConfirm: () -> Unit,
) {
  FoldAwarePrompt(
    onDismissRequest = onCancel,
    title =
      when (action) {
        BrowserConfirmation.Enroll -> nativeString("Use browser sign-in?")
        BrowserConfirmation.Replace -> nativeString("Replace browser sign-in?")
        BrowserConfirmation.SignOut -> nativeString("Sign out of browser session?")
        BrowserConfirmation.Leave -> nativeString("Change proxy login?")
      },
    text = {
      Text(
        when (action) {
          BrowserConfirmation.Enroll -> nativeString("Signing in clears local chats, unsent drafts, and device access for Gateways sharing this login. Server history stays intact.")
          BrowserConfirmation.Replace -> nativeString("This signs you out of the current browser session. Signing in again clears local chats, unsent drafts, and device access for Gateways sharing this login. Server history stays intact.")
          BrowserConfirmation.Leave -> nativeString("Changing login clears this Gateway’s local chats, unsent drafts, queued messages, and device access. Server history stays intact.")
          BrowserConfirmation.SignOut -> nativeString("Signing out clears local chats, unsent drafts, and device access for all Gateways sharing this login. Server history stays intact.")
        },
      )
    },
    actions = {
      TextButton(onClick = onCancel) { Text(nativeString("Cancel")) }
      TextButton(onClick = onConfirm) {
        Text(
          when (action) {
            BrowserConfirmation.Enroll -> nativeString("Sign in")
            BrowserConfirmation.Replace -> nativeString("Replace sign-in")
            BrowserConfirmation.SignOut -> nativeString("Sign out")
            BrowserConfirmation.Leave -> nativeString("Change login")
          },
        )
      }
    },
  )
}

@Composable
internal fun confirmBrowserExit(
  required: Boolean,
  onConfirm: () -> Unit,
): () -> Unit {
  if (!required) return onConfirm
  var asking by remember { mutableStateOf(false) }
  if (asking) {
    BrowserConfirmationPrompt(BrowserConfirmation.Leave, onCancel = { asking = false }) {
      asking = false
      onConfirm()
    }
  }
  return { asking = true }
}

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
  val pendingSignOuts by app.browserSessions.pendingSignOuts.collectAsState()
  var changing by remember(target) { mutableStateOf(false) }
  var error by remember(target) { mutableStateOf<String?>(null) }
  var confirmation by remember(target) { mutableStateOf<BrowserConfirmation?>(null) }

  fun launch() {
    error = null
    onConnect { profile ->
      check(!activity.isFinishing && !activity.isDestroyed)
      activity.startActivity(Intent(activity, BrowserSignInActivity::class.java).putExtra(BrowserSignInActivity.ATTEMPT_ID, profile))
    }
  }

  fun signOut(retry: Boolean = false) {
    changing = true
    error = null
    app.launchRuntimeTask {
      try {
        viewModel.signOutBrowserSession(target, retry)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        withContext(Dispatchers.Main.immediate) { error = nativeString("Could not sign out. Try again.") }
      } finally {
        withContext(Dispatchers.Main.immediate) { changing = false }
      }
    }
  }

  confirmation?.let { action ->
    BrowserConfirmationPrompt(action, onCancel = { confirmation = null }) {
      confirmation = null
      if (action == BrowserConfirmation.SignOut) signOut() else launch()
    }
  }
  Column {
    error?.let { Text(it, color = ClawTheme.colors.warning) }
    if (target.browserSessionOrigin() in pendingSignOuts && !changing) {
      ClawSecondaryButton(
        text = nativeString("Finish signing out"),
        enabled = enabled,
        onClick = { signOut(retry = true) },
        modifier = Modifier.fillMaxWidth(),
      )
      return@Column
    }
    ClawSecondaryButton(
      enabled = enabled && !changing,
      text = nativeString("Sign in with browser"),
      onClick = {
        when {
          app.browserSessions.hasSession(target) -> confirmation = BrowserConfirmation.Replace
          app.browserSessions.ownsAccountData(target.browserSessionOrigin()) || viewModel.pairedGateways.value.any { it.stableId == endpoint.stableId } -> confirmation = BrowserConfirmation.Enroll
          else -> launch()
        }
      },
      modifier = Modifier.fillMaxWidth(),
    )
    if (signedIn) {
      ClawSecondaryButton(
        text = nativeString("Sign out of saved browser session"),
        enabled = !changing,
        onClick = { confirmation = BrowserConfirmation.SignOut },
        modifier = Modifier.fillMaxWidth(),
      )
    }
  }
}
