package ai.openclaw.app.ui

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.util.UUID

/** A file in the app cache that another app may read through the FileProvider. */
internal data class ExportedFile(
  val file: File,
  val mimeType: String,
)

private fun Context.exportedFileUri(file: File): Uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)

/** Writes bytes already in memory to their own cache directory, so a later export never replaces a file another app is reading. */
internal suspend fun Context.stageExport(
  bytes: ByteArray,
  fileName: String,
  mimeType: String,
): ExportedFile =
  withContext(Dispatchers.IO) {
    val directory = File(cacheDir, "chat-files/${UUID.randomUUID()}")
    try {
      check(directory.mkdirs()) { "Could not create the export directory" }
      ExportedFile(File(directory, fileName).apply { writeBytes(bytes) }, mimeType)
    } catch (failure: IOException) {
      directory.deleteRecursively()
      throw failure
    }
  }

/** Opens the system share sheet for one or more cached files. */
internal fun Context.shareExportedFiles(
  files: List<ExportedFile>,
  title: String,
) {
  require(files.isNotEmpty())
  val uris = files.map { exportedFileUri(it.file) }
  val send =
    if (files.size == 1) {
      Intent(Intent.ACTION_SEND).apply {
        type = files.single().mimeType
        putExtra(Intent.EXTRA_STREAM, uris.single())
      }
    } else {
      Intent(Intent.ACTION_SEND_MULTIPLE).apply {
        type = files.map { it.mimeType }.distinct().singleOrNull() ?: "*/*"
        putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
      }
    }
  send.clipData = ClipData.newRawUri(files.first().file.name, uris.first()).also { clip -> uris.drop(1).forEach { clip.addItem(ClipData.Item(it)) } }
  send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
  startChooser(send, title)
}

/** Opens one cached file in the viewer the device picks for its type. */
internal fun Context.viewExportedFile(exported: ExportedFile) = viewUri(exportedFileUri(exported.file), exported.mimeType, exported.file.name)

internal fun Context.viewUri(
  uri: Uri,
  mimeType: String,
  label: String,
) {
  val view =
    Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, mimeType)
      clipData = ClipData.newRawUri(label, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
  startActivity(if (this is Activity) view else view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

private fun Context.startChooser(
  send: Intent,
  title: String,
) {
  val chooser = Intent.createChooser(send, title)
  startActivity(if (this is Activity) chooser else chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}
