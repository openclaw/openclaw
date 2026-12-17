package ai.openclaw.app.ui

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.idv2.V2CapabilityUnavailable
import ai.openclaw.app.idv2.V2RemoteClient
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.SecureFlagPolicy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal object V2RemotePicker : ActivityResultContracts.GetContent() {
  override fun createIntent(
    context: Context,
    input: String,
  ): Intent = super.createIntent(context, input).putExtra(Intent.EXTRA_LOCAL_ONLY, true)
}

@Composable
internal fun V2RemoteDialog(onClose: () -> Unit) {
  val context = LocalContext.current.applicationContext
  val scope = rememberCoroutineScope()
  val files = remember { mutableStateMapOf<V2RemoteFile, Uri>() }
  var client by remember { mutableStateOf<V2RemoteClient?>(null) }
  var peer by remember { mutableStateOf<String?>(null) }
  var page by remember { mutableStateOf<V2RemotePage?>(null) }
  var error by remember { mutableStateOf<String?>(null) }
  DisposableEffect(Unit) { onDispose { client?.close() } }

  fun connect(enroll: Boolean) {
    scope.launch {
      if (client != null) return@launch
      val selected = files.toMap()
      files.clear()
      error = null
      var enrolling = enroll
      try {
        val connection = V2RemoteClient(context)
        client = connection
        if (enroll) {
          check(BuildConfig.DEBUG && BuildConfig.OPENCLAW_ID_V2)
          withContext(Dispatchers.IO) {
            fun read(file: V2RemoteFile): String {
              val uri = selected.getValue(file)
              require(uri.scheme == ContentResolver.SCHEME_CONTENT)
              return requireNotNull(context.contentResolver.openInputStream(uri)).use(file::read)
            }
            connection.enroll(read(V2RemoteFile.Approval), read(V2RemoteFile.Kit), read(V2RemoteFile.SignIn))
          }
          enrolling = false
        }
        page = V2RemotePage(connection.open())
      } catch (failure: Exception) {
        ensureActive()
        client?.close()
        client = null
        error =
          if (failure is V2CapabilityUnavailable) {
            nativeString("This build needs native iroh transport and Android Keystore Ed25519 support. No fallback is available.")
          } else if (enrolling) {
            nativeString("Could not enroll. Check the approval and kit, then choose a fresh synthetic ID token.")
          } else {
            nativeString("Could not open remote access. Check this device’s enrollment and connection.")
          }
      }
    }
  }

  val title = nativeString("OpenClaw ID v2 remote access")
  FoldAwareDialog(onDismissRequest = onClose, title = title, securePolicy = SecureFlagPolicy.SecureOn) {
    Surface(
      modifier = Modifier.fillMaxWidth(),
      shape = RoundedCornerShape(ClawTheme.radii.sheet),
      color = ClawTheme.colors.surface,
      contentColor = ClawTheme.colors.text,
    ) {
      val current = page
      val busy = client != null
      Column(modifier = Modifier.heightIn(max = 680.dp).padding(16.dp)) {
        if (current != null) {
          V2RemoteWebView(current, Modifier.fillMaxWidth().weight(1f), onClose)
        } else {
          Column(
            modifier = Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
          ) {
            Text(title, style = ClawTheme.type.title)
            ClawSecondaryButton(nativeString("Open enrolled device"), onClick = { connect(false) }, enabled = !busy, modifier = Modifier.fillMaxWidth())
            if (BuildConfig.DEBUG && BuildConfig.OPENCLAW_ID_V2) {
              Text(nativeString("Isolated test setup"), style = ClawTheme.type.section)
              Text(nativeString("Use only local test files and a synthetic ID token issued in the last five minutes. Never use a real account."), style = ClawTheme.type.body)
              if (peer == null) {
                TextButton(onClick = {
                  scope.launch {
                    try {
                      peer = V2RemoteClient(context).use { it.peerKey() }
                    } catch (_: Exception) {
                      ensureActive()
                      error = nativeString("Could not load the public transport key.")
                    }
                  }
                }, enabled = !busy) { Text(nativeString("Show public transport key")) }
              } else {
                Text(peer.orEmpty(), style = ClawTheme.type.body)
              }
              for (file in V2RemoteFile.entries) {
                val picker =
                  rememberLauncherForActivityResult(V2RemotePicker) { uri ->
                    if (uri != null && client == null) files[file] = uri
                  }
                ClawSecondaryButton(
                  text = file.label(files.containsKey(file)),
                  onClick = { picker.launch("*/*") },
                  enabled = !busy,
                  modifier = Modifier.fillMaxWidth(),
                )
              }
              ClawPrimaryButton(
                text = nativeString("Enroll and open"),
                onClick = { connect(true) },
                enabled = !busy && files.size == V2RemoteFile.entries.size,
                modifier = Modifier.fillMaxWidth(),
              )
            }
            if (busy) Text(nativeString("Connecting…"), style = ClawTheme.type.body)
            error?.let { Text(it, color = ClawTheme.colors.warning) }
          }
        }
        TextButton(onClick = onClose, modifier = Modifier.fillMaxWidth()) {
          Text(if (current == null) nativeString("Close") else nativeString("Disconnect"))
        }
      }
    }
  }
}

private fun V2RemoteFile.label(selected: Boolean): String =
  when (this) {
    V2RemoteFile.Approval -> if (selected) nativeString("Replace trusted approval") else nativeString("Choose trusted approval")
    V2RemoteFile.Kit -> if (selected) nativeString("Replace v2 recovery kit") else nativeString("Choose v2 recovery kit")
    V2RemoteFile.SignIn -> if (selected) nativeString("Replace synthetic ID token") else nativeString("Choose synthetic ID token")
  }
