package ai.openclaw.app.ui.chat

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import java.io.File

/** Stands in for MediaProvider's Downloads collection, which Robolectric does not ship. */
internal class FakeDownloadsProvider(
  private val directory: File,
) : ContentProvider() {
  class Item(
    val id: Long,
    val name: String,
    val mimeType: String?,
    val relativePath: String?,
    var pending: Boolean,
    val file: File,
  )

  val items = linkedMapOf<Long, Item>()
  var rejectInserts = false
  private var nextId = 1L

  fun add(
    name: String,
    bytes: ByteArray = ByteArray(0),
  ): Item =
    Item(nextId++, name, "application/octet-stream", "Download/", false, File(directory, "seed-$nextId").also { it.writeBytes(bytes) })
      .also { items[it.id] = it }

  override fun onCreate(): Boolean = true

  override fun getType(uri: Uri): String? = items[itemId(uri)]?.mimeType

  override fun insert(
    uri: Uri,
    values: ContentValues?,
  ): Uri? {
    if (rejectInserts) return null
    val requested = checkNotNull(values)
    val id = nextId++
    val item =
      Item(
        id = id,
        name = requested.getAsString(MediaStore.MediaColumns.DISPLAY_NAME),
        mimeType = requested.getAsString(MediaStore.MediaColumns.MIME_TYPE),
        relativePath = requested.getAsString(MediaStore.MediaColumns.RELATIVE_PATH)?.let { if (it.endsWith("/")) it else "$it/" },
        pending = requested.getAsInteger(MediaStore.MediaColumns.IS_PENDING) == 1,
        file = File(directory, "item-$id"),
      )
    item.file.writeBytes(ByteArray(0))
    items[id] = item
    return Uri.parse("$uri/$id")
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?,
  ): Cursor {
    val columns = projection ?: arrayOf(MediaStore.MediaColumns.DISPLAY_NAME)
    val matches =
      itemId(uri)?.let { listOfNotNull(items[it]) }
        ?: items.values.filter { !it.pending && it.relativePath == selectionArgs?.firstOrNull() }
    return MatrixCursor(columns).apply {
      matches.forEach { item ->
        addRow(columns.map { if (it == MediaStore.MediaColumns.DISPLAY_NAME) item.name else null })
      }
    }
  }

  override fun update(
    uri: Uri,
    values: ContentValues?,
    selection: String?,
    selectionArgs: Array<out String>?,
  ): Int {
    val item = items[itemId(uri)] ?: return 0
    values?.getAsInteger(MediaStore.MediaColumns.IS_PENDING)?.let { item.pending = it == 1 }
    return 1
  }

  override fun delete(
    uri: Uri,
    selection: String?,
    selectionArgs: Array<out String>?,
  ): Int {
    val item = items.remove(itemId(uri)) ?: return 0
    item.file.delete()
    return 1
  }

  override fun openFile(
    uri: Uri,
    mode: String,
  ): ParcelFileDescriptor {
    val item = checkNotNull(items[itemId(uri)])
    val flags = if (mode.contains('w')) ParcelFileDescriptor.MODE_READ_WRITE or ParcelFileDescriptor.MODE_TRUNCATE else ParcelFileDescriptor.MODE_READ_ONLY
    return ParcelFileDescriptor.open(item.file, flags)
  }
}

private fun itemId(uri: Uri): Long? = uri.lastPathSegment?.toLongOrNull()
