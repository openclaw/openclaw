package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayMediaTooLarge
import android.system.ErrnoException
import android.system.OsConstants
import org.junit.Assert.assertEquals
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

    val inboundFile = ChatMessageContent(type = "file", mimeType = "audio/mp4", fileName = "interview.m4a", url = "media://inbound/interview.m4a")
    val justSentFile = ChatMessageContent(type = "file", mimeType = "application/pdf", base64 = "BBBB")

    val descriptors = listOf(video, audio, file, managedImage, inboundImage, inlineImage, inboundFile, justSentFile).map { checkNotNull(it.toAttachmentDescriptor()) }

    assertEquals(ChatExportSource.Artifact("artifact_managed_media_1", GatewayMediaKind.Video), descriptors[0].source)
    assertEquals("clip.mp4", descriptors[0].fileName)
    assertEquals("video/mp4", descriptors[0].mimeType)
    assertEquals(ChatExportSource.Artifact("audio-1", GatewayMediaKind.Audio), descriptors[1].source)
    assertEquals("audio.m4a", descriptors[1].fileName)
    assertEquals(ChatExportSource.Artifact("file-1", GatewayMediaKind.File), descriptors[2].source)
    assertEquals(ChatExportSource.Image("artifact_managed_image_2"), descriptors[3].source)
    assertEquals("Wide crop.png", descriptors[3].fileName)
    assertEquals(ChatExportSource.Image("media://inbound/6c0f7b27-8f3d-4a75-9a62-0f4b6cdd8f10"), descriptors[4].source)
    assertEquals(ChatExportSource.Inline("AAAA"), descriptors[5].source)
    assertEquals("image.jpg", descriptors[5].fileName)
    assertEquals(ChatExportSource.Artifact("media://inbound/interview.m4a", GatewayMediaKind.File), descriptors[6].source)
    assertEquals(ChatExportSource.Inline("BBBB"), descriptors[7].source)
    assertEquals("attachment.pdf", descriptors[7].fileName)
    assertEquals(8, descriptors.map { it.key }.toSet().size)
  }

  @Test
  fun identicalSentFilesStaySeparateUnderTheirOwnNames() {
    val files = listOf("draft.csv", "final.csv", "draft.csv").map { ChatMessageContent(type = "file", mimeType = "text/csv", fileName = it, base64 = "AAAA") }

    assertEquals(listOf("draft.csv", "final.csv"), files.toAttachmentDescriptors().map { it.fileName })
  }

  @Test
  fun differentSentFilesWithTheSameNameAndStringHashStaySeparate() {
    val contents = listOf("aXRlbSxjb3VudAowdmc5bGg0LDQK", "aXRlbSxjb3VudAowdnBsbHFnLDQK")
    assertEquals(contents[0].hashCode(), contents[1].hashCode())
    val files = contents.map { ChatMessageContent(type = "file", mimeType = "text/csv", fileName = "inventory.csv", base64 = it) }

    assertEquals(contents.map(ChatExportSource::Inline), files.toAttachmentDescriptors().map { it.source })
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
  fun fullStorageIsRecognisedThroughWrappedWriteErrors() {
    val enospc = IOException("write failed", ErrnoException("write", OsConstants.ENOSPC))
    val byMessage = IOException("write failed: ENOSPC (No space left on device)")

    assertEquals(ChatAttachmentFailure.NoSpace, chatAttachmentFailure(enospc))
    assertEquals(ChatAttachmentFailure.NoSpace, chatAttachmentFailure(RuntimeException("copy failed", byMessage)))
  }
}
