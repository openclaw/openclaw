package ai.openclaw.app

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ShareLaunchTest {
  @Test
  fun composesDistinctSubjectAndTextForReview() {
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("text/plain")
          .putExtra(Intent.EXTRA_SUBJECT, "Article title")
          .putExtra(Intent.EXTRA_TEXT, "https://example.com/article"),
      )

    requireNotNull(parsed)
    assertEquals("Article title\n\nhttps://example.com/article", parsed.text)
    assertEquals(emptyList<SharedAttachment>(), parsed.attachments)
  }

  @Test
  fun genericProviderFileNameLookupPropagatesCancellation() {
    val file = Uri.parse("content://share/document")
    val intent = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, file)
    val cancelled = CancellationException("share cancelled")

    val error =
      assertThrows(CancellationException::class.java) {
        parseShareLaunchIntent(intent, { "application/octet-stream" }) { throw cancelled }
      }

    assertSame(cancelled, error)
    val typeError =
      assertThrows(CancellationException::class.java) {
        parseShareLaunchIntent(intent.setType("application/pdf")) { throw cancelled }
      }
    assertSame(cancelled, typeError)
  }

  @Test
  fun keepsCaptionAndProviderBackedImage() {
    val image = Uri.parse("content://photos/shared/1")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("image/png")
          .putExtra(Intent.EXTRA_TEXT, "What is in this image?")
          .putExtra(Intent.EXTRA_STREAM, image),
      )

    requireNotNull(parsed)
    assertEquals("What is in this image?", parsed.text)
    assertEquals(listOf(image), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(listOf(SharedAttachmentKind.Image), parsed.attachments.map(SharedAttachment::kind))
  }

  @Test
  fun preservesIndexedCaptionsAcrossMultipleAttachmentsWithoutRepeatingSubjectOrClipData() {
    val first = Uri.parse("content://photos/shared/first")
    val second = Uri.parse("content://photos/shared/second")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType("image/png")
          .putExtra(Intent.EXTRA_SUBJECT, "  First caption  ")
          .putCharSequenceArrayListExtra(Intent.EXTRA_TEXT, arrayListOf("First caption", "Second caption"))
          .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(first, second))
          .apply {
            clipData =
              ClipData("shared", arrayOf("image/png"), ClipData.Item("First caption", null, first)).apply {
                addItem(ClipData.Item("Second caption", null, second))
              }
          },
      )

    requireNotNull(parsed)
    assertEquals("First caption\n\nSecond caption", parsed.text)
    assertEquals(listOf(first, second), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(0, parsed.droppedAttachmentCount)
  }

  @Test
  fun acceptsTextOnlyMultipleShareArrayAtTheExistingParserBoundary() {
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType("text/plain")
          .putCharSequenceArrayListExtra(Intent.EXTRA_TEXT, arrayListOf("First note", "Second note")),
      )

    requireNotNull(parsed)
    assertEquals("First note\n\nSecond note", parsed.text)
    assertEquals(emptyList<SharedAttachment>(), parsed.attachments)
  }

  @Test
  fun readsProviderBackedImageCaptionDirectlyFromClipData() {
    val image = Uri.parse("content://photos/shared/captioned-clip")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("image/png")
          .apply {
            clipData = ClipData("shared", arrayOf("image/png"), ClipData.Item("Clip caption", null, image))
          },
      )

    requireNotNull(parsed)
    assertEquals("Clip caption", parsed.text)
    assertEquals(listOf(image), parsed.attachments.map(SharedAttachment::uri))
  }

  @Test
  fun preservesLegacyScalarCaptionForMultipleAttachmentSenders() {
    val image = Uri.parse("content://photos/shared/legacy-caption")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType("image/png")
          .putExtra(Intent.EXTRA_TEXT, "Legacy scalar caption")
          .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(image)),
      )

    requireNotNull(parsed)
    assertEquals("Legacy scalar caption", parsed.text)
    assertEquals(listOf(image), parsed.attachments.map(SharedAttachment::uri))
  }

  @Test
  fun readsProviderBackedImageFromClipData() {
    val image = Uri.parse("content://photos/shared/clip")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("IMAGE/PNG")
          .apply {
            clipData = ClipData("shared", arrayOf("image/png"), ClipData.Item(image))
          },
      )

    requireNotNull(parsed)
    assertEquals(listOf(image), parsed.attachments.map(SharedAttachment::uri))
  }

  @Test
  fun deduplicatesAndBoundsMultipleAttachmentsAcrossExtrasAndClipData() {
    val images = (1..10).map { index -> Uri.parse("content://photos/shared/$index") }
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType("image/jpeg")
          .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(images))
          .apply {
            clipData = ClipData("shared", arrayOf("image/jpeg"), ClipData.Item(images.first()))
          },
      )

    requireNotNull(parsed)
    assertEquals(images.take(8), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(2, parsed.droppedAttachmentCount)
    assertEquals(0, parsed.unsupportedAttachmentCount)
  }

  @Test
  fun acceptsSingleAudioShareWhenProviderMimeIsUnknown() {
    val audio = Uri.parse("content://media/shared/song")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("audio/mpeg")
          .putExtra(Intent.EXTRA_STREAM, audio),
      )

    requireNotNull(parsed)
    assertEquals(listOf(audio), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(listOf(SharedAttachmentKind.Audio), parsed.attachments.map(SharedAttachment::kind))
  }

  @Test
  fun onlyImageWildcardIsAdmittedWhenProviderMimeIsUnknown() {
    val file = Uri.parse("content://media/shared/unknown")
    for (type in listOf("image/*", "audio/*", "video/*")) {
      val intent = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, file)
      val parsed = requireNotNull(parseShareLaunchIntent(intent, { null }) { "report.csv" })
      val expected = if (type == "image/*") listOf(SharedAttachment(file, SharedAttachmentKind.Image, type)) else emptyList()
      assertEquals(expected, parsed.attachments)
      assertEquals(if (type == "image/*") 0 else 1, parsed.droppedAttachmentCount)
    }
  }

  @Test
  fun acceptsMultipleAudioShares() {
    val audio = (1..3).map { Uri.parse("content://media/shared/$it") }
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType("audio/ogg")
          .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(audio)),
      )

    requireNotNull(parsed)
    assertEquals(audio, parsed.attachments.map(SharedAttachment::uri))
    assertTrue(parsed.attachments.all { it.kind == SharedAttachmentKind.Audio })
  }

  @Test
  fun acceptsVideoShareFromProviderMimeType() {
    val video = Uri.parse("content://media/shared/video")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND)
            .setType("video/*")
            .putExtra(Intent.EXTRA_STREAM, video),
        mimeTypes = mapOf(video to "video/mp4"),
      )

    requireNotNull(parsed)
    assertEquals(SharedAttachmentKind.Video, parsed.attachments.single().kind)
    assertEquals("video/mp4", parsed.attachments.single().mimeType)
    assertTrue("video/*" in SHARED_ATTACHMENT_MIME_ALLOWLIST)
  }

  @Test
  fun acceptsCuratedDocumentShare() {
    val document = Uri.parse("content://docs/shared/report")
    val intent = Intent(Intent.ACTION_SEND).setType("application/pdf").putExtra(Intent.EXTRA_STREAM, document)
    val resolvers = listOf<(Uri) -> String?>({ null }, { throw SecurityException("MIME lookup unavailable") })
    for (resolveMimeType in resolvers) {
      val parsed =
        requireNotNull(
          parseShareLaunchIntent(intent, resolveMimeType) { throw AssertionError("Concrete PDF should not require a name") },
        )
      assertEquals(listOf(SharedAttachment(document, SharedAttachmentKind.Document, "application/pdf")), parsed.attachments)
      assertEquals(0, parsed.droppedAttachmentCount)
    }
  }

  @Test
  fun classifiesMixedBatchFromProviderMimeTypes() {
    val image = Uri.parse("content://mixed/image")
    val audio = Uri.parse("content://mixed/audio")
    val document = Uri.parse("content://mixed/document")
    val mimeTypes =
      mapOf(
        image to "image/png",
        audio to "audio/mpeg",
        document to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      )
    for (envelope in listOf("*/*", "image/png")) {
      val parsed =
        parseShare(
          intent =
            Intent(Intent.ACTION_SEND_MULTIPLE)
              .setType(envelope)
              .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(image, audio, document)),
          mimeTypes = mimeTypes,
        )

      requireNotNull(parsed)
      assertEquals(
        listOf(SharedAttachmentKind.Image, SharedAttachmentKind.Audio, SharedAttachmentKind.Document),
        parsed.attachments.map(SharedAttachment::kind),
      )
    }
  }

  @Test
  fun acceptsCsvAliasesAndAllowlistedNamesFromGenericProviders() {
    val file = Uri.parse("content://docs/shared/42")
    for (type in listOf("text/comma-separated-values", "text/x-csv", "application/octet-stream", "*/*", null)) {
      val intent = Intent(Intent.ACTION_SEND).setType("*/*").putExtra(Intent.EXTRA_STREAM, file)
      val parsed =
        requireNotNull(
          parseShareLaunchIntent(intent, { type }) {
            if (type == "text/x-csv" || type == "text/comma-separated-values") throw AssertionError("Unexpected display name lookup")
            "Report.CSV"
          },
        )
      assertEquals(listOf(SharedAttachment(file, SharedAttachmentKind.Document, "text/csv")), parsed.attachments)
      assertEquals(0, parsed.droppedAttachmentCount)
      assertEquals(0, parsed.unsupportedAttachmentCount)
    }
  }

  @Test
  fun rejectsJsonWithoutOverridingSpecificMimeTypes() {
    val file = Uri.parse("content://docs/shared/42")
    val files =
      listOf(
        "application/json" to "report.csv",
        "application/octet-stream" to "data.json",
        "application/octet-stream" to "note.txt",
      )
    for ((type, name) in files) {
      val intent = Intent(Intent.ACTION_SEND).setType("application/pdf").putExtra(Intent.EXTRA_STREAM, file)
      val parsed = requireNotNull(parseShareLaunchIntent(intent, { type }) { name })
      assertTrue(parsed.attachments.isEmpty())
      assertEquals(1, parsed.droppedAttachmentCount)
      assertEquals(1, parsed.unsupportedAttachmentCount)
    }
    val explicitType = Intent(Intent.ACTION_SEND).setType("application/json").putExtra(Intent.EXTRA_STREAM, file)
    for (provider in listOf(null, "*/*", "application/octet-stream")) {
      val parsed = requireNotNull(parseShareLaunchIntent(explicitType, { provider }) { throw AssertionError("Unexpected display name lookup") })
      assertTrue(parsed.attachments.isEmpty())
      assertEquals(1, parsed.droppedAttachmentCount)
      assertEquals(1, parsed.unsupportedAttachmentCount)
    }
  }

  @Test
  fun infersOnlyDocumentsMatchingBothWildcardFamilies() {
    val file = Uri.parse("content://docs/shared/42")
    val intent = Intent(Intent.ACTION_SEND).setType("text/*").putExtra(Intent.EXTRA_STREAM, file)
    for ((name, expected) in listOf("report.csv" to "text/csv", "notes.md" to "text/markdown", "report.pdf" to null)) {
      val parsed = requireNotNull(parseShareLaunchIntent(intent, { null }) { name })
      assertEquals(listOfNotNull(expected), parsed.attachments.map(SharedAttachment::mimeType))
      assertEquals(if (expected == null) 1 else 0, parsed.unsupportedAttachmentCount)
    }
    val conflicting = requireNotNull(parseShareLaunchIntent(intent, { "application/*" }) { "report.pdf" })
    assertTrue(conflicting.attachments.isEmpty())
    assertEquals(1, conflicting.unsupportedAttachmentCount)
  }

  @Test
  fun rejectsBlanketApplicationTypeUsingProviderMimeAndReportsDrop() {
    val payload = Uri.parse("content://files/shared/blob")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND)
            .setType("application/pdf")
            .putExtra(Intent.EXTRA_STREAM, payload),
        mimeTypes = mapOf(payload to "application/octet-stream"),
      )

    requireNotNull(parsed)
    assertEquals(emptyList<SharedAttachment>(), parsed.attachments)
    assertEquals(1, parsed.droppedAttachmentCount)
  }

  @Test
  fun unsupportedEntriesDoNotConsumeAttachmentCap() {
    val unsupported = Uri.parse("content://mixed/unsupported")
    val documents = (1..8).map { Uri.parse("content://mixed/document/$it") }
    val mimeTypes =
      buildMap {
        put(unsupported, "application/octet-stream")
        documents.forEach { document -> put(document, "application/pdf") }
      }
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND_MULTIPLE)
            .setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(listOf(unsupported) + documents)),
        mimeTypes = mimeTypes,
      )

    requireNotNull(parsed)
    assertEquals(documents, parsed.attachments.map(SharedAttachment::uri))
    assertEquals(1, parsed.droppedAttachmentCount)
  }

  @Test
  fun stagesZippedChatExportWithItsSubjectAsOneDocument() {
    val archive = Uri.parse("content://exports.example.com/chat/Chat export with Example Contact.zip")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_SUBJECT, "Chat export with Example Contact")
            .putExtra(Intent.EXTRA_STREAM, archive),
        mimeTypes = mapOf(archive to "application/zip"),
      )

    requireNotNull(parsed)
    assertEquals("Chat export with Example Contact", parsed.text)
    assertEquals(listOf(archive), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(listOf(SharedAttachmentKind.Document), parsed.attachments.map(SharedAttachment::kind))
    assertEquals(listOf("application/zip"), parsed.attachments.map(SharedAttachment::mimeType))
    assertEquals(0, parsed.droppedAttachmentCount)
  }

  @Test
  fun stagesZippedChatExportWhenProviderReportsNoType() {
    val archive = Uri.parse("content://exports.example.com/chat/1")
    val parsed =
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("application/zip")
          .putExtra(Intent.EXTRA_STREAM, archive),
      )

    requireNotNull(parsed)
    assertEquals(listOf("application/zip"), parsed.attachments.map(SharedAttachment::mimeType))
  }

  @Test
  fun stagesTranscriptOnlyChatExportAsATextDocument() {
    val transcript = Uri.parse("content://exports.example.com/chat/Chat export with Example Contact.txt")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_SUBJECT, "Chat export with Example Contact")
            .putExtra(Intent.EXTRA_STREAM, transcript),
        mimeTypes = mapOf(transcript to "text/plain"),
      )

    requireNotNull(parsed)
    assertEquals("Chat export with Example Contact", parsed.text)
    assertEquals(listOf(transcript), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(listOf(SharedAttachmentKind.Document), parsed.attachments.map(SharedAttachment::kind))
    assertEquals(listOf("text/plain"), parsed.attachments.map(SharedAttachment::mimeType))
    assertEquals(0, parsed.droppedAttachmentCount)
  }

  @Test
  fun stagesTranscriptWithMediaFromAMultipleShareOfAnyDeclaredType() {
    val transcript = Uri.parse("content://exports.example.com/chat/transcript")
    val photo = Uri.parse("content://exports.example.com/chat/photo")
    val voice = Uri.parse("content://exports.example.com/chat/voice")
    val clip = Uri.parse("content://exports.example.com/chat/clip")
    val mimeTypes =
      mapOf(
        transcript to "text/plain",
        photo to "image/jpeg",
        voice to "audio/ogg",
        clip to "video/mp4",
      )

    for (declaredType in listOf("*/*", "text/plain", "text/*")) {
      val parsed =
        parseShare(
          intent =
            Intent(Intent.ACTION_SEND_MULTIPLE)
              .setType(declaredType)
              .putExtra(Intent.EXTRA_SUBJECT, "Chat export with Example Contact")
              .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(transcript, photo, voice, clip)),
          mimeTypes = mimeTypes,
        )

      requireNotNull(parsed)
      assertEquals(declaredType, listOf(transcript, photo, voice, clip), parsed.attachments.map(SharedAttachment::uri))
      assertEquals(
        declaredType,
        listOf(SharedAttachmentKind.Document, SharedAttachmentKind.Image, SharedAttachmentKind.Audio, SharedAttachmentKind.Video),
        parsed.attachments.map(SharedAttachment::kind),
      )
      assertEquals(declaredType, 0, parsed.droppedAttachmentCount)
    }
  }

  @Test
  fun reportsChatExportMediaBeyondTheAttachmentCapAsDropped() {
    val transcript = Uri.parse("content://exports.example.com/chat/transcript")
    val photos = (1..10).map { Uri.parse("content://exports.example.com/chat/photo/$it") }
    val mimeTypes = photos.associateWith { "image/jpeg" } + (transcript to "text/plain")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND_MULTIPLE)
            .setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(listOf(transcript) + photos)),
        mimeTypes = mimeTypes,
      )

    requireNotNull(parsed)
    assertEquals(listOf(transcript) + photos.take(7), parsed.attachments.map(SharedAttachment::uri))
    assertEquals(3, parsed.droppedAttachmentCount)
  }

  @Test
  fun chatExportTypesStillRequireAProviderBackedContentUri() {
    assertNull(
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("application/zip")
          .putExtra(Intent.EXTRA_STREAM, Uri.parse("file:///data/data/ai.openclaw.app/files/Chat export with Example Contact.zip")),
      ),
    )
    val archive = Uri.parse("content://exports.example.com/chat/archive")
    val parsed =
      parseShare(
        intent =
          Intent(Intent.ACTION_SEND)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_STREAM, archive),
        mimeTypes = mapOf(archive to "application/octet-stream"),
      )

    requireNotNull(parsed)
    assertEquals(emptyList<SharedAttachment>(), parsed.attachments)
    assertEquals(1, parsed.droppedAttachmentCount)
  }

  @Test
  fun rejectsFileUrisAndEmptyOrUnrelatedIntents() {
    assertNull(
      parseShare(
        Intent(Intent.ACTION_SEND)
          .setType("image/jpeg")
          .putExtra(Intent.EXTRA_STREAM, Uri.parse("file:///data/data/ai.openclaw.app/private.jpg")),
      ),
    )
    assertNull(parseShare(Intent(Intent.ACTION_SEND).setType("text/plain")))
    assertNull(parseShare(Intent(Intent.ACTION_VIEW)))
  }

  @Test
  fun rapidSharesKeepStableHeadUntilMatchingAcknowledgement() {
    val queue = ChatShareDraftQueue(capacity = 2)
    val owner = composerOwner("main", "agent:main:device")
    val first = ChatShareDraft(id = 1, text = "first", attachments = emptyList(), droppedAttachmentCount = 0)
    val second = ChatShareDraft(id = 2, text = "second", attachments = emptyList(), droppedAttachmentCount = 0)

    assertTrue(queue.enqueue(first, owner))
    assertTrue(queue.enqueue(second, owner))
    assertEquals(listOf(first, second), queue.queued.value)
    assertFalse(queue.acknowledgeHead(second.id, owner))
    assertEquals(listOf(first, second), queue.queued.value)

    runBlocking { assertTrue(queue.withHeadLease(first.id, owner) {}) }
    assertTrue(queue.acknowledgeHead(first.id, owner))
    assertEquals(listOf(second), queue.queued.value)
    runBlocking { assertTrue(queue.withHeadLease(second.id, owner) {}) }
    assertTrue(queue.acknowledgeHead(second.id, owner))
    assertTrue(queue.queued.value.isEmpty())
  }

  @Test
  fun pendingShareQueueIsBoundedWithoutReplacingItsHead() {
    val queue = ChatShareDraftQueue(capacity = 1)
    val owner = composerOwner("main", "agent:main:device")
    val first = ChatShareDraft(id = 1, text = "first", attachments = emptyList(), droppedAttachmentCount = 0)
    val overflow = ChatShareDraft(id = 2, text = "overflow", attachments = emptyList(), droppedAttachmentCount = 0)

    assertTrue(queue.enqueue(first, owner))
    assertFalse(queue.enqueue(overflow, owner))
    assertEquals(1, queue.size())
    assertEquals(listOf(first), queue.queued.value)
  }

  @Test
  fun anotherOwnersShareCanAdvanceWithoutRetargetingTheGlobalHead() =
    runBlocking {
      val queue = ChatShareDraftQueue(capacity = 2)
      val ownerA = composerOwner("agent-a", "session-a")
      val ownerB = composerOwner("agent-b", "session-b")
      val first = ChatShareDraft(id = 1, text = "first", attachments = emptyList(), droppedAttachmentCount = 0)
      val second = ChatShareDraft(id = 2, text = "second", attachments = emptyList(), droppedAttachmentCount = 0)
      queue.enqueue(first, ownerA)
      queue.enqueue(second, ownerB)

      assertEquals(listOf(first, second), queue.queued.value)
      assertTrue(queue.withHeadLease(second.id, ownerB) {})
      assertTrue(queue.acknowledgeHead(second.id, ownerB))
      assertEquals(listOf(first), queue.queued.value)
      assertTrue(queue.withHeadLease(first.id, ownerA) {})
    }

  @Test
  fun overlappingActivityLoadersCannotCommitTheSameHead() =
    runBlocking {
      val queue = ChatShareDraftQueue(capacity = 2)
      val first = ChatShareDraft(id = 1, text = "first", attachments = emptyList(), droppedAttachmentCount = 0)
      val next = ChatShareDraft(id = 2, text = "second", attachments = emptyList(), droppedAttachmentCount = 0)
      val owner = composerOwner("main", "agent:main:device")
      queue.enqueue(first, owner)
      queue.enqueue(next, owner)
      val entered = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()

      val firstLoader =
        async {
          queue.withHeadLease(first.id, owner) {
            entered.complete(Unit)
            release.await()
            assertTrue(queue.acknowledgeHead(first.id, owner))
          }
        }
      entered.await()
      var staleLoaderRan = false
      val staleLoader =
        async {
          queue.withHeadLease(first.id, owner) {
            staleLoaderRan = true
          }
        }
      release.complete(Unit)

      assertTrue(firstLoader.await())
      assertFalse(staleLoader.await())
      assertFalse(staleLoaderRan)
      assertEquals(listOf(next), queue.queued.value)
    }

  @Test
  fun claimedSharesMigrateTogetherWithoutRetargetingAnotherOwner() =
    runBlocking {
      val queue = ChatShareDraftQueue(capacity = 3)
      val share = ChatShareDraft(id = 1, text = "private", attachments = emptyList(), droppedAttachmentCount = 0)
      val otherShare = ChatShareDraft(id = 2, text = "other", attachments = emptyList(), droppedAttachmentCount = 0)
      val nextShare = ChatShareDraft(id = 3, text = "next", attachments = emptyList(), droppedAttachmentCount = 0)
      val ownerA = composerOwner("agent-a", "session-a")
      val ownerB = composerOwner("agent-b", "session-b")
      val resolvedA = ownerA.copy(sessionKey = "agent:agent-a:device")
      queue.enqueue(share, ownerA)
      queue.enqueue(otherShare, ownerB)
      queue.enqueue(nextShare, ownerA)

      assertTrue(queue.withHeadLease(share.id, ownerA) {})
      assertFalse(queue.withHeadLease(share.id, ownerB) {})
      assertFalse(queue.acknowledgeHead(share.id, ownerB))
      assertFalse(queue.withHeadLease(nextShare.id, ownerA) {})

      queue.migrateOwner(ownerA, resolvedA)
      assertEquals(listOf(share, otherShare, nextShare), queue.queued.value)
      assertEquals(resolvedA, queue.ownerOf(share.id))
      assertEquals(ownerB, queue.ownerOf(otherShare.id))
      assertEquals(resolvedA, queue.ownerOf(nextShare.id))
      assertEquals(1L, queue.ownerRevision.value)
      queue.migrateOwner(ownerA, resolvedA)
      assertEquals(1L, queue.ownerRevision.value)

      assertTrue(queue.withHeadLease(share.id, resolvedA) {})
      assertTrue(queue.acknowledgeHead(share.id, resolvedA))
      assertTrue(queue.withHeadLease(nextShare.id, resolvedA) {})
      assertTrue(queue.acknowledgeHead(nextShare.id, resolvedA))
      assertEquals(listOf(otherShare), queue.queued.value)
    }

  @Test
  fun shareOwnerIsCapturedBeforeAnyLoaderRuns() =
    runBlocking {
      val queue = ChatShareDraftQueue(capacity = 1)
      val share = ChatShareDraft(id = 1, text = "private", attachments = emptyList(), droppedAttachmentCount = 0)
      val ownerA = composerOwner("agent-a", "session-a")
      val ownerB = composerOwner("agent-b", "session-b")

      assertTrue(queue.enqueue(share, ownerA))
      assertEquals(ownerA, queue.ownerOf(share.id))
      assertFalse(queue.withHeadLease(share.id, ownerB) {})
      assertTrue(queue.withHeadLease(share.id, ownerA) {})
    }

  @Test
  fun removingGatewaySharesKeepsOtherGatewayOwners() =
    runBlocking {
      val queue = ChatShareDraftQueue(capacity = 2)
      val ownerA = composerOwner("agent-a", "session-a", gatewayStableId = "gateway-a")
      val ownerB = composerOwner("agent-b", "session-b", gatewayStableId = "gateway-b")
      val first = ChatShareDraft(id = 1, text = "private a", attachments = emptyList(), droppedAttachmentCount = 0)
      val second = ChatShareDraft(id = 2, text = "private b", attachments = emptyList(), droppedAttachmentCount = 0)
      queue.enqueue(first, ownerA)
      queue.enqueue(second, ownerB)

      queue.removeOwners { it.gatewayStableId == "gateway-a" }

      assertEquals(listOf(second), queue.queued.value)
      assertNull(queue.ownerOf(first.id))
      assertEquals(ownerB, queue.ownerOf(second.id))
    }

  private fun composerOwner(
    agentId: String,
    sessionKey: String,
    gatewayStableId: String = "gateway",
  ): ai.openclaw.app.chat.ChatComposerOwner =
    ai.openclaw.app.chat.ChatComposerOwner(
      gatewayStableId = gatewayStableId,
      agentId = agentId,
      sessionKey = sessionKey,
    )

  private fun parseShare(
    intent: Intent,
    mimeTypes: Map<Uri, String> = emptyMap(),
  ): ShareLaunchRequest? = parseShareLaunchIntent(intent) { uri -> mimeTypes[uri] }
}
