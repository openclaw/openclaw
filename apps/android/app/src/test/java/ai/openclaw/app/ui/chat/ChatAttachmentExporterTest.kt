package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.gateway.GatewayMediaDownload
import android.content.pm.ProviderInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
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

      val vanished =
        exporter { descriptor, openSink, progress ->
          serving()(descriptor, openSink, progress).also { provider.items.clear() }
        }
      vanished.save(listOf(video))
      assertTrue(vanished.awaitTransfer(video.key) { it !is ChatAttachmentTransfer.Active } is ChatAttachmentTransfer.Failed)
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
  fun aShareBatchIsSentWholeOrNotAtAll() =
    runBlocking<Unit> {
      var owner = "gateway-a|a|main"
      val batch = listOf(video, video.copy(key = "second"))
      val attempts = AtomicInteger()
      val exporter =
        ChatAttachmentExporter(app, scope, { descriptor, openSink, progress ->
          if (attempts.incrementAndGet() == 2) throw IOException("connection reset")
          serving()(descriptor, openSink, progress)
        }) { owner }

      assertTrue(exporter.stageAll(batch, ChatAttachmentAction.Share).isEmpty())
      assertEquals(ChatAttachmentTransfer.Failed(ChatAttachmentAction.Share, ChatAttachmentFailure.Network, batch.map { it.key }), exporter.transfers.value["second"])
      assertEquals(2, exporter.stageAll(batch, ChatAttachmentAction.Share).size)

      val switching =
        ChatAttachmentExporter(app, scope, { descriptor, openSink, progress ->
          serving()(descriptor, openSink, progress).also { if (descriptor.key == "second") owner = "gateway-a|b|main" }
        }) { owner }
      assertTrue(switching.stageAll(batch, ChatAttachmentAction.Share).isEmpty())
    }
}
