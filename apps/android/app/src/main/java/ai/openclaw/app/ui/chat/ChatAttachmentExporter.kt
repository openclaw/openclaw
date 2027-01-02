package ai.openclaw.app.ui.chat

import ai.openclaw.app.gateway.GatewayMediaDownload
import ai.openclaw.app.gateway.GatewayMediaSink
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

internal typealias ChatAttachmentFetch = suspend (
  descriptor: ChatAttachmentDescriptor,
  openSink: GatewayMediaSink,
  onProgress: (written: Long, total: Long?) -> Unit,
) -> GatewayMediaDownload

/** A fetched attachment in the app cache, safe to hand to another app through the FileProvider. */
internal data class StagedChatAttachment(
  val file: File,
  val mimeType: String,
)

private const val PROGRESS_STEP_BYTES = 128L * 1024L

/**
 * Saves chat attachments to Downloads and stages them for Share and Open. Saves run in [scope] so they
 * survive scrolling and screen changes; [stage] runs in its caller's coroutine because the result is
 * handed to an Activity.
 */
internal class ChatAttachmentExporter(
  private val context: Context,
  private val scope: CoroutineScope,
  private val fetch: ChatAttachmentFetch,
  private val owner: () -> String = { "" },
) {
  private val state = ChatAttachmentTransfers()
  val transfers: StateFlow<Map<String, ChatAttachmentTransfer>> = state.transfers
  private val jobs = ConcurrentHashMap<String, Job>()
  private val staged = ConcurrentHashMap<OwnedKey, StagedChatAttachment>()
  private val resultOwners = ConcurrentHashMap<String, String>()

  /** Names of downloads still being written. Android leaves them out of the list of existing files. */
  private val pendingNames = mutableSetOf<String>()

  /**
   * Attachment references are scoped to a Gateway, session and agent. Cached copies and finished
   * results therefore remember the owner that started their transfer, even if it finishes after the
   * user switched away. Files already handed to other apps are left in place.
   */
  private data class OwnedKey(
    val owner: String,
    val key: String,
  )

  private fun forgetOtherOwners(current: String) {
    staged.keys.removeIf { it.owner != current }
  }

  private fun publish(
    key: String,
    startedBy: String,
    result: () -> Unit,
  ) {
    resultOwners[key] = startedBy
    result()
  }

  /** Finished results belong to the owner that produced them, so another session must not show or open them. */
  fun transferFor(
    all: Map<String, ChatAttachmentTransfer>,
    key: String,
  ): ChatAttachmentTransfer? = all[key]?.takeIf { it is ChatAttachmentTransfer.Active || resultOwners[key] == owner() }

  /** Starts one save per attachment that is not already transferring. */
  fun save(descriptors: List<ChatAttachmentDescriptor>) {
    val startedBy = owner()
    forgetOtherOwners(startedBy)
    descriptors.forEach { descriptor ->
      if (!state.begin(descriptor.key, ChatAttachmentAction.Save)) return@forEach
      // Undispatched so the fetch resolves the chat session that was visible at the tap.
      scope.launch(start = CoroutineStart.UNDISPATCHED) {
        jobs[descriptor.key] = currentCoroutineContext().job
        try {
          val saved = saveToDownloads(descriptor)
          publish(descriptor.key, startedBy) { state.saved(descriptor.key, saved) }
        } catch (cancelled: CancellationException) {
          publish(descriptor.key, startedBy) { state.cancelled(descriptor.key, staged.containsKey(OwnedKey(startedBy, descriptor.key))) }
          throw cancelled
        } catch (failure: Exception) {
          publish(descriptor.key, startedBy) { state.failed(descriptor.key, ChatAttachmentAction.Save, chatAttachmentFailure(failure)) }
        } finally {
          jobs.remove(descriptor.key)
        }
      }
    }
  }

  suspend fun stageAll(
    descriptors: List<ChatAttachmentDescriptor>,
    action: ChatAttachmentAction,
  ): List<StagedChatAttachment> {
    val startedBy = owner()
    val files =
      descriptors.map { descriptor ->
        if (owner() != startedBy) return emptyList()
        stage(descriptor, action, descriptors) ?: return emptyList()
      }
    return if (owner() == startedBy) files else emptyList()
  }

  /** Returns null when another transfer owns the attachment or the fetch failed; [transfers] says why. */
  suspend fun stage(
    descriptor: ChatAttachmentDescriptor,
    action: ChatAttachmentAction,
    batch: List<ChatAttachmentDescriptor> = emptyList(),
  ): StagedChatAttachment? {
    val startedBy = owner()
    forgetOtherOwners(startedBy)
    val stagedKey = OwnedKey(startedBy, descriptor.key)
    staged[stagedKey]?.takeIf { it.file.isFile }?.let { reusable ->
      publish(descriptor.key, startedBy) { state.stagedIfIdle(descriptor.key) }
      return reusable
    }
    staged.remove(stagedKey)
    if (!state.begin(descriptor.key, action)) return null
    jobs[descriptor.key] = currentCoroutineContext().job
    // External URI grants outlive the chat. Unique directories keep a later export from replacing
    // bytes another app is still reading, and the OS reclaims the cache.
    val directory = File(context.cacheDir, "chat-files/${UUID.randomUUID()}")
    try {
      var mimeType = descriptor.mimeType
      var file: File? = null
      fetch(
        descriptor,
        { responseMimeType ->
          val identity = resolveChatAttachmentIdentity(descriptor, responseMimeType)
          mimeType = identity.mimeType
          if (!directory.mkdirs()) throw ChatAttachmentStorageException("Could not create attachment directory")
          File(directory, identity.fileName).also { file = it }.outputStream()
        },
        progressReporter(descriptor.key),
      )
      val ready = StagedChatAttachment(checkNotNull(file), mimeType)
      staged[stagedKey] = ready
      publish(descriptor.key, startedBy) { state.staged(descriptor.key) }
      return ready
    } catch (cancelled: CancellationException) {
      directory.deleteRecursively()
      publish(descriptor.key, startedBy) { state.cancelled(descriptor.key, staged.containsKey(stagedKey)) }
      throw cancelled
    } catch (failure: Exception) {
      directory.deleteRecursively()
      val shareKeys = if (action == ChatAttachmentAction.Share && batch.size > 1) batch.map { it.key } else emptyList()
      publish(descriptor.key, startedBy) { state.failed(descriptor.key, action, chatAttachmentFailure(failure), shareKeys) }
      return null
    } finally {
      jobs.remove(descriptor.key)
    }
  }

  fun cancel(key: String) {
    jobs[key]?.cancel()
  }

  /** Records a failure that happens after the bytes arrived, such as no installed app to open them. */
  fun failed(
    key: String,
    action: ChatAttachmentAction,
    failure: ChatAttachmentFailure,
  ) = publish(key, owner()) { state.failed(key, action, failure) }

  private fun progressReporter(key: String): (Long, Long?) -> Unit {
    var reported = 0L
    return { written, total ->
      if (written - reported >= PROGRESS_STEP_BYTES || written == total) {
        reported = written
        state.progress(key, written, total)
      }
    }
  }

  private suspend fun saveToDownloads(descriptor: ChatAttachmentDescriptor): ChatAttachmentTransfer.Saved {
    val resolver = context.contentResolver
    val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
    var item: Uri? = null
    var identity: ChatAttachmentIdentity? = null
    var reserved: String? = null
    try {
      fetch(
        descriptor,
        { responseMimeType ->
          val resolved = resolveChatAttachmentIdentity(descriptor, responseMimeType)
          val name =
            synchronized(pendingNames) {
              val taken = existingDownloadNames(collection) + pendingNames
              uniqueDownloadName(resolved.fileName) { it in taken }.also(pendingNames::add)
            }
          reserved = name
          val values =
            ContentValues().apply {
              put(MediaStore.MediaColumns.DISPLAY_NAME, name)
              put(MediaStore.MediaColumns.MIME_TYPE, resolved.mimeType)
              put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
              put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
          val created = resolver.insert(collection, values) ?: throw ChatAttachmentStorageException("Could not create the download")
          item = created
          identity = resolved.copy(fileName = name)
          resolver.openOutputStream(created, "w") ?: throw ChatAttachmentStorageException("Could not open the download")
        },
        progressReporter(descriptor.key),
      )
      val published = checkNotNull(item)
      val saved = checkNotNull(identity)
      withContext(Dispatchers.IO) {
        val updated = resolver.update(published, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        if (updated == 0) throw ChatAttachmentStorageException("Could not publish the download")
      }
      return ChatAttachmentTransfer.Saved(published.toString(), displayNameOf(published) ?: saved.fileName, saved.mimeType)
    } catch (failure: Throwable) {
      // An incomplete pending row would otherwise stay in Downloads as a broken file.
      item?.let { pending -> withContext(NonCancellable + Dispatchers.IO) { runCatching { resolver.delete(pending, null, null) } } }
      throw failure
    } finally {
      reserved?.let { name -> synchronized(pendingNames) { pendingNames.remove(name) } }
    }
  }

  private fun existingDownloadNames(collection: Uri): Set<String> =
    runCatching {
      context.contentResolver
        .query(
          collection,
          arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
          "${MediaStore.MediaColumns.RELATIVE_PATH} = ?",
          arrayOf("${Environment.DIRECTORY_DOWNLOADS}/"),
          null,
        )?.use { cursor ->
          buildSet { while (cursor.moveToNext()) cursor.getString(0)?.let(::add) }
        }.orEmpty()
    }.getOrDefault(emptySet())

  private fun displayNameOf(uri: Uri): String? =
    runCatching {
      context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
      }
    }.getOrNull()
}

internal data class ChatAttachmentIdentity(
  val fileName: String,
  val mimeType: String,
)

/** The file name and type to write once the Gateway has answered; a generic declared type yields to the served one. */
internal fun resolveChatAttachmentIdentity(
  descriptor: ChatAttachmentDescriptor,
  servedMimeType: String?,
): ChatAttachmentIdentity {
  val mimeType =
    if (descriptor.mimeType == CHAT_ATTACHMENT_FALLBACK_MIME_TYPE && servedMimeType != null) {
      chatAttachmentMimeType(servedMimeType, descriptor.fileName)
    } else {
      descriptor.mimeType
    }
  return ChatAttachmentIdentity(chatAttachmentFileName(descriptor.fileName, mimeType, "attachment"), mimeType)
}
