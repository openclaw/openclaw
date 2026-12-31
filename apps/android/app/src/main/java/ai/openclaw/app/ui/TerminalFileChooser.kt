package ai.openclaw.app.ui

import android.content.ActivityNotFoundException
import android.net.Uri
import android.webkit.ValueCallback
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember

/** Hands Android documents to the hosted terminal. The page stays blocked until every request is answered. */
internal class TerminalFileChooser {
  var launch: () -> Unit = {}
  private var pending: ValueCallback<Array<Uri>>? = null

  fun open(callback: ValueCallback<Array<Uri>>) {
    deliver(emptyList())
    pending = callback
    try {
      launch()
    } catch (_: ActivityNotFoundException) {
      deliver(emptyList())
    }
  }

  fun deliver(files: List<Uri>) {
    val callback = pending ?: return
    pending = null
    callback.onReceiveValue(files.takeIf { it.isNotEmpty() }?.toTypedArray())
  }
}

@Composable
internal fun rememberTerminalFileChooser(): TerminalFileChooser {
  val chooser = remember { TerminalFileChooser() }
  val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { chooser.deliver(it) }
  chooser.launch = { picker.launch(arrayOf("*/*")) }
  DisposableEffect(chooser) {
    onDispose { chooser.deliver(emptyList()) }
  }
  return chooser
}
