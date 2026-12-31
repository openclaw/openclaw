package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayMediaDownload
import ai.openclaw.app.gateway.GatewayMediaTooLarge
import android.content.pm.ProviderInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
class ChatAttachmentExporterTest {
  private val app = RuntimeEnvironment.getApplication()
  private lateinit var provider: FakeDownloadsProvider
  private lateinit var scope: CoroutineScope
  private val bytes = ByteArray(300_000) { (it % 253).toByte() }
  private val video = checkNotNull(ChatMessageContent(type = "video", mimeType = "video/mp4", fileName = "clip.mp4", artifactId = "artifact-1").toAttachmentDescriptor())

  @Before
  fun setUp() {
    provider = FakeDownloadsProvider(File(app.cacheDir, "fake-downloads").also { it.mkdirs() })
    provider.attachInfo(app, ProviderInfo().apply { authority = "media" })
    ShadowContentResolver.registerProviderInternal("media", provider)
    scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  }

  @After
  fun tearDown() {
    scope.cancel()
    File(app.cacheDir, "fake-downloads").deleteRecursively()
    File(app.cacheDir, "chat-files").deleteRecursively()
  }

  private fun exporter(fetch: ChatAttachmentFetch) = ChatAttachmentExporter(app, scope, fetch)

  private fun serving(
    body: ByteArray = bytes,
    mimeType: String? = "video/mp4",
    midway: CompletableDeferred<Unit>? = null,
    release: CompletableDeferred<Unit>? = null,
    calls: AtomicInteger = AtomicInteger(),
  ): ChatAttachmentFetch =
    { _, openSink, onProgress ->
      calls.incrementAndGet()
      val half = body.size / 2
      openSink(mimeType).use { out ->
        out.write(body, 0, half)
        onProgress(half.toLong(), body.size.toLong())
        midway?.complete(Unit)
        release?.await()
        out.write(body, half, body.size - half)
        onProgress(body.size.toLong(), body.size.toLong())
      }
      GatewayMediaDownload(mimeType, body.size.toLong())
    }

  private suspend fun ChatAttachmentExporter.awaitTransfer(
    key: String,
    predicate: (ChatAttachmentTransfer?) -> Boolean,
  ): ChatAttachmentTransfer? = withTimeout(10_000) { transfers.first { predicate(it[key]) }[key] }

  @Test
  fun saveWritesTheOriginalBytesNameAndTypeToDownloadsAndPublishesIt() =
    runBlocking<Unit> {
      val exporter = exporter(serving())

      exporter.save(listOf(video))
      val saved = exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved } as ChatAttachmentTransfer.Saved

      val item = provider.items.values.single()
      assertArrayEquals(bytes, item.file.readBytes())
      assertEquals("clip.mp4", item.name)
      assertEquals("video/mp4", item.mimeType)
      assertEquals("Download/", item.relativePath)
      assertFalse("The file is published, not left pending", item.pending)
      assertEquals("clip.mp4", saved.displayName)
      assertEquals("video/mp4", saved.mimeType)
      assertTrue(saved.uri.endsWith("/${item.id}"))
    }

  @Test
  fun aNameAlreadyInDownloadsIsNeverOverwritten() =
    runBlocking<Unit> {
      val existing = provider.add("clip.mp4", byteArrayOf(1, 2, 3))
      provider.add("clip (1).mp4", byteArrayOf(4))
      val exporter = exporter(serving())
      val sameName = video.copy(key = "artifact:artifact-2")

      exporter.save(listOf(video, sameName))
      val saved = listOf(video, sameName).map { (exporter.awaitTransfer(it.key) { state -> state is ChatAttachmentTransfer.Saved } as ChatAttachmentTransfer.Saved).displayName }

      assertEquals(setOf("clip (2).mp4", "clip (3).mp4"), saved.toSet())
      assertArrayEquals(byteArrayOf(1, 2, 3), existing.file.readBytes())
      assertEquals(4, provider.items.size)
      assertArrayEquals(
        bytes,
        provider.items.values
          .last()
          .file
          .readBytes(),
      )
    }

  @Test
  fun savingTheSameAttachmentAgainKeepsBothCopies() =
    runBlocking<Unit> {
      val exporter = exporter(serving())

      exporter.save(listOf(video))
      exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved }
      exporter.dismiss(video.key)
      exporter.save(listOf(video))
      val second = exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved } as ChatAttachmentTransfer.Saved

      assertEquals(listOf("clip.mp4", "clip (1).mp4"), provider.items.values.map { it.name })
      assertEquals("clip (1).mp4", second.displayName)
    }

  @Test
  fun aServedTypeNamesAnExtensionlessFileWhenNothingElseDoes() =
    runBlocking<Unit> {
      val generic = checkNotNull(ChatMessageContent(type = "file", fileName = "export", artifactId = "f").toAttachmentDescriptor())
      val exporter = exporter(serving(mimeType = "application/pdf"))

      exporter.save(listOf(generic))
      val saved = exporter.awaitTransfer(generic.key) { it is ChatAttachmentTransfer.Saved } as ChatAttachmentTransfer.Saved

      assertEquals("export.pdf", saved.displayName)
      assertEquals(
        "application/pdf",
        provider.items.values
          .single()
          .mimeType,
      )
    }

  @Test
  fun aFailedRequestCreatesNoFileAndReportsWhy() =
    runBlocking<Unit> {
      val exporter = exporter { _, _, _ -> throw GatewayMediaTooLarge(100) }

      exporter.save(listOf(video))
      val failed = exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Failed }

      assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Save, ChatAttachmentFailure.TooLarge), failed)
      assertTrue(provider.items.isEmpty())
    }

  @Test
  fun aFailureHalfwayRemovesTheIncompleteFile() =
    runBlocking<Unit> {
      val exporter =
        exporter { _, openSink, _ ->
          openSink("video/mp4").use { it.write(bytes, 0, 1000) }
          throw IOException("write failed: ENOSPC (No space left on device)")
        }

      exporter.save(listOf(video))
      val failed = exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Failed }

      assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Save, ChatAttachmentFailure.NoSpace), failed)
      assertTrue("No pending or truncated row may remain", provider.items.isEmpty())
    }

  @Test
  fun aRefusedInsertIsAStorageFailure() =
    runBlocking<Unit> {
      provider.rejectInserts = true
      val exporter = exporter(serving())

      exporter.save(listOf(video))
      val failed = exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Failed }

      assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Save, ChatAttachmentFailure.StorageUnavailable), failed)
    }

  @Test
  fun cancellingMidwayRemovesTheIncompleteFileAndLeavesTheAttachmentIdle() =
    runBlocking<Unit> {
      val midway = CompletableDeferred<Unit>()
      val exporter = exporter(serving(midway = midway, release = CompletableDeferred()))

      exporter.save(listOf(video))
      withTimeout(10_000) { midway.await() }
      val active = exporter.awaitTransfer(video.key) { (it as? ChatAttachmentTransfer.Active)?.writtenBytes?.let { written -> written > 0 } == true } as ChatAttachmentTransfer.Active
      assertEquals(ChatAttachmentAction.Save, active.action)
      assertEquals(bytes.size.toLong(), active.totalBytes)
      exporter.cancel(video.key)
      exporter.awaitTransfer(video.key) { it == null }

      assertTrue(provider.items.isEmpty())
      assertNull(exporter.transfers.value[video.key])
    }

  @Test
  fun aSecondTapWhileSavingDoesNotStartASecondDownload() =
    runBlocking<Unit> {
      val calls = AtomicInteger()
      val midway = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val exporter = exporter(serving(midway = midway, release = release, calls = calls))

      exporter.save(listOf(video))
      withTimeout(10_000) { midway.await() }
      exporter.save(listOf(video))
      release.complete(Unit)
      exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved }

      assertEquals(1, calls.get())
      assertEquals(1, provider.items.size)
    }

  @Test
  fun everyAttachmentOfAMessageIsSavedUnderItsOwnName() =
    runBlocking<Unit> {
      val audio = checkNotNull(ChatMessageContent(type = "audio", mimeType = "audio/mp4", artifactId = "artifact-2").toAttachmentDescriptor())
      val exporter = exporter(serving())

      exporter.save(listOf(video, audio))
      exporter.awaitTransfer(audio.key) { it is ChatAttachmentTransfer.Saved }
      exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved }

      assertEquals(
        setOf("clip.mp4", "audio.m4a"),
        provider.items.values
          .map { it.name }
          .toSet(),
      )
    }

  @Test
  fun stagingWritesAnUniqueCacheFileAndReusesItForTheNextShare() =
    runBlocking<Unit> {
      val calls = AtomicInteger()
      val exporter = exporter(serving(calls = calls))

      val first = checkNotNull(exporter.stage(video, ChatAttachmentAction.Share))
      val second = checkNotNull(exporter.stage(video, ChatAttachmentAction.Open))

      assertSame(first, second)
      assertEquals(1, calls.get())
      assertArrayEquals(bytes, first.file.readBytes())
      assertEquals("clip.mp4", first.file.name)
      assertEquals("video/mp4", first.mimeType)
      assertEquals(File(app.cacheDir, "chat-files"), first.file.parentFile?.parentFile)
      assertEquals(ChatAttachmentTransfer.Staged, exporter.transfers.value[video.key])
      assertTrue("Sharing must not write to Downloads", provider.items.isEmpty())
    }

  @Test
  fun aCachedCopyIsNotReusedAfterTheGatewayOrSessionChanges() =
    runBlocking<Unit> {
      val calls = AtomicInteger()
      var owner = "gateway-a|main|main"
      val exporter = ChatAttachmentExporter(app, scope, serving(calls = calls)) { owner }

      val first = checkNotNull(exporter.stage(video, ChatAttachmentAction.Share))
      owner = "gateway-b|main|main"
      val second = checkNotNull(exporter.stage(video, ChatAttachmentAction.Share))

      assertEquals(2, calls.get())
      assertTrue("Another app may still be reading the first copy", first.file.isFile)
      assertTrue(first.file != second.file)
    }

  @Test
  fun aSavedResultIsHiddenWhenTheSessionChangesWithoutAnotherExport() =
    runBlocking<Unit> {
      var owner = "gateway-a|a|main"
      val exporter = ChatAttachmentExporter(app, scope, serving()) { owner }

      exporter.save(listOf(video))
      exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved }
      assertTrue(exporter.transferFor(exporter.transfers.value, video.key) is ChatAttachmentTransfer.Saved)
      owner = "gateway-a|b|main"

      assertNull(exporter.transferFor(exporter.transfers.value, video.key))
    }

  @Test
  fun aSaveFinishingInAnotherSessionIsOnlyShownToTheSessionThatStartedIt() =
    runBlocking<Unit> {
      var owner = "gateway-a|a|main"
      val midway = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val document = checkNotNull(ChatMessageContent(type = "file", mimeType = "application/pdf", fileName = "doc.pdf", artifactId = "artifact-2").toAttachmentDescriptor())
      val heldVideo = serving(midway = midway, release = release)
      val pdf = serving(mimeType = "application/pdf")
      val fetch: ChatAttachmentFetch = { descriptor, openSink, onProgress ->
        (if (descriptor.key == video.key) heldVideo else pdf)(descriptor, openSink, onProgress)
      }
      val exporter = ChatAttachmentExporter(app, scope, fetch) { owner }

      exporter.save(listOf(video))
      withTimeout(10_000) { midway.await() }
      owner = "gateway-a|b|main"
      exporter.save(listOf(document))
      exporter.awaitTransfer(document.key) { it is ChatAttachmentTransfer.Saved }
      release.complete(Unit)
      exporter.awaitTransfer(video.key) { it is ChatAttachmentTransfer.Saved }

      assertNull(exporter.transferFor(exporter.transfers.value, video.key))
      assertTrue(exporter.transferFor(exporter.transfers.value, document.key) is ChatAttachmentTransfer.Saved)
      owner = "gateway-a|a|main"
      assertTrue(exporter.transferFor(exporter.transfers.value, video.key) is ChatAttachmentTransfer.Saved)
    }

  @Test
  fun aStageFinishingInAnotherSessionIsNotReusedThere() =
    runBlocking<Unit> {
      var owner = "gateway-a|a|main"
      val calls = AtomicInteger()
      val midway = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val exporter = ChatAttachmentExporter(app, scope, serving(calls = calls, midway = midway, release = release)) { owner }

      val first = scope.async { exporter.stage(video, ChatAttachmentAction.Share) }
      withTimeout(10_000) { midway.await() }
      owner = "gateway-a|b|main"
      release.complete(Unit)
      checkNotNull(first.await())
      assertNull(exporter.transferFor(exporter.transfers.value, video.key))

      val second = checkNotNull(exporter.stage(video, ChatAttachmentAction.Share))

      assertEquals(2, calls.get())
      assertTrue(checkNotNull(first.await()).file != second.file)
    }

  @Test
  fun aShareBatchStopsWhenTheSessionChanges() =
    runBlocking<Unit> {
      var owner = "gateway-a|a|main"
      val calls = AtomicInteger()
      val midway = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val exporter = ChatAttachmentExporter(app, scope, serving(calls = calls, midway = midway, release = release)) { owner }
      val second = video.copy(key = "second")

      val batch = scope.async { exporter.stageAll(listOf(video, second), ChatAttachmentAction.Share) }
      withTimeout(10_000) { midway.await() }
      owner = "gateway-a|b|main"
      release.complete(Unit)

      assertTrue(batch.await().isEmpty())
      assertEquals(1, calls.get())
    }

  @Test
  fun aFailedStageLeavesNoDirectoryAndCanBeRetried() =
    runBlocking<Unit> {
      val attempts = AtomicInteger()
      val exporter =
        exporter { descriptor, openSink, onProgress ->
          if (attempts.incrementAndGet() == 1) {
            openSink("video/mp4").use { it.write(bytes, 0, 10) }
            throw IOException("connection reset")
          }
          serving()(descriptor, openSink, onProgress)
        }

      assertNull(exporter.stage(video, ChatAttachmentAction.Share))
      assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Share, ChatAttachmentFailure.Network), exporter.transfers.value[video.key])
      assertTrue(File(app.cacheDir, "chat-files").listFiles().orEmpty().isEmpty())

      val staged = checkNotNull(exporter.stage(video, ChatAttachmentAction.Share))
      assertArrayEquals(bytes, staged.file.readBytes())
    }

  @Test
  fun aLaunchFailureAfterStagingKeepsTheCachedCopy() =
    runBlocking<Unit> {
      val calls = AtomicInteger()
      val exporter = exporter(serving(calls = calls))
      checkNotNull(exporter.stage(video, ChatAttachmentAction.Open))

      exporter.failed(video.key, ChatAttachmentAction.Open, ChatAttachmentFailure.NoViewer)
      val again = exporter.stage(video, ChatAttachmentAction.Share)

      assertEquals(1, calls.get())
      assertEquals(ChatAttachmentTransfer.Staged, exporter.transfers.value[video.key])
      assertTrue(checkNotNull(again).file.isFile)
    }
}
