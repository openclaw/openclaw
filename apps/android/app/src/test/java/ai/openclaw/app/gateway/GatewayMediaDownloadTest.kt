package ai.openclaw.app.gateway

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

class GatewayMediaDownloadTest {
  private val server = MockWebServer().apply { start() }
  private val client = OkHttpClient()

  @After
  fun tearDown() = server.shutdown()

  private fun streaming(mimeType: String? = null) =
    GatewayLoadedMedia.Streaming(
      url = server.url("/api/chat/media/outgoing/main/id/full?mediaTicket=t").toString(),
      headers = mapOf("Accept" to "*/*"),
      client = client,
      mimeType = mimeType,
      retryPreparingPlayback = false,
    )

  @Test
  fun streamsTheBodyToTheSinkWithProgressAndTheServedType() =
    runBlocking<Unit> {
      val bytes = ByteArray(300_000) { (it % 251).toByte() }
      server.enqueue(MockResponse().setHeader("Content-Type", "Video/MP4; codecs=avc1").setBody(Buffer().write(bytes)))
      val sink = ByteArrayOutputStream()
      var openedWith: String? = null
      val progress = mutableListOf<Pair<Long, Long?>>()

      val result = streaming("application/octet-stream").copyTo({ type -> sink.also { openedWith = type } }, 1L shl 20) { written, total -> progress += written to total }

      assertArrayEquals(bytes, sink.toByteArray())
      assertEquals("video/mp4", openedWith)
      assertEquals(GatewayMediaDownload("video/mp4", bytes.size.toLong()), result)
      assertEquals(bytes.size.toLong() to bytes.size.toLong(), progress.last())
      assertTrue(progress.map { it.first }.zipWithNext().all { (a, b) -> a < b })
      assertEquals("*/*", server.takeRequest().getHeader("Accept"))
    }

  @Test
  fun fallsBackToTheDeclaredTypeWhenTheResponseHasNone() =
    runBlocking<Unit> {
      server.enqueue(MockResponse().setBody("data"))
      var openedWith: String? = "unset"

      streaming("image/png").copyTo({ type -> ByteArrayOutputStream().also { openedWith = type } }, 1024) { _, _ -> }

      assertEquals("image/png", openedWith)
    }

  @Test
  fun refusedRequestsReportTheStatusAndNeverOpenTheDestination() =
    runBlocking<Unit> {
      for (status in listOf(401, 403, 404, 410, 413, 500)) {
        server.enqueue(MockResponse().setResponseCode(status))
        var opened = false

        val failure =
          assertThrows(GatewayMediaHttpFailure::class.java) {
            runBlocking {
              streaming().copyTo({
                opened = true
                ByteArrayOutputStream()
              }, 1024) { _, _ -> }
            }
          }

        assertEquals(status, failure.statusCode)
        assertFalse("A refused download must not create a file", opened)
      }
    }

  @Test
  fun declaredLengthOverTheLimitIsRefusedBeforeAnythingIsWritten() =
    runBlocking<Unit> {
      server.enqueue(MockResponse().setHeader("Content-Type", "video/mp4").setBody(Buffer().write(ByteArray(2048))))
      var opened = false

      val failure =
        assertThrows(GatewayMediaTooLarge::class.java) {
          runBlocking {
            streaming().copyTo({
              opened = true
              ByteArrayOutputStream()
            }, 1024) { _, _ -> }
          }
        }

      assertEquals(1024L, failure.limitBytes)
      assertFalse(opened)
    }

  @Test
  fun undeclaredLengthStopsAtTheLimit() =
    runBlocking<Unit> {
      server.enqueue(MockResponse().setHeader("Content-Type", "video/mp4").setChunkedBody(Buffer().write(ByteArray(200_000)), 4096))
      val sink = ByteArrayOutputStream()

      assertThrows(GatewayMediaTooLarge::class.java) {
        runBlocking { streaming().copyTo({ sink }, 100_000) { _, _ -> } }
      }

      assertTrue("Reading stops once the limit is crossed", sink.size() <= 100_000)
    }

  @Test
  fun bufferedMediaHonoursTheSameLimitAndProgress() =
    runBlocking<Unit> {
      val bytes = ByteArray(150_000) { 7 }
      val buffered = GatewayLoadedMedia.Buffered(bytes, "text/csv; charset=utf-8", emptyMap(), client)
      val sink = ByteArrayOutputStream()
      val written = mutableListOf<Long>()

      val result =
        buffered.copyTo({ sink }, 200_000) { count, total ->
          written += count
          assertEquals(bytes.size.toLong(), total)
        }

      assertArrayEquals(bytes, sink.toByteArray())
      assertEquals("text/csv", result.mimeType)
      assertEquals(bytes.size.toLong(), written.last())
      assertThrows(GatewayMediaTooLarge::class.java) { runBlocking { buffered.copyTo({ ByteArrayOutputStream() }, 100_000) { _, _ -> } } }
    }

  @Test
  fun cancellingClosesTheHttpCall() =
    runBlocking<Unit> {
      val requested = CompletableDeferred<Unit>()
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      val pending =
        async(Dispatchers.Default) {
          requested.complete(Unit)
          runCatching { streaming().copyTo({ ByteArrayOutputStream() }, 1024) { _, _ -> } }
        }
      withTimeout(5_000) { requested.await() }
      withTimeout(5_000) { while (client.dispatcher.runningCallsCount() == 0) Thread.sleep(10) }
      val call = client.dispatcher.runningCalls().single()

      pending.cancel()

      assertTrue("Cancelling must not wait for the network timeout", call.isCanceled())
      withTimeout(5_000) { pending.join() }
      assertTrue(pending.isCancelled)
    }
}
