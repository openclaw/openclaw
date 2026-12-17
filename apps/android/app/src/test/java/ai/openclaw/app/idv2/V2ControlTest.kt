package ai.openclaw.app.idv2

import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.Socket
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class V2ControlTest {
  @Test
  fun rejectsOtherSessionsForeignOriginsAndInvalidRequestsBeforeOpening() {
    Fixture().use { first ->
      Fixture().use { second ->
        assertNotEquals(first.url.host, second.url.host)
        assertTrue(first.url.host.endsWith(".localhost"))
        assertTrue(first.cookies.single().contains("; Path=/; HttpOnly; SameSite=Strict"))
        assertFalse(first.url.toString().contains(first.cookie.substringAfter('=')))
        val host = "Host: ${first.url.authority}"
        val valid = "$host\r\nCookie: ${first.cookie}"
        val denied =
          listOf(
            "GET / HTTP/1.1\r\n$host",
            "GET / HTTP/1.1\r\n$host\r\nCookie: ${second.cookie}",
            "GET / HTTP/1.1\r\nHost: localhost\r\nCookie: ${first.cookie}",
            "GET / HTTP/1.1\r\n$valid; ${first.cookie}",
            "GET / HTTP/1.1\r\n$valid\r\nOrigin: http://other.localhost",
            "GET / HTTP/1.1\r\n$valid\r\nSec-Fetch-Site: same-site",
            "GET / HTTP/1.1\r\n$valid\r\nReferer: https://elsewhere.test/",
            "GET / HTTP/1.1\r\n$valid\r\n$host",
            "GET / HTTP/1.1\r\n$valid\r\nTransfer-Encoding: chunked",
            "GET //example.test/ HTTP/1.1\r\n$valid",
            "GET /_openclaw-id/v1/membership HTTP/1.1\r\n$valid",
            "POST / HTTP/1.1\r\n$valid",
            "GET / HTTP/1.1\r\n$valid\r\n$upgrade",
            "GET /desktop/observe/extra?token=test HTTP/1.1\r\n$valid\r\n${first.origin}\r\n$upgrade",
            "GET /worker HTTP/1.1\r\n$valid\r\n${first.origin}\r\n$upgrade",
          )
        for (request in denied) {
          first.socket(request).use {
            assertTrue(
              it
                .getInputStream()
                .reader()
                .readText()
                .startsWith("HTTP/1.1 403"),
            )
          }
        }
        assertEquals(0, first.opens.get())
        assertEquals(0, second.opens.get())
      }
    }
  }

  @Test
  fun streamsHttpWithLogicalOriginAndNoAmbientCredentials() {
    Fixture().use { f ->
      val request = "POST /chat?view=1 HTTP/1.1\r\n${f.headers}\r\n${f.origin}\r\nContent-Length: 5\r\nContent-Type: text/plain\r\nAuthorization: bearer unrelated\r\nX-Forwarded-For: 1.2.3.4"
      f.socket(request, "hello").use { socket ->
        assertTrue(f.stream.finished.await(5, TimeUnit.SECONDS))
        val sent = f.stream.sent()
        assertEquals(Json.parseToJsonElement("""{"kind":"http","method":"POST","path":"/chat?view=1","headers":[["host","claw.example"],["origin","https://claw.example"],["content-type","text/plain"]]}"""), Json.parseToJsonElement(sent.frame().decodeToString()))
        assertEquals("hello", sent.frame().decodeToString())
        assertEquals(-1, sent.read())
        f.stream.respond("""{"status":200,"headers":[["Content-Type","text/plain"],["Set-Cookie","unrelated=1"],["Content-Length","5"],["Access-Control-Allow-Origin","*"]]}""")
        f.stream.respond("hello")
        f.stream.incoming.close()
        val response = socket.getInputStream().reader().readText()
        assertTrue(response.startsWith("HTTP/1.1 200 "))
        assertTrue(response.contains("content-type: text/plain"))
        assertTrue(response.contains("ws://${f.url.authority}"))
        assertFalse(response.contains("unrelated"))
        assertFalse(response.contains("access-control", true))
        assertTrue(response.endsWith("\r\n\r\n5\r\nhello\r\n0\r\n\r\n"))
      }
    }
  }

  @Test
  fun forwardsOnlyTheGatewaySupportedTicketedUpgradePathsWithoutRewritingTheirQueries() {
    for (route in listOf("/desktop/observe", "/desktop/audio", "/browser/screencast")) {
      Fixture().use { f ->
        val path = "$route?token=synthetic%2Bticket"
        f.stream.respond("""{"status":101}""")
        f.stream.respond(byteArrayOf(8, 3, -24))
        f.socket("GET $path HTTP/1.1\r\n${f.headers}\r\n${f.origin}\r\n$upgrade").use { socket ->
          assertTrue(
            socket
              .getInputStream()
              .reader()
              .readText()
              .startsWith("HTTP/1.1 101"),
          )
          val head =
            parseObject(
              f.stream
                .sent()
                .frame()
                .decodeToString(),
            )
          assertEquals("ws", head.str("kind"))
          assertEquals(path, head.str("path"))
        }
      }
    }
  }

  @Test
  fun bridgesWebSocketMessagesAndReleasesAnActiveSession() {
    val f = Fixture()
    f.use {
      f.stream.respond("""{"status":101,"protocol":null}""")
      f.socket("GET / HTTP/1.1\r\n${f.headers}\r\n${f.origin}\r\n$upgrade").use { socket ->
        val input = DataInputStream(socket.getInputStream())
        val output = DataOutputStream(socket.getOutputStream())
        val header = StringBuilder()
        while (!header.endsWith("\r\n\r\n")) header.append(input.readUnsignedByte().toChar())
        assertTrue(header.startsWith("HTTP/1.1 101"))
        assertTrue(header.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="))
        val head =
          Json
            .parseToJsonElement(
              f.stream
                .sent()
                .frame()
                .decodeToString(),
            ).jsonObject
        assertEquals(Json.parseToJsonElement("""{"kind":"ws","path":"/","protocols":[],"headers":[["host","claw.example"],["origin","https://claw.example"]]}"""), head)
        output.masked(1, "he")
        output.masked(137, "p")
        assertArrayEquals(byteArrayOf(-118, 1, 112), input.readNBytes(3))
        output.masked(128, "llo")
        output.masked(137, "q")
        assertArrayEquals(byteArrayOf(-118, 1, 113), input.readNBytes(3))
        val frames = f.stream.sent()
        frames.frame()
        assertArrayEquals(byteArrayOf(1) + "hello".toByteArray(), frames.frame())
        f.stream.respond(byteArrayOf(2, 10, 20))
        assertArrayEquals(byteArrayOf(-126, 2, 10, 20), input.readNBytes(4))
        f.close()
        assertEquals(-1, input.read())
        assertTrue(f.stream.closed.await(5, TimeUnit.SECONDS))
        assertThrows(IOException::class.java) { Socket("127.0.0.1", f.url.port).close() }
      }
    }
    assertEquals(2, f.cookies.size)
    assertTrue(f.cookies.last().contains("Max-Age=0"))
  }

  @Test
  fun finishesEarlyHttpDenialWithoutWaitingForUpload() {
    Fixture().use { f ->
      f.stream.respond("""{"status":413,"headers":[]}""")
      f.stream.incoming.close()
      f.socket("POST /chat HTTP/1.1\r\n${f.headers}\r\n${f.origin}\r\nContent-Length: 2048").use { socket ->
        val response = socket.getInputStream().reader().readText()
        assertTrue(response.startsWith("HTTP/1.1 413 "))
        assertTrue(f.stream.closed.await(5, TimeUnit.SECONDS))
      }
    }
  }

  @Test
  fun forwardsGatewayCloseAndStopsWaitingForBrowserFrames() {
    Fixture().use { f ->
      f.stream.respond("""{"status":101}""")
      f.stream.respond(byteArrayOf(8, 3, -24))
      f.socket("GET / HTTP/1.1\r\n${f.headers}\r\n${f.origin}\r\n$upgrade").use { socket ->
        val response = socket.getInputStream().readBytes()
        assertArrayEquals(byteArrayOf(-120, 2, 3, -24), response.takeLast(4).toByteArray())
        assertTrue(f.stream.closed.await(5, TimeUnit.SECONDS))
      }
    }
  }

  @Test
  fun rejectsInvalidResponseHeadersAndOversizedFrames() {
    for (badHead in listOf(true, false)) {
      Fixture().use { f ->
        if (badHead) {
          f.stream.respond("""{"status":200,"headers":[["Content-Type","html\r\nSet-Cookie: forged"]]}""")
        } else {
          f.stream.incoming.trySend(byteArrayOf(0, 1, 0, 1))
        }
        f.socket("GET / HTTP/1.1\r\n${f.headers}").use { socket ->
          assertEquals(-1, socket.getInputStream().read())
        }
      }
    }
  }

  private class Fixture :
    Closeable,
    V2Tunnel {
    val stream = Stream()
    val opens = AtomicInteger()
    val cookies = mutableListOf<String>()
    val control = V2Control(this, "claw.example")
    val url = URI(control.start { _, cookie -> cookies.add(cookie) })
    val cookie = cookies.single().substringBefore(';')
    val headers = "Host: ${url.authority}\r\nCookie: $cookie; private=unrelated"
    val origin = "Origin: http://${url.authority}"

    fun socket(
      request: String,
      body: String = "",
    ): Socket =
      Socket("127.0.0.1", url.port).apply {
        soTimeout = 5000
        getOutputStream().write("$request\r\n\r\n$body".toByteArray())
      }

    override suspend fun open(): V2Stream {
      opens.incrementAndGet()
      return stream
    }

    override fun close() = control.close()
  }

  private class Stream : V2Stream {
    val incoming = Channel<ByteArray>(Channel.UNLIMITED)
    val finished = CountDownLatch(1)
    val closed = CountDownLatch(1)
    private val outgoing = ByteArrayOutputStream()
    private var unread = byteArrayOf()

    fun respond(head: String) = respond(head.toByteArray())

    fun respond(frame: ByteArray) {
      incoming
        .trySend(
          ByteBuffer
            .allocate(4 + frame.size)
            .putInt(frame.size)
            .put(frame)
            .array(),
        ).getOrThrow()
    }

    fun sent() = DataInputStream(outgoing.toByteArray().inputStream())

    override suspend fun write(data: ByteArray) = outgoing.write(data)

    override suspend fun finish() = finished.countDown()

    override suspend fun read(maxBytes: Int): ByteArray? {
      if (unread.isEmpty()) unread = incoming.receiveCatching().getOrNull() ?: return null
      val count = minOf(3, maxBytes, unread.size)
      return unread.copyOf(count).also { unread = unread.copyOfRange(count, unread.size) }
    }

    override fun close() {
      incoming.close()
      closed.countDown()
    }
  }

  private fun DataInputStream.frame() = readNBytes(readInt())

  private fun DataOutputStream.masked(
    first: Int,
    text: String,
  ) {
    writeByte(first)
    writeByte(128 or text.length)
    writeInt(0x01020304)
    text.forEachIndexed { i, ch -> writeByte(ch.code xor (i % 4 + 1)) }
  }

  private val upgrade = "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="
}
