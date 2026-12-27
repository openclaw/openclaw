package ai.openclaw.app

import ai.openclaw.wear.shared.OperationTimeout
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import androidx.browser.customtabs.CustomTabsClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okio.buffer
import okio.source
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** The default browser, when its Auth Tab can hand a sign-in redirect back to the app that opened it. */
internal fun authTabBrowser(context: Context): String? =
  CustomTabsClient
    .getPackageName(context, null)
    ?.takeIf { CustomTabsClient.isAuthTabSupported(context, it) }

/** Android cancels an activity result immediately when the browser launches into a new task. */
internal fun Intent.canReportBrowserClose(context: Context): Boolean {
  val activity = resolveActivityInfo(context.packageManager, 0) ?: return false
  return activity.packageName != "android" &&
    activity.launchMode <= ActivityInfo.LAUNCH_SINGLE_TOP &&
    activity.documentLaunchMode != ActivityInfo.DOCUMENT_LAUNCH_ALWAYS &&
    activity.documentLaunchMode != ActivityInfo.DOCUMENT_LAUNCH_INTO_EXISTING
}

internal const val AUTH_TAB_DONE_SCHEME = "ai.openclaw.signin"

internal data class ProviderLoopbackRedirect(
  val stepId: String,
  val port: Int,
  val path: String,
  val state: String,
)

private val loopbackRedirectUri = Regex("""http://127\.0\.0\.1:(\d{1,5})(/[^?#]*)""")

/**
 * Google AI Ultra redirects to a loopback address (RFC 8252 section 7.3) on this phone, wherever the
 * Gateway runs, so the app listens on that port and answers the step with the address, as a paste would.
 */
internal fun providerLoopbackRedirect(
  authChoice: String?,
  step: JsonObject,
): ProviderLoopbackRedirect? {
  if (authChoice != "google/google-ai-ultra") return null
  if (step["type"]?.jsonPrimitive?.content != "text" || step["executor"]?.jsonPrimitive?.content == "gateway") return null
  val url = step["externalUrl"]?.jsonPrimitive?.content ?: return null
  val page = url.toHttpUrlOrNull() ?: return null
  val state = page.queryParameterValues("state").singleOrNull()?.takeIf { it.isNotEmpty() } ?: return null
  val redirect = page.queryParameter("redirect_uri") ?: return null
  val match = loopbackRedirectUri.matchEntire(redirect) ?: return null
  val port = match.groupValues[1].toInt().takeIf { it in 1..65535 } ?: return null
  return ProviderLoopbackRedirect(step.getValue("id").jsonPrimitive.content, port, match.groupValues[2], state)
}

private const val MAX_LOOPBACK_CLIENTS = 4

internal suspend fun bindLoopbackRedirect(
  port: Int,
  ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
): ServerSocket? {
  // Keep the handle even if cancellation discards the return from the IO dispatcher.
  var socket: ServerSocket? = null
  try {
    withContext(ioDispatcher) {
      socket = ServerSocket(port, MAX_LOOPBACK_CLIENTS, InetAddress.getByName("127.0.0.1"))
    }
    return socket
  } catch (cancelled: CancellationException) {
    socket?.close()
    throw cancelled
  } catch (_: IOException) {
    return null
  }
}

private const val LOOPBACK_RETURN_PAGE =
  "<!doctype html><meta name=viewport content=\"width=device-width\"><p>Return to OpenClaw to check your sign-in.</p>"

private fun Socket.receiveRedirect(
  expected: ProviderLoopbackRedirect,
  closeAuthTab: Boolean,
): String? {
  val source = source()
  source.timeout().deadline(OperationTimeout.ProviderRedirectRead.millis, TimeUnit.MILLISECONDS)
  val fields = source.buffer().readUtf8LineStrict(16 * 1024L).split(' ')
  val target = fields.takeIf { it.size == 3 && it[0] == "GET" }?.get(1)
  val address = target?.takeIf { it.substringBefore('?') == expected.path }?.let { "http://127.0.0.1:$localPort$it" }
  val url = address?.toHttpUrlOrNull()
  val matches =
    url != null &&
      url.queryParameterValues("state") == listOf(expected.state) &&
      !(url.queryParameterValues("code") + url.queryParameterValues("error")).singleOrNull().isNullOrBlank()
  val response =
    when {
      !matches -> "HTTP/1.1 404 Not Found\r\nContent-Length: 0"
      closeAuthTab -> "HTTP/1.1 302 Found\r\nLocation: $AUTH_TAB_DONE_SCHEME://done\r\nContent-Length: 0"
      else -> "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${LOOPBACK_RETURN_PAGE.length}"
    }
  val body = if (matches && !closeAuthTab) LOOPBACK_RETURN_PAGE else ""
  getOutputStream().write("$response\r\nConnection: close\r\n\r\n$body".toByteArray())
  return address.takeIf { matches }
}

/** A browser may preconnect before sending the callback on a different connection. */
internal suspend fun ServerSocket.awaitLoopbackRedirect(
  expected: ProviderLoopbackRedirect,
  closeAuthTab: Boolean,
): String? =
  withContext(Dispatchers.IO) {
    val answer = CompletableDeferred<String?>()
    val clients = ConcurrentHashMap.newKeySet<Socket>()
    launch {
      try {
        while (!isClosed) {
          val client = accept()
          if (clients.size >= MAX_LOOPBACK_CLIENTS) {
            client.close()
            continue
          }
          clients.add(client)
          launch {
            try {
              client.use { it.receiveRedirect(expected, closeAuthTab) }?.let { answer.complete(it) }
            } catch (_: IOException) {
              // This connection closed, timed out, or exceeded the request-line limit.
            } finally {
              clients.remove(client)
            }
          }
        }
      } catch (_: IOException) {
        // Closing the listener on Back or disposal unblocks accept().
      } finally {
        clients.forEach { it.close() }
        answer.complete(null)
      }
    }
    try {
      answer.await()
    } finally {
      close()
    }
  }
