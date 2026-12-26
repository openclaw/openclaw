package ai.openclaw.app.ui.chat

import ai.openclaw.app.ChatShareDraft
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.SharedAttachment
import ai.openclaw.app.SharedAttachmentKind
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.i18n.resolveNativeText
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowContentResolver
import java.io.InputStream
import java.security.MessageDigest

@RunWith(RobolectricTestRunner::class)
class ChatAttachmentImportTest {
  @Test
  fun documentReadsAtAdmissionBoundaries() {
    val limit = chatComposerAttachmentDecodedByteLimit("application/pdf")
    val cases =
      listOf(
        ReadCase("known-under", limit - 1, limit - 1),
        ReadCase("known-equal", limit, limit),
        ReadCase("known-over", limit + 1, limit + 1),
        ReadCase("known-144mib", 144L * 1024 * 1024, 144L * 1024 * 1024),
        ReadCase("unknown-equal", limit, null),
        ReadCase("unknown-over", limit + 1, null),
        ReadCase("stale-underreported", limit + 1, 1),
        ReadCase("unavailable-size", 32, 32, IllegalStateException("metadata unavailable")),
      )
    for (fixture in cases) {
      val document = registerDocument(fixture)
      val stream = document.stream
      val result =
        runCatching {
          loadPickedMediaOrDocumentAttachment(RuntimeEnvironment.getApplication().contentResolver, document.uri)
        }
      if (fixture.actualSize <= limit) {
        val attachment = result.getOrThrow()
        val bytes = Base64.decode(attachment.base64, Base64.NO_WRAP)
        assertEquals(fixture.actualSize, bytes.size.toLong())
        val expected = MessageDigest.getInstance("SHA-256")
        val block = ByteArray(8192)
        var offset = 0L
        while (offset < fixture.actualSize) {
          val count = minOf(block.size.toLong(), fixture.actualSize - offset).toInt()
          repeat(count) { block[it] = ((offset + it) % 251).toByte() }
          expected.update(block, 0, count)
          offset += count
        }
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        assertTrue(expected.digest().contentEquals(digest))
        println("attachment-import " + fixture.name + " accepted bytes=" + bytes.size + " sha256=" + digest.joinToString("") { "%02x".format(it) })
      } else {
        val rejection = result.exceptionOrNull() as ChatAttachmentTooLargeException
        assertEquals(8L * 1024 * 1024, rejection.notice.limitBytes)
      }
      val rejectedFromMetadata = fixture.queryFailure == null && fixture.declaredSize != null && fixture.declaredSize > limit
      assertEquals(if (rejectedFromMetadata) 0L else minOf(fixture.actualSize, limit + 8192), stream.bytesRead)
      assertEquals(!rejectedFromMetadata, stream.closed)
      println("attachment-import " + fixture.name + " declared=" + fixture.declaredSize + " actual=" + fixture.actualSize + " read=" + stream.bytesRead + " calls=" + stream.readCalls + " closed=" + stream.closed + " error=" + result.exceptionOrNull()?.message)
    }
  }

  @Test
  fun metadataCancellationDoesNotFallThroughToBodyRead() {
    val cancellation = CancellationException("picker import cancelled")
    val document = registerDocument(ReadCase("cancelled", 32, 32, cancellation))

    val error =
      assertThrows(CancellationException::class.java) {
        loadPickedMediaOrDocumentAttachment(RuntimeEnvironment.getApplication().contentResolver, document.uri)
      }

    assertSame(cancellation, error)
    assertEquals(0L, document.stream.bytesRead)
  }

  @Test
  fun oversizedPickerDocumentKeepsDraftAndReportsSizeLimit() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication() as NodeApp
      val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("attachment-import-test", Context.MODE_PRIVATE))
      val model = MainViewModel(app, prefs, SavedStateHandle())
      val models = ViewModelStore().apply { put("attachment-import", model) }
      val owner = ChatComposerOwner("gateway-a", "main", "main")
      val document = registerDocument(ReadCase("omitted", 144L * 1024 * 1024, 144L * 1024 * 1024))
      val valid = registerDocument(ReadCase("valid", 1, 1))
      val picked = listOf(document, valid)
      try {
        model.chatComposerState.textDrafts[owner] = "Keep this draft"
        val existing = PendingAttachment(id = "kept", fileName = "kept.pdf", mimeType = "application/pdf", base64 = "AQ==")
        model.chatComposerState.addAttachments(owner, listOf(existing))
        val authorization = requireNotNull(model.chatComposerState.beginMediaAcquisition(owner))
        requireNotNull(
          model.importChatComposerAttachments(owner, authorization, "main", picked.size) { index ->
            loadPickedMediaOrDocumentAttachment(app.contentResolver, picked[index].uri)
          },
        ).join()

        assertEquals(0L, document.stream.bytesRead)
        assertFalse(model.chatComposerState.hasPendingImport(owner))
        val attached = requireNotNull(model.chatComposerState.attachments.value[owner])
        assertEquals(2, attached.size)
        assertEquals(existing, attached.first())
        assertEquals("AA==", attached.last().base64)
        assertEquals("Keep this draft", model.chatComposerState.textDrafts[owner])
        val notice = requireNotNull(model.chatComposerState.attachmentNotices.value[owner])
        assertEquals(
          "“document.pdf” exceeds the 8 MiB limit. Choose a smaller file.",
          (notice as ChatComposerAttachmentNotice.TooLarge).text().resolveNativeText(),
        )
      } finally {
        models.clear()
      }
    }

  @Test
  fun oversizedSharedDocumentDoesNotDropValidFilesOnEitherSide() =
    runBlocking {
      val first = registerDocument(ReadCase("first", 1, 1))
      val large = registerDocument(ReadCase("large", 144L * 1024 * 1024, null))
      val last = registerDocument(ReadCase("last", 2, 2))
      val staged = stageShare(listOf(first, large, last).map { SharedAttachment(it.uri, SharedAttachmentKind.Document, "application/pdf") })

      assertEquals("caption", staged.text)
      assertEquals(listOf("AA==", "AAE="), staged.attachments.map { it.base64 })
      assertEquals(1, staged.failedAttachmentCount)
      assertEquals(0, staged.droppedAttachmentCount)
      assertEquals(ChatComposerAttachmentNotice.TooLarge("document.pdf", 8L * 1024 * 1024), staged.tooLarge)
      assertTrue(large.stream.bytesRead <= 8L * 1024 * 1024 + DEFAULT_BUFFER_SIZE)
      assertTrue(large.stream.closed)
    }

  @Test
  fun mixedShareReportsOversizedFileAndCombinedBudgetOmission() =
    runBlocking {
      val mib = 1024L * 1024
      val oversized = registerDocument(ReadCase("oversized", 19 * mib / 2, 19 * mib / 2), "large.pdf")
      val kept = registerDocument(ReadCase("kept", 6 * mib, 6 * mib), "kept.pdf")
      val dropped = registerDocument(ReadCase("dropped", 3 * mib, 3 * mib), "dropped.pdf")
      val owner = ChatComposerOwner("gateway", "main", "main")
      val state = ChatComposerStateStore()

      val staged = stageShare(listOf(oversized, kept, dropped).map { SharedAttachment(it.uri, SharedAttachmentKind.Document, "application/pdf") })
      state.addSharedAttachments(owner, staged)

      assertEquals(1, staged.failedAttachmentCount)
      assertEquals(1, staged.droppedAttachmentCount)
      assertEquals(listOf("kept.pdf"), state.attachments.value[owner]?.map { it.fileName })
      val notice = state.attachmentNotices.value[owner] as ChatComposerAttachmentNotice.TooLarge
      assertEquals(
        "“large.pdf” exceeds the 8 MiB limit. Choose a smaller file. At least one other attachment was omitted.",
        notice.text().resolveNativeText(),
      )
    }

  @Test
  fun oversizedSharedVideoReportsVideoLimit() =
    runBlocking {
      val video = registerDocument(ReadCase("video", 12_386_305, 12_386_305), "clip.mp4", "video/mp4")
      val staged = stageShare(listOf(SharedAttachment(video.uri, SharedAttachmentKind.Video, "video/mp4")))

      assertEquals(0L, video.stream.bytesRead)
      assertTrue(staged.attachments.isEmpty())
      assertEquals(1, staged.failedAttachmentCount)
      val owner = ChatComposerOwner("gateway", "main", "main")
      val state = ChatComposerStateStore()
      state.addSharedAttachments(owner, staged)
      val notice = state.attachmentNotices.value[owner] as ChatComposerAttachmentNotice.TooLarge
      assertEquals(12_386_304L, notice.limitBytes)
      assertEquals("“clip.mp4” exceeds the 11.8 MiB limit. Choose a smaller file.", notice.text().resolveNativeText())
    }

  @Test
  fun changedProviderTypesReportAttachmentFailuresNotImageOrSizeFailures() =
    runBlocking {
      val owner = ChatComposerOwner("gateway", "main", "main")
      val input = registerDocument(ReadCase("changed", 1, 1), "changed.txt", "text/plain")
      val originalTypes =
        listOf(
          SharedAttachmentKind.Document to "application/pdf",
          SharedAttachmentKind.Video to "video/mp4",
          SharedAttachmentKind.Audio to "audio/mpeg",
          SharedAttachmentKind.Image to "image/jpeg",
        )
      for ((kind, mimeType) in originalTypes) {
        val state = ChatComposerStateStore()
        val staged = stageShare(listOf(SharedAttachment(input.uri, kind, mimeType)))
        state.addSharedAttachments(owner, staged)

        assertEquals(mimeType, 1, staged.failedAttachmentCount)
        assertEquals(mimeType, ChatComposerAttachmentNotice.Attachment, state.attachmentNotices.value[owner])
      }
    }

  private suspend fun stageShare(attachments: List<SharedAttachment>): StagedChatShare {
    val resolver = RuntimeEnvironment.getApplication().contentResolver
    val draft = ChatShareDraft(id = 1, text = "caption", attachments = attachments, droppedAttachmentCount = 0)
    return stageChatShareDraft(draft) { loadSharedAttachment(resolver, it) }
  }

  private fun registerDocument(
    fixture: ReadCase,
    fileName: String = "document.pdf",
    mimeType: String = "application/pdf",
  ): DocumentInput {
    val authority = "ai.openclaw.app.document-import-" + fixture.name
    val uri = Uri.parse("content://$authority/$fileName")
    val provider = SizedDocumentProvider(fixture.declaredSize, fixture.queryFailure, mimeType)
    provider.attachInfo(RuntimeEnvironment.getApplication(), ProviderInfo().apply { this.authority = authority })
    ShadowContentResolver.registerProviderInternal(authority, provider)
    val stream = PatternInputStream(fixture.actualSize)
    shadowOf(RuntimeEnvironment.getApplication().contentResolver).registerInputStream(uri, stream)
    return DocumentInput(uri, stream)
  }
}

private data class ReadCase(
  val name: String,
  val actualSize: Long,
  val declaredSize: Long?,
  val queryFailure: RuntimeException? = null,
)

private data class DocumentInput(
  val uri: Uri,
  val stream: PatternInputStream,
)

private class PatternInputStream(
  private val size: Long,
) : InputStream() {
  var bytesRead = 0L
  var readCalls = 0
  var closed = false

  override fun read(): Int {
    readCalls += 1
    if (bytesRead == size) return -1
    return (bytesRead++ % 251).toInt()
  }

  override fun read(
    buffer: ByteArray,
    offset: Int,
    length: Int,
  ): Int {
    readCalls += 1
    if (bytesRead == size) return -1
    val count = minOf(length.toLong(), size - bytesRead).toInt()
    repeat(count) { buffer[offset + it] = ((bytesRead + it) % 251).toByte() }
    bytesRead += count
    return count
  }

  override fun close() {
    closed = true
  }
}

private class SizedDocumentProvider(
  private val size: Long?,
  private val queryFailure: RuntimeException?,
  private val mimeType: String,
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
    queryFailure?.let { throw it }
    val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
    return MatrixCursor(columns).apply {
      addRow(
        columns.map { column ->
          when (column) {
            OpenableColumns.DISPLAY_NAME -> uri.lastPathSegment
            OpenableColumns.SIZE -> size
            else -> null
          }
        },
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
