package ai.openclaw.app

import ai.openclaw.app.ui.chat.CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS
import android.net.Uri
import android.os.Bundle
import android.os.Process
import androidx.core.os.BundleCompat

internal const val WAITING_SHARES_STATE_KEY = "chat-waiting-shares"
internal const val WAITING_SHARES_PROCESS = "process"
private const val WAITING_SHARES = "shares"
private const val SHARE_ID = "id"
private const val SHARE_TEXT = "text"
private const val SHARE_URIS = "uris"
private const val SHARE_MIME_TYPES = "mime-types"
private const val SHARE_KINDS = "kinds"
private const val SHARE_SKIPPED_NAMES = "skipped-names"
private const val SHARE_SKIPPED_REASONS = "skipped-reasons"

/**
 * Saves shares that still wait for their chat. Saved state has to stay small, so a share that would
 * push the snapshot past the composer's draft limit is left out and lasts only as long as the process.
 */
internal fun waitingSharesSnapshot(shares: List<ChatShareDraft>): Bundle {
  var chars = 0
  val saved = ArrayList<Bundle>()
  for (share in shares) {
    val uris = share.attachments.mapTo(ArrayList()) { it.uri.toString() }
    val skippedNames = share.skipped.mapTo(ArrayList()) { it.displayName.orEmpty() }
    val skippedReasons = share.skipped.mapTo(ArrayList()) { it.reason.name }
    val size = (share.text?.length ?: 0) + (uris + skippedNames + skippedReasons).sumOf(String::length)
    if (chars + size > CHAT_COMPOSER_DRAFT_SNAPSHOT_MAX_CHARS) continue
    chars += size
    saved +=
      Bundle().apply {
        putLong(SHARE_ID, share.id)
        putString(SHARE_TEXT, share.text)
        putStringArrayList(SHARE_URIS, uris)
        putStringArrayList(SHARE_MIME_TYPES, share.attachments.mapTo(ArrayList()) { it.mimeType })
        // No kind means the type is still open, and the import has to look at the file again.
        putStringArrayList(SHARE_KINDS, share.attachments.mapTo(ArrayList()) { it.kind?.name.orEmpty() })
        putStringArrayList(SHARE_SKIPPED_NAMES, skippedNames)
        putStringArrayList(SHARE_SKIPPED_REASONS, skippedReasons)
      }
  }
  return Bundle().apply {
    putLong(WAITING_SHARES_PROCESS, Process.getStartElapsedRealtime())
    putParcelableArrayList(WAITING_SHARES, saved)
  }
}

/** The share queue lives as long as the process, so only a later process has to fill it again. */
internal fun Bundle.isFromEarlierProcess(): Boolean = getLong(WAITING_SHARES_PROCESS) != Process.getStartElapsedRealtime()

internal fun waitingSharesFromSnapshot(snapshot: Bundle): List<ChatShareDraft> =
  BundleCompat.getParcelableArrayList(snapshot, WAITING_SHARES, Bundle::class.java).orEmpty().map { share ->
    val mimeTypes = share.getStringArrayList(SHARE_MIME_TYPES).orEmpty()
    val kinds = share.getStringArrayList(SHARE_KINDS).orEmpty()
    ChatShareDraft(
      id = share.getLong(SHARE_ID),
      text = share.getString(SHARE_TEXT),
      attachments =
        share.getStringArrayList(SHARE_URIS).orEmpty().mapIndexed { index, uri ->
          SharedAttachment(
            uri = Uri.parse(uri),
            kind = kinds[index].ifEmpty { null }?.let(SharedAttachmentKind::valueOf),
            mimeType = mimeTypes[index],
          )
        },
      skipped =
        share.getStringArrayList(SHARE_SKIPPED_NAMES).orEmpty().zip(share.getStringArrayList(SHARE_SKIPPED_REASONS).orEmpty()).map { (name, reason) ->
          SkippedAttachment(name.ifEmpty { null }, SkippedAttachmentReason.valueOf(reason))
        },
    )
  }
