package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayMediaHttpFailure
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayMediaTooLarge
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.system.ErrnoException
import android.system.OsConstants
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

@RunWith(RobolectricTestRunner::class)
class ChatAttachmentExportTest {
  @Test
  fun everyFetchableAttachmentKindBecomesADescriptor() {
    val video = ChatMessageContent(type = "video", mimeType = "video/mp4", fileName = "clip.mp4", artifactId = "artifact_managed_media_1")
    val audio = ChatMessageContent(type = "audio", mimeType = "audio/mp4", artifactId = "audio-1")
    val file = ChatMessageContent(type = "file", mimeType = "application/pdf", fileName = "report.pdf", artifactId = "file-1")
    val managedImage = ChatMessageContent(type = "image", mimeType = "image/png", alt = "Wide crop.png", artifactId = "artifact_managed_image_2")
    val inboundImage = ChatMessageContent(type = "image", url = "media://inbound/6c0f7b27-8f3d-4a75-9a62-0f4b6cdd8f10")
    val inlineImage = ChatMessageContent(type = "image", mimeType = "image/jpeg", base64 = "AAAA")

    val descriptors = listOf(video, audio, file, managedImage, inboundImage, inlineImage).map { checkNotNull(it.toAttachmentDescriptor()) }

    assertEquals(ChatAttachmentSource.Artifact("artifact_managed_media_1", GatewayMediaKind.Video), descriptors[0].source)
    assertEquals("clip.mp4", descriptors[0].fileName)
    assertEquals("video/mp4", descriptors[0].mimeType)
    assertEquals(ChatAttachmentSource.Artifact("audio-1", GatewayMediaKind.Audio), descriptors[1].source)
    assertEquals("audio.m4a", descriptors[1].fileName)
    assertEquals(ChatAttachmentSource.Artifact("file-1", GatewayMediaKind.File), descriptors[2].source)
    assertEquals(ChatAttachmentSource.Image("artifact_managed_image_2"), descriptors[3].source)
    assertEquals("Wide crop.png", descriptors[3].fileName)
    assertEquals(ChatAttachmentSource.Image("media://inbound/6c0f7b27-8f3d-4a75-9a62-0f4b6cdd8f10"), descriptors[4].source)
    assertEquals(ChatAttachmentSource.Inline("AAAA"), descriptors[5].source)
    assertEquals("image.jpg", descriptors[5].fileName)
    assertEquals(6, descriptors.map { it.key }.toSet().size)
  }

  @Test
  fun partsWithoutBytesOrAnArtifactOfferNoActions() {
    assertNull(ChatMessageContent(type = "text", text = "hello").toAttachmentDescriptor())
    assertNull(ChatMessageContent(type = "file", fileName = "gone.pdf").toAttachmentDescriptor())
    assertNull(ChatMessageContent(type = "video", artifactId = "  ").toAttachmentDescriptor())
    assertNull(ChatMessageContent(type = "image").toAttachmentDescriptor())
    assertNull(ChatMessageContent(type = "canvas").toAttachmentDescriptor())
  }

  @Test
  fun aRepeatedAttachmentIsOfferedOnce() {
    val file = ChatMessageContent(type = "file", fileName = "report.pdf", artifactId = "file-1")
    val parts = listOf(ChatMessageContent(text = "see"), file, file.copy(fileName = "same.pdf"), ChatMessageContent(type = "audio", artifactId = "a"))

    assertEquals(listOf("artifact:file-1", "artifact:a"), parts.toAttachmentDescriptors().map { it.key })
  }

  @Test
  fun audioAndVideoDetectedByMimeTypeUseTheirMediaKind() {
    val audio = ChatMessageContent(type = "file", mimeType = "audio/mpeg", artifactId = "a", fileName = "song")
    val video = ChatMessageContent(type = "file", mimeType = "video/quicktime", artifactId = "v", fileName = "movie")

    assertEquals(GatewayMediaKind.Audio, (checkNotNull(audio.toAttachmentDescriptor()).source as ChatAttachmentSource.Artifact).kind)
    assertEquals("song.mp3", checkNotNull(audio.toAttachmentDescriptor()).fileName)
    assertEquals(GatewayMediaKind.Video, (checkNotNull(video.toAttachmentDescriptor()).source as ChatAttachmentSource.Artifact).kind)
    assertEquals("movie.mov", checkNotNull(video.toAttachmentDescriptor()).fileName)
  }

  @Test
  fun fileNamesKeepTheOriginalNameAndStaySingleSafeSegments() {
    assertEquals("release-report.pdf", chatAttachmentFileName("release-report.pdf", "application/pdf", "attachment"))
    assertEquals("résumé final.pdf", chatAttachmentFileName("résumé final.pdf", "application/pdf", "attachment"))
    assertEquals("passwd", chatAttachmentFileName("../../etc/passwd", "application/octet-stream", "attachment"))
    assertEquals("secret.txt", chatAttachmentFileName("C:\\Users\\me\\secret.txt", "text/plain", "attachment"))
    assertEquals("a_b_c_d.txt", chatAttachmentFileName("a:b*c?d.txt", "text/plain", "attachment"))
    assertEquals("ab.txt", chatAttachmentFileName("a\u0000b.txt", "text/plain", "attachment"))
    assertEquals("attachment.pdf", chatAttachmentFileName("..", "application/pdf", "attachment"))
    assertEquals("attachment", chatAttachmentFileName("   ", "application/octet-stream", "attachment"))
    assertEquals("attachment", chatAttachmentFileName(null, "application/octet-stream", "attachment"))
    assertEquals("video.mp4", chatAttachmentFileName(null, "video/mp4", "video"))
    assertEquals("notes.txt", chatAttachmentFileName("notes.txt.", "text/plain", "attachment"))
  }

  @Test
  fun aMissingExtensionIsAddedFromTheTypeButANamedOneIsNeverRewritten() {
    assertEquals("clip.mp4", chatAttachmentFileName("clip", "video/mp4", "video"))
    assertEquals("photo.jpeg", chatAttachmentFileName("photo.jpeg", "image/jpeg", "image"))
    assertEquals("data.bin", chatAttachmentFileName("data.bin", "application/pdf", "attachment"))
    assertEquals("archive.tar.gz", chatAttachmentFileName("archive.tar.gz", "application/gzip", "attachment"))
    assertEquals("v1.2 notes.txt", chatAttachmentFileName("v1.2 notes", "text/plain", "attachment"))
    assertEquals(".hidden.txt", chatAttachmentFileName(".hidden", "text/plain", "attachment"))
    assertEquals("mystery", chatAttachmentFileName("mystery", "application/x-unknown", "attachment"))
  }

  @Test
  fun longNamesAreShortenedWithoutLosingTheExtensionOrSplittingCharacters() {
    val long = "é".repeat(200) + ".pdf"

    val name = chatAttachmentFileName(long, "application/pdf", "attachment")

    assertTrue(name.endsWith(".pdf"))
    assertTrue(name.toByteArray().size <= CHAT_ATTACHMENT_FILE_NAME_MAX_BYTES)
    assertTrue(name.removeSuffix(".pdf").all { it == 'é' })
    val noExtension = chatAttachmentFileName("x".repeat(400), "video/mp4", "video")
    assertTrue(noExtension.endsWith(".mp4"))
    assertEquals(CHAT_ATTACHMENT_FILE_NAME_MAX_BYTES, noExtension.toByteArray().size)
  }

  @Test
  fun mimeTypesAreNormalisedAndFallBackToTheFileName() {
    assertEquals("video/mp4", chatAttachmentMimeType("Video/MP4; codecs=avc1", null))
    assertEquals("application/pdf", chatAttachmentMimeType(null, "report.PDF"))
    assertEquals("application/pdf", chatAttachmentMimeType("application/octet-stream", "report.pdf"))
    assertEquals("image/jpeg", chatAttachmentMimeType("", "photo.jpeg"))
    assertEquals("application/octet-stream", chatAttachmentMimeType("not a type", "blob"))
    assertEquals("application/octet-stream", chatAttachmentMimeType(null, null))
    assertEquals("application/vnd.custom+json", chatAttachmentMimeType("application/vnd.custom+json", "x.json"))
  }

  @Test
  fun aServedTypeReplacesOnlyAGenericDeclaredType() {
    val generic = checkNotNull(ChatMessageContent(type = "file", fileName = "export", artifactId = "f").toAttachmentDescriptor())
    val declared = checkNotNull(ChatMessageContent(type = "file", mimeType = "text/csv", fileName = "export", artifactId = "f").toAttachmentDescriptor())

    assertEquals(ChatAttachmentIdentity("export.pdf", "application/pdf"), resolveChatAttachmentIdentity(generic, "application/pdf"))
    assertEquals(ChatAttachmentIdentity("export", CHAT_ATTACHMENT_FALLBACK_MIME_TYPE), resolveChatAttachmentIdentity(generic, null))
    assertEquals(ChatAttachmentIdentity("export.csv", "text/csv"), resolveChatAttachmentIdentity(declared, "application/pdf"))
  }

  @Test
  fun clashingNamesGetACounterBeforeTheExtension() {
    val taken = mutableSetOf("report.pdf", "report (1).pdf", "report (2).pdf", "notes", "notes (1)", "a.tar.gz")

    assertEquals("fresh.pdf", uniqueDownloadName("fresh.pdf", taken::contains))
    assertEquals("report (3).pdf", uniqueDownloadName("report.pdf", taken::contains))
    assertEquals("notes (2)", uniqueDownloadName("notes", taken::contains))
    assertEquals("a.tar (1).gz", uniqueDownloadName("a.tar.gz", taken::contains))
    taken += "report (3).pdf"
    assertEquals("report (4).pdf", uniqueDownloadName("report.pdf", taken::contains))
  }

  @Test
  fun anExhaustedCounterStillNeverReusesAName() {
    val result = uniqueDownloadName("x.txt") { name -> name == "x.txt" || Regex("x \\(\\d{1,3}\\)\\.txt").matches(name) }

    assertTrue(result.startsWith("x (") && result.endsWith(").txt"))
    assertFalse(Regex("x \\(\\d{1,3}\\)\\.txt").matches(result))
  }

  @Test
  fun failuresMapToTheMessageTheUserCanActOn() {
    assertEquals(ChatAttachmentFailure.NotConnected, chatAttachmentFailure(ChatAttachmentUnavailable(connected = false)))
    assertEquals(ChatAttachmentFailure.Unavailable, chatAttachmentFailure(ChatAttachmentUnavailable(connected = true)))
    assertEquals(ChatAttachmentFailure.TooLarge, chatAttachmentFailure(GatewayMediaTooLarge(100)))
    assertEquals(ChatAttachmentFailure.StorageUnavailable, chatAttachmentFailure(ChatAttachmentStorageException("insert refused")))
    assertEquals(ChatAttachmentFailure.Network, chatAttachmentFailure(UnknownHostException("gateway")))
    assertEquals(ChatAttachmentFailure.Network, chatAttachmentFailure(SocketTimeoutException("slow")))
    assertEquals(ChatAttachmentFailure.Network, chatAttachmentFailure(IllegalStateException("unexpected")))
  }

  @Test
  fun httpStatusesDistinguishRevokedMissingAndOversizedFiles() {
    fun status(code: Int) = chatAttachmentFailure(GatewayMediaHttpFailure(code))

    assertEquals(ChatAttachmentFailure.AccessRevoked, status(401))
    assertEquals(ChatAttachmentFailure.AccessRevoked, status(403))
    assertEquals(ChatAttachmentFailure.Unavailable, status(404))
    assertEquals(ChatAttachmentFailure.Unavailable, status(410))
    assertEquals(ChatAttachmentFailure.TooLarge, status(413))
    assertEquals(ChatAttachmentFailure.Network, status(500))
    assertEquals(ChatAttachmentFailure.Network, status(503))
  }

  @Test
  fun gatewayRefusalsMapByCodeAndMessage() {
    fun refused(
      code: String,
      message: String,
    ) = chatAttachmentFailure(GatewayRequestRejected(ErrorShape(code, message)))

    assertEquals(ChatAttachmentFailure.AccessRevoked, refused("FORBIDDEN", "operator cannot read this session"))
    assertEquals(ChatAttachmentFailure.AccessRevoked, refused("INVALID_REQUEST", "missing scope: operator.read"))
    assertEquals(ChatAttachmentFailure.Unavailable, refused("INVALID_REQUEST", "artifact not found"))
    assertEquals(ChatAttachmentFailure.Unavailable, refused("INVALID_REQUEST", "scratch file expired"))
    assertEquals(ChatAttachmentFailure.TooLarge, refused("INVALID_REQUEST", "artifact is too large for inline transfer"))
    assertEquals(ChatAttachmentFailure.Network, refused("UNAVAILABLE", "not connected"))
  }

  @Test
  fun fullStorageIsRecognisedThroughWrappedWriteErrors() {
    val enospc = IOException("write failed", ErrnoException("write", OsConstants.ENOSPC))
    val byMessage = IOException("write failed: ENOSPC (No space left on device)")

    assertEquals(ChatAttachmentFailure.NoSpace, chatAttachmentFailure(enospc))
    assertEquals(ChatAttachmentFailure.NoSpace, chatAttachmentFailure(RuntimeException("copy failed", byMessage)))
  }

  @Test
  fun aSecondTapOnARunningTransferChangesNothing() {
    val transfers = ChatAttachmentTransfers()

    assertTrue(transfers.begin("k", ChatAttachmentAction.Save))
    transfers.progress("k", 10, 100)
    assertFalse(transfers.begin("k", ChatAttachmentAction.Share))

    assertEquals(ChatAttachmentTransfer.Active(ChatAttachmentAction.Save, 10, 100), transfers.transfers.value["k"])
  }

  @Test
  fun progressReportsAFractionOnlyOnceTheLengthIsKnown() {
    assertNull(ChatAttachmentTransfer.Active(ChatAttachmentAction.Save, 500, null).fraction)
    assertNull(ChatAttachmentTransfer.Active(ChatAttachmentAction.Save, 0, 0).fraction)
    assertEquals(0.25f, ChatAttachmentTransfer.Active(ChatAttachmentAction.Save, 25, 100).fraction)
    assertEquals(1f, ChatAttachmentTransfer.Active(ChatAttachmentAction.Save, 150, 100).fraction)
  }

  @Test
  fun transfersMoveFromActiveToSavedOrFailedAndRetryStartsAgain() {
    val transfers = ChatAttachmentTransfers()
    val saved = ChatAttachmentTransfer.Saved("content://media/external/downloads/1", "clip (1).mp4", "video/mp4")

    transfers.begin("k", ChatAttachmentAction.Save)
    transfers.progress("k", 5, null)
    transfers.saved("k", saved)
    assertEquals(saved, transfers.transfers.value["k"])
    transfers.progress("k", 9, 9)
    assertEquals("progress after completion is ignored", saved, transfers.transfers.value["k"])
    transfers.dismiss("k")
    assertNull(transfers.transfers.value["k"])

    assertTrue(transfers.begin("k", ChatAttachmentAction.Save))
    transfers.failed("k", ChatAttachmentAction.Save, ChatAttachmentFailure.Network)
    assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Save, ChatAttachmentFailure.Network), transfers.transfers.value["k"])
    assertTrue("a failed transfer can be retried", transfers.begin("k", ChatAttachmentAction.Save))
    assertEquals(ChatAttachmentTransfer.Active(ChatAttachmentAction.Save), transfers.transfers.value["k"])
  }

  @Test
  fun cancellingLeavesNothingExceptAnEarlierStagedCopy() {
    val transfers = ChatAttachmentTransfers()

    transfers.begin("fresh", ChatAttachmentAction.Share)
    transfers.cancelled("fresh", staged = false)
    assertNull(transfers.transfers.value["fresh"])

    transfers.staged("again")
    transfers.begin("again", ChatAttachmentAction.Save)
    transfers.cancelled("again", staged = true)
    assertEquals(ChatAttachmentTransfer.Staged, transfers.transfers.value["again"])
  }

  @Test
  fun stagingNeverReplacesARunningTransferAndDismissKeepsStagedCopies() {
    val transfers = ChatAttachmentTransfers()
    transfers.begin("k", ChatAttachmentAction.Save)

    transfers.stagedIfIdle("k")
    transfers.dismiss("k")
    assertTrue(transfers.transfers.value["k"] is ChatAttachmentTransfer.Active)

    transfers.cancelled("k", staged = false)
    transfers.staged("k")
    transfers.dismiss("k")
    assertEquals(ChatAttachmentTransfer.Staged, transfers.transfers.value["k"])
  }
}
