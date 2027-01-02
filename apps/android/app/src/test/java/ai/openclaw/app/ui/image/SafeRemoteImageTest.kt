package ai.openclaw.app.ui.image

import android.graphics.Bitmap
import android.graphics.Color
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.selects.select
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
class SafeRemoteImageTest {
  @Test
  fun rejectsNonPublicLiteralAndLocalHosts() {
    val rejected =
      listOf(
        "http://127.0.0.1/",
        "http://10.0.0.5/",
        "http://172.20.1.1/",
        "http://192.168.1.1/",
        "http://169.254.9.9/",
        "http://100.64.0.1/",
        "http://198.18.0.1/",
        "http://192.0.2.1/",
        "http://0.0.0.0/",
        "http://224.0.0.1/",
        "http://255.255.255.255/",
        "http://[::1]/",
        "http://[fe80::1]/",
        "http://[fc00::1]/",
        "http://[::]/",
        "http://[ff02::1]/",
        "http://[2001:db8::1]/",
        "http://localhost/",
        "http://foo.local/",
      )
    rejected.forEach { url ->
      assertTrue("Expected $url to be rejected", !isPubliclyRoutableHost(url.toHttpUrl()))
    }

    assertTrue(isPubliclyRoutableHost("https://example.com/".toHttpUrl()))
    assertTrue(isPubliclyRoutableHost("http://93.184.216.34/".toHttpUrl()))
    assertTrue(isPubliclyRoutableHost("https://[2606:4700:4700::1111]/".toHttpUrl()))
  }

  @Test
  fun dnsRejectsMixedPublicAndPrivateAnswers() {
    val answers =
      listOf(
        InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34)),
        InetAddress.getByAddress(byteArrayOf(10, 0, 0, 5)),
      )
    val dns = PublicOnlyDns(Dns { answers })

    assertTrue(runCatching { dns.lookup("example.com") }.exceptionOrNull() is UnknownHostException)
  }

  @Test
  fun redirectPolicyRejectsPrivateLiteralTarget() {
    val target = resolveRedirect("https://example.com/start".toHttpUrl(), "http://127.0.0.1:1/private")

    assertNull(target)
  }

  @Test
  fun cancellationStopsImageCallsBeforeAndDuringTheBody() {
    withServer { server ->
      coroutineScope {
        val requestReceived = CompletableDeferred<Unit>()
        val events = CancellationEvents()
        server.dispatcher =
          object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
              requestReceived.complete(Unit)
              return MockResponse()
                // Cancel before OkHttp produces a Response.
                .setHeader("Content-Type", "image/png")
                .setHeadersDelay(30, TimeUnit.SECONDS)
                .setBody("Never delivered")
            }
          }

        val pendingFetch = async { imageFetcher(timeoutMillis = 60_000, eventListener = events).fetch(server.url("/pending.png").toString()) }
        select<Unit> {
          pendingFetch.onAwait { error("Image fetch completed before the server received its request: $it") }
          requestReceived.onAwait { }
        }
        assertCancelsCall(pendingFetch, events)
      }
    }

    withServer { server ->
      coroutineScope {
        val bodyReadStarted = CompletableDeferred<Unit>()
        val events = CancellationEvents()
        server.enqueue(
          MockResponse()
            // Cancel while OkHttp is reading the response body.
            .setHeader("Content-Type", "image/png")
            .setBodyDelay(30, TimeUnit.SECONDS)
            .setBody(Buffer().write(pngBytes(width = 10, height = 10))),
        )

        val client =
          baseClient(events)
            .addNetworkInterceptor { chain ->
              val response = chain.proceed(chain.request())
              val body = response.body
              val source =
                object : ForwardingSource(body.source()) {
                  override fun read(
                    sink: Buffer,
                    byteCount: Long,
                  ): Long {
                    // OkHttp's responseBodyStart fires after the first read; signal before the delayed socket read.
                    bodyReadStarted.complete(Unit)
                    return super.read(sink, byteCount)
                  }
                }.buffer()
              response
                .newBuilder()
                .body(
                  object : ResponseBody() {
                    override fun contentType() = body.contentType()

                    override fun contentLength() = body.contentLength()

                    override fun source() = source
                  },
                ).build()
            }.build()
        val imageFetch =
          async {
            SafeRemoteImageFetcher(SafeWebFetcher(client, 60_000, permissiveHostPolicy))
              .fetch(server.url("/slow-image.png").toString())
          }
        select<Unit> {
          imageFetch.onAwait { error("Image fetch completed before response body reading began: $it") }
          bodyReadStarted.onAwait { }
        }
        assertCancelsCall(imageFetch, events)
      }
    }
  }

  @Test
  fun imageFetchStartsOnlyWhenStoreIsRequestedAndCacheHitAvoidsSecondRequest() =
    withServer { server ->
      server.enqueue(imageResponse(pngBytes(width = 120, height = 80)))
      val store = SafeRemoteImageStore(fetcher = imageFetcher()::fetch)
      val imageUrl = server.url("/card.png").toString()

      assertEquals(0, server.requestCount)
      assertTrue(store.get(imageUrl) is RemoteImageResult.Raster)
      assertTrue(store.get(imageUrl) is RemoteImageResult.Raster)
      assertEquals(1, server.requestCount)
      assertEquals("image/*", server.takeRequest().getHeader("Accept"))
    }

  @Test
  fun imageCacheEvictsLeastRecentlyUsedBitmapByAllocatedBytes() =
    runBlocking {
      val first = Bitmap.createBitmap(20, 20, Bitmap.Config.ARGB_8888)
      val second = Bitmap.createBitmap(20, 20, Bitmap.Config.ARGB_8888)
      val fetchCounts = mutableMapOf<String, Int>()
      val store =
        SafeRemoteImageStore(
          fetcher = { url ->
            fetchCounts[url] = fetchCounts.getOrDefault(url, 0) + 1
            RemoteImageResult.Raster(if (url == "first") first else second)
          },
          maxBytes = first.allocationByteCount,
        )

      try {
        assertTrue(store.get("first") is RemoteImageResult.Raster)
        assertTrue(store.get("second") is RemoteImageResult.Raster)
        assertTrue(store.get("first") is RemoteImageResult.Raster)

        assertEquals(2, fetchCounts["first"])
        assertEquals(1, fetchCounts["second"])
      } finally {
        first.recycle()
        second.recycle()
      }
    }

  @Test
  fun imageCacheBoundsNegativeResults() =
    runBlocking {
      val fetchCounts = mutableMapOf<String, Int>()
      val store =
        SafeRemoteImageStore(
          fetcher = { url ->
            fetchCounts[url] = fetchCounts.getOrDefault(url, 0) + 1
            RemoteImageResult.Failed
          },
          maxBytes = 2,
        )

      assertSame(RemoteImageResult.Failed, store.get("first"))
      assertSame(RemoteImageResult.Failed, store.get("second"))
      assertSame(RemoteImageResult.Failed, store.get("third"))
      assertSame(RemoteImageResult.Failed, store.get("first"))

      assertEquals(2, fetchCounts["first"])
      assertEquals(1, fetchCounts["second"])
      assertEquals(1, fetchCounts["third"])
    }

  @Test
  fun imageCacheBoundsTinyLoadedResultsByEntryCount() =
    runBlocking {
      val tiny = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
      val maxEntries = 32
      val fetchCounts = mutableMapOf<String, Int>()
      val store =
        SafeRemoteImageStore(
          fetcher = { url ->
            fetchCounts[url] = fetchCounts.getOrDefault(url, 0) + 1
            RemoteImageResult.Raster(tiny)
          },
          maxBytes = tiny.allocationByteCount * maxEntries * 2,
        )

      try {
        repeat(maxEntries + 1) { index ->
          assertTrue(store.get("image-$index") is RemoteImageResult.Raster)
        }
        assertTrue(store.get("image-0") is RemoteImageResult.Raster)

        assertEquals(2, fetchCounts["image-0"])
      } finally {
        tiny.recycle()
      }
    }

  @Test
  fun imageContentTypeAllowlistAndBodyCapAreEnforced() =
    withServer { server ->
      server.enqueue(MockResponse().setHeader("Content-Type", "image/gif").setBody("GIF89a"))
      server.enqueue(MockResponse().setHeader("Content-Type", "image/svg+xml").setBody("<svg/>"))
      server.enqueue(MockResponse().setHeader("Content-Type", "image/png").setBody("GIF89a"))
      server.enqueue(
        MockResponse()
          .setHeader("Content-Type", "image/png")
          .setBody(Buffer().write(ByteArray(REMOTE_IMAGE_BODY_MAX_BYTES + 1))),
      )

      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/animated.gif").toString()))
      assertTrue(imageFetcher().fetch(server.url("/vector.svg").toString()) is RemoteImageResult.Svg)
      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/spoofed.png").toString()))
      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/oversized.png").toString()))
      assertEquals(4, server.requestCount)
    }

  @Test
  fun slowOrInterruptedImagesFail() {
    withServer { server ->
      server.enqueue(imageResponse(pngBytes(width = 10, height = 10)).setHeadersDelay(500, TimeUnit.MILLISECONDS))
      assertSame(RemoteImageResult.Failed, imageFetcher(timeoutMillis = 75).fetch(server.url("/slow.png").toString()))
    }

    withServer { server ->
      server.enqueue(
        MockResponse()
          .setHeader("Content-Type", "image/png")
          .setBody("x".repeat(16_384))
          .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
      )
      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/disconnect.png").toString()))
    }
  }

  @Test
  fun privateLiteralImageUrlFailsWithoutNetworkCall() =
    withServer { server ->
      server.enqueue(imageResponse(pngBytes(width = 10, height = 10)))

      assertSame(RemoteImageResult.Failed, realPolicyImageFetcher().fetch(server.url("/private.png").toString()))
      assertEquals(0, server.requestCount)
    }

  @Test
  fun imageRedirectsFollowThreeHopsAndRejectUnsafeOrFourthHop() {
    withServer { server ->
      repeat(3) { index -> server.enqueue(redirect("/image-hop${index + 1}")) }
      server.enqueue(imageResponse(pngBytes(width = 12, height = 8)))

      assertTrue(imageFetcher().fetch(server.url("/image-start").toString()) is RemoteImageResult.Raster)
      assertEquals(4, server.requestCount)
    }

    withServer { server ->
      repeat(4) { index -> server.enqueue(redirect("/image-hop${index + 1}")) }
      server.enqueue(imageResponse(pngBytes(width = 12, height = 8)))

      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/image-start").toString()))
      assertEquals(4, server.requestCount)
    }

    withServer { server ->
      server.enqueue(redirect("file:///tmp/private.png"))

      assertSame(RemoteImageResult.Failed, imageFetcher().fetch(server.url("/image-start").toString()))
      assertEquals(1, server.requestCount)
    }
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun imageDecodeDownsamplesLargeSource() {
    val decoded = decodeRemoteImageBitmap(pngBytes(width = 2_400, height = 1_200))

    assertTrue(decoded != null)
    assertTrue(checkNotNull(decoded).width <= REMOTE_IMAGE_MAX_DIMENSION)
    assertTrue(decoded.height <= REMOTE_IMAGE_MAX_DIMENSION)
  }

  @Test
  fun corruptImageIsNegativeCachedWithoutRefetch() =
    withServer { server ->
      server.enqueue(MockResponse().setHeader("Content-Type", "image/webp").setBody("not an image"))
      val store = SafeRemoteImageStore(fetcher = imageFetcher()::fetch)
      val imageUrl = server.url("/corrupt.webp").toString()

      assertSame(RemoteImageResult.Failed, store.get(imageUrl))
      assertSame(RemoteImageResult.Failed, store.get(imageUrl))
      assertEquals(1, server.requestCount)
    }

  @Test
  fun peekReturnsCachedResultSynchronouslyAfterFetch() =
    withServer { server ->
      server.enqueue(imageResponse(pngBytes(width = 8, height = 8)))
      val store = SafeRemoteImageStore(fetcher = imageFetcher()::fetch)
      val imageUrl = server.url("/cached.png").toString()

      assertNull(store.peek(imageUrl))
      val loaded = store.get(imageUrl)
      assertTrue(loaded is RemoteImageResult.Raster)
      assertSame(loaded, store.peek(imageUrl))
    }

  private suspend fun assertCancelsCall(
    fetch: Deferred<*>,
    events: CancellationEvents,
  ) {
    fetch.cancelAndJoin()
    assertTrue("OkHttp must observe cancellation", events.canceled.isCompleted)
    assertTrue("The canceled call must fail", events.failed.isCompleted)
    assertFalse("The canceled call must not complete normally", events.ended.isCompleted)
    assertFalse("The delayed response body must not complete normally", events.bodyEnded.isCompleted)
  }

  private class CancellationEvents : EventListener() {
    val canceled = CompletableDeferred<Unit>()
    val failed = CompletableDeferred<Unit>()
    val ended = CompletableDeferred<Unit>()
    val bodyEnded = CompletableDeferred<Unit>()

    override fun canceled(call: Call) {
      canceled.complete(Unit)
    }

    override fun callFailed(
      call: Call,
      ioe: IOException,
    ) {
      failed.complete(Unit)
    }

    override fun callEnd(call: Call) {
      ended.complete(Unit)
    }

    override fun responseBodyEnd(
      call: Call,
      byteCount: Long,
    ) {
      bodyEnded.complete(Unit)
    }
  }

  private fun imageFetcher(
    timeoutMillis: Long = 6_000,
    eventListener: EventListener = EventListener.NONE,
  ): SafeRemoteImageFetcher = SafeRemoteImageFetcher(SafeWebFetcher(baseClient(eventListener).build(), timeoutMillis, permissiveHostPolicy))

  private fun realPolicyImageFetcher(): SafeRemoteImageFetcher = SafeRemoteImageFetcher(SafeWebFetcher(baseClient().build()))

  private fun baseClient(eventListener: EventListener = EventListener.NONE): OkHttpClient.Builder =
    OkHttpClient
      .Builder()
      .eventListener(eventListener)
      .followRedirects(false)
      .followSslRedirects(false)

  private fun redirect(location: String): MockResponse =
    MockResponse()
      .setResponseCode(302)
      .setHeader("Location", location)

  private fun imageResponse(bytes: ByteArray): MockResponse =
    MockResponse()
      .setHeader("Content-Type", "image/png")
      .setBody(Buffer().write(bytes))

  private fun pngBytes(
    width: Int,
    height: Int,
  ): ByteArray {
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    return try {
      bitmap.eraseColor(Color.rgb(24, 96, 192))
      ByteArrayOutputStream().use { output ->
        check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
        output.toByteArray()
      }
    } finally {
      bitmap.recycle()
    }
  }

  private fun withServer(block: suspend (MockWebServer) -> Unit) {
    MockWebServer().use { server ->
      server.start()
      runBlocking { block(server) }
    }
  }

  companion object {
    private val permissiveHostPolicy: (okhttp3.HttpUrl) -> Boolean = { true }
  }
}
