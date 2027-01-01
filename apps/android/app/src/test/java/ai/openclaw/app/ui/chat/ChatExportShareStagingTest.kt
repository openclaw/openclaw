package ai.openclaw.app.ui.chat

import ai.openclaw.app.ChatShareDraft
import ai.openclaw.app.ShareLaunchRequest
import ai.openclaw.app.SharedAttachment
import ai.openclaw.app.SharedAttachmentKind
import ai.openclaw.app.parseShareLaunchIntent
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowContentResolver
import java.io.ByteArrayInputStream
import java.io.InputStream

@RunWith(RobolectricTestRunner::class)
class ChatExportShareStagingTest {
  @Test
  fun zippedChatExportStagesAsOneDocumentDraftWithoutSending() =
    runBlocking {
      val archive = ByteArray(1024) { (it % 251).toByte() }
      val uri = registerExport("zip-small", "Chat export with Example Contact.zip", "application/zip", archive.size.toLong(), ByteArrayInputStream(archive))
      val request = parseShareLaunchIntent(zipShare(uri)) { RuntimeEnvironment.getApplication().contentResolver.getType(it) }

      val staged =
        stageChatShareDraft(requireNotNull(request).toDraft()) { attachment ->
          loadSharedAttachment(RuntimeEnvironment.getApplication().contentResolver, attachment)
        }

      assertEquals("Chat export with Example Contact", staged.text)
      val attachment = staged.attachments.single()
      assertEquals("Chat export with Example Contact.zip", attachment.fileName)
      assertEquals("application/zip", attachment.mimeType)
      assertEquals(archive.toList(), Base64.decode(attachment.base64, Base64.NO_WRAP).toList())
      assertEquals(0, staged.failedAttachmentCount)
      assertEquals(0, staged.droppedAttachmentCount)
    }

  @Test
  fun oversizedChatExportIsReportedAsOmittedWithoutReadingItsBody() =
    runBlocking {
      val declared = chatComposerAttachmentDecodedByteLimit("application/zip") + 1
      val body = CountingInputStream(declared)
      val uri = registerExport("zip-large", "Chat export with Example Contact.zip", "application/zip", declared, body)
      val request = parseShareLaunchIntent(zipShare(uri)) { RuntimeEnvironment.getApplication().contentResolver.getType(it) }

      val staged =
        stageChatShareDraft(requireNotNull(request).toDraft()) { attachment ->
          loadSharedAttachment(RuntimeEnvironment.getApplication().contentResolver, attachment)
        }

      assertEquals(emptyList<PendingAttachment>(), staged.attachments)
      assertEquals(1, staged.failedAttachmentCount)
      assertEquals(0L, body.bytesRead)
    }

  @Test
  fun chatExportWhoseProviderTypeChangesAtLoadTimeIsNotStaged() =
    runBlocking {
      val archive = ByteArray(16)
      val uri = registerExport("zip-retyped", "Chat export with Example Contact.zip", "application/octet-stream", archive.size.toLong(), ByteArrayInputStream(archive))
      val shared = SharedAttachment(uri = uri, kind = SharedAttachmentKind.Document, mimeType = "application/zip")

      val staged =
        stageChatShareDraft(
          ChatShareDraft(id = 1, text = null, attachments = listOf(shared), droppedAttachmentCount = 0),
        ) { attachment ->
          loadSharedAttachment(RuntimeEnvironment.getApplication().contentResolver, attachment)
        }

      assertEquals(emptyList<PendingAttachment>(), staged.attachments)
      assertEquals(1, staged.unsupportedAttachmentCount)
    }

  private fun zipShare(uri: Uri): Intent =
    Intent(Intent.ACTION_SEND)
      .setType("application/zip")
      .putExtra(Intent.EXTRA_SUBJECT, "Chat export with Example Contact")
      .putExtra(Intent.EXTRA_STREAM, uri)

  private fun ShareLaunchRequest.toDraft(): ChatShareDraft {
    assertNotNull(attachments.firstOrNull())
    return ChatShareDraft(
      id = 1,
      text = text,
      attachments = attachments,
      droppedAttachmentCount = droppedAttachmentCount,
    )
  }

  private fun registerExport(
    name: String,
    displayName: String,
    mimeType: String,
    size: Long,
    body: InputStream,
  ): Uri {
    val authority = "exports.example.com.$name"
    val uri = Uri.parse("content://$authority/chat/1")
    val provider = ExportProvider(displayName, mimeType, size)
    provider.attachInfo(RuntimeEnvironment.getApplication(), ProviderInfo().apply { this.authority = authority })
    ShadowContentResolver.registerProviderInternal(authority, provider)
    shadowOf(RuntimeEnvironment.getApplication().contentResolver).registerInputStream(uri, body)
    return uri
  }
}

private class CountingInputStream(
  private val size: Long,
) : InputStream() {
  var bytesRead = 0L

  override fun read(): Int {
    if (bytesRead == size) return -1
    bytesRead += 1
    return 0
  }

  override fun read(
    buffer: ByteArray,
    offset: Int,
    length: Int,
  ): Int {
    if (bytesRead == size) return -1
    val count = minOf(length.toLong(), size - bytesRead).toInt()
    bytesRead += count
    return count
  }
}

private class ExportProvider(
  private val displayName: String,
  private val mimeType: String,
  private val size: Long,
) : ContentProvider() {
  override fun onCreate(): Boolean = true

  override fun getType(uri: Uri): String = mimeType

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?,
  ): Cursor {
    val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
    return MatrixCursor(columns).apply {
      addRow(
        columns
          .map<String, Any?> { column ->
            when (column) {
              OpenableColumns.DISPLAY_NAME -> displayName
              OpenableColumns.SIZE -> size
              else -> null
            }
          }.toTypedArray(),
      )
    }
  }

  override fun insert(
    uri: Uri,
    values: ContentValues?,
  ): Uri? = null

  override fun delete(
    uri: Uri,
    selection: String?,
    selectionArgs: Array<out String>?,
  ): Int = 0

  override fun update(
    uri: Uri,
    values: ContentValues?,
    selection: String?,
    selectionArgs: Array<out String>?,
  ): Int = 0
}
