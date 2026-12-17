package ai.openclaw.app.idv2

import android.webkit.CookieManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

internal class V2Control(
  private val tunnel: V2Tunnel,
  private val hostname: String,
) : Closeable {
  private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
  private val clients = mutableSetOf<Client>()
  private var listener: ServerSocket? = null
  private var expireCookie: (() -> Unit)? = null

  fun start(): String = start { url, cookie -> CookieManager.getInstance().setCookie(url, cookie) }

  @Synchronized
  internal fun start(setCookie: (String, String) -> Unit): String {
    check(scope.isActive && listener == null)
    require(hostname.matches(Regex("[a-zA-Z0-9.-]+")))
    val server = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
    listener = server
    try {
      val host = "${UUID.randomUUID()}.localhost:${server.localPort}"
      val url = "http://$host/"
      val secret = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(SecureRandom()::nextBytes))
      val attributes = "; Path=/; HttpOnly; SameSite=Strict"
      expireCookie = { setCookie(url, "$CONTROL_COOKIE=; Max-Age=0$attributes") }
      setCookie(url, "$CONTROL_COOKIE=$secret$attributes")
      scope.launch {
        try {
          while (isActive) {
            val client = Client(server.accept())
            synchronized(this@V2Control) {
              if (!scope.isActive || clients.size >= 32) {
                client.close()
              } else {
                clients.add(client)
                launch {
                  runCatching { client.use { it.serve(host, secret) } }
                  synchronized(this@V2Control) { clients.remove(client) }
                }
              }
            }
          }
        } catch (_: IOException) {
          close()
        }
      }
      return url
    } catch (error: Throwable) {
      close()
      throw error
    }
  }

  @Synchronized
  override fun close() {
    if (!scope.isActive) return
    scope.cancel()
    runCatching { listener?.close() }
    clients.forEach { it.close() }
    clients.clear()
    runCatching { expireCookie?.invoke() }
    expireCookie = null
  }

  private inner class Client(
    private val socket: Socket,
  ) : Closeable {
    private var stream: V2Stream? = null

    @Synchronized
    override fun close() {
      runCatching { socket.close() }
      runCatching { stream?.close() }
      stream = null
    }

    suspend fun serve(
      host: String,
      secret: String,
    ) {
      socket.soTimeout = 10_000
      val input = DataInputStream(socket.getInputStream().buffered())
      val output = DataOutputStream(socket.getOutputStream().buffered())
      val request =
        try {
          readControlRequest(input, host, secret, hostname)
        } catch (_: IllegalArgumentException) {
          output.writeBytes("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
          output.flush()
          return
        }
      val opened = tunnel.open()
      synchronized(this) {
        if (socket.isClosed) {
          opened.close()
          return
        }
        stream = opened
      }
      opened.writeControlFrame(request.head)
      if (request.socketKey == null) {
        socket.soTimeout = 120_000
        forwardControlHttp(request, host, input, output, opened, this)
      } else {
        socket.soTimeout = 0
        forwardControlSocket(request.socketKey, input, output, opened, this)
      }
    }
  }
}

internal const val CONTROL_COOKIE = "openclaw_v2_control"
internal const val CONTROL_HEAD_LIMIT = 64 * 1024

internal suspend fun V2Stream.writeControlFrame(payload: ByteArray) {
  write(ByteBuffer.allocate(4).putInt(payload.size).array())
  if (payload.isNotEmpty()) write(payload)
}

internal suspend fun V2Stream.readControlFrame(limit: Int): ByteArray? {
  suspend fun exact(
    size: Int,
    allowEof: Boolean,
  ): ByteArray? {
    val bytes = ByteArray(size)
    var offset = 0
    while (offset < size) {
      val chunk = read(minOf(size - offset, 64 * 1024))
      if (chunk == null && allowEof && offset == 0) return null
      if (chunk == null || chunk.isEmpty()) throw EOFException()
      chunk.copyInto(bytes, offset)
      offset += chunk.size
    }
    return bytes
  }
  val length = ByteBuffer.wrap(exact(4, true) ?: return null).int
  require(length in 0..limit)
  return exact(length, false)
}
