package ai.openclaw.app.ui

import ai.openclaw.app.BrowserSignInActivity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import android.content.Intent
import androidx.activity.compose.LocalActivity
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal typealias LaunchBrowserSignIn = (String) -> Unit

private enum class BrowserConfirmation(
  val title: NativeText,
  val warning: NativeText,
  val confirm: NativeText,
) {
  Enroll(
    nativeText("Use browser sign-in?"),
    nativeText("Signing in clears local chats, unsent drafts, and device access for Gateways sharing this login. Server history stays intact."),
    nativeText("Sign in"),
  ),
  Replace(
    nativeText("Replace browser sign-in?"),
    nativeText("This signs you out of the current browser session. Signing in again clears local chats, unsent drafts, and device access for Gateways sharing this login. Server history stays intact."),
    nativeText("Replace sign-in"),
  ),
  SignOut(
    nativeText("Sign out of browser session?"),
    nativeText("Signing out clears local chats, unsent drafts, and device access for all Gateways sharing this login. Server history stays intact."),
    nativeText("Sign out"),
  ),
  Leave(
    nativeText("Change proxy login?"),
    nativeText("Changing login clears this Gateway’s local chats, unsent drafts, queued messages, and device access. Server history stays intact."),
    nativeText("Change login"),
  ),
}

@Composable
private fun BrowserConfirmationPrompt(
  action: BrowserConfirmation,
  onCancel: () -> Unit,
  onConfirm: () -> Unit,
) {
  FoldAwarePrompt(
    onDismissRequest = onCancel,
    title = action.title.resolveNativeText(),
    text = { Text(action.warning.resolveNativeText()) },
    actions = {
      TextButton(onClick = onCancel) { Text(nativeString("Cancel")) }
      TextButton(onClick = onConfirm) { Text(action.confirm.resolveNativeText()) }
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

/** Starting, replacing or ending one browser login, with the confirmation each of them needs. */
internal class BrowserSignIn(
  val signOutPending: Boolean,
  val changing: Boolean,
  val error: String?,
  val start: () -> Unit,
  // For a page that already states the origin and this warning, so nothing asks twice.
  val startWarning: () -> String?,
  val launch: () -> Unit,
  val signOutWarning: String,
  val signOut: () -> Unit,
  val finishSigningOut: () -> Unit,
)

@Composable
internal fun browserLeaveWarning(): String = BrowserConfirmation.Leave.warning.resolveNativeText()

@Composable
internal fun rememberBrowserSignIn(
  viewModel: MainViewModel,
  endpoint: GatewayEndpoint,
  onConnect: (LaunchBrowserSignIn) -> Unit,
): BrowserSignIn? {
  val target = rememberProxyDestination(endpoint) ?: return null
  val activity = LocalActivity.current ?: return null
  val app = activity.application as NodeApp
  val sessions = app.browserSessions
  val pendingSignOuts by sessions.pendingSignOuts.collectAsState()
  val origin = target.browserSessionOrigin()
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
      launch()
    }
  }

  fun startConfirmation(): BrowserConfirmation? =
    when {
      sessions.hasSession(target) -> BrowserConfirmation.Replace
      sessions.ownsAccountData(origin) || viewModel.pairedGateways.value.any { it.stableId == endpoint.stableId } -> BrowserConfirmation.Enroll
      else -> null
    }
  return BrowserSignIn(
    signOutPending = origin in pendingSignOuts && !changing,
    changing = changing,
    error = error,
    start = { startConfirmation()?.let { confirmation = it } ?: launch() },
    startWarning = { startConfirmation()?.warning?.resolveNativeText() },
    launch = ::launch,
    signOutWarning = BrowserConfirmation.SignOut.warning.resolveNativeText(),
    signOut = { signOut() },
    finishSigningOut = { signOut(retry = true) },
  )
}

/** Shows which proxy the browser will sign in to before leaving the app. */
@Composable
internal fun BrowserSignInReview(
  viewModel: MainViewModel,
  endpoint: GatewayEndpoint,
  gatewayName: String,
  onBack: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
  onConnect: (LaunchBrowserSignIn) -> Unit,
) {
  val login = rememberBrowserSignIn(viewModel, endpoint, onConnect)
  ConnectPage(
    title = nativeString("Browser sign-in"),
    onBack = onBack,
    modifier = modifier,
    secondary = { ClawTextButton(text = nativeString("Cancel"), onClick = onBack, modifier = it) },
    primary = {
      if (login?.signOutPending == true) {
        ClawPrimaryButton(text = nativeString("Finish signing out"), onClick = login.finishSigningOut, modifier = it, enabled = enabled)
      } else {
        ClawPrimaryButton(text = nativeString("Open browser"), onClick = { login?.start?.invoke() }, modifier = it, enabled = enabled && login != null && !login.changing)
      }
    },
  ) {
    ConnectLabel(nativeString("Verified origin"))
    ConnectPanel(ImageVector.vectorResource(R.drawable.ic_symbol_lock), gatewayDisplayAddress(endpoint))
    ConnectNote(nativeString("Continue in the browser to sign in to this proxy for \$gatewayName.", gatewayName))
    login?.error?.let { ConnectError(it) }
  }
}
