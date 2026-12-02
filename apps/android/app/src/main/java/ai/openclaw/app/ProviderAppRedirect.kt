package ai.openclaw.app

import android.content.Context
import androidx.browser.customtabs.CustomTabsClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.InetAddress
import java.net.ServerSocket

/** The default browser, when its Auth Tab can hand a sign-in redirect back to the app that opened it. */
internal fun authTabBrowser(context: Context): String? =
  CustomTabsClient
    .getPackageName(context, null)
    ?.takeIf { CustomTabsClient.isAuthTabSupported(context, it) }

internal const val AUTH_TAB_DONE_SCHEME = "ai.openclaw.signin"

internal data class ProviderLoopbackRedirect(
  val stepId: String,
  val port: Int,
  val path: String,
)

private val loopbackRedirectUri = Regex("""http://127\.0\.0\.1:(\d{1,5})(/[^?#]*)""")

/**
 * A sign-in page that redirects to a loopback address (RFC 8252 section 7.3) returns to this phone, wherever the
 * Gateway runs, so the app listens on that port and answers the step with the address, as a paste would.
 */
internal fun providerLoopbackRedirect(step: JsonObject): ProviderLoopbackRedirect? {
  if (step["type"]?.jsonPrimitive?.content != "text" || step["executor"]?.jsonPrimitive?.content == "gateway") return null
  val url = step["externalUrl"]?.jsonPrimitive?.content ?: return null
  val redirect = url.toHttpUrlOrNull()?.queryParameter("redirect_uri") ?: return null
  val match = loopbackRedirectUri.matchEntire(redirect) ?: return null
  val port = match.groupValues[1].toInt().takeIf { it in 1..65535 } ?: return null
  return ProviderLoopbackRedirect(step.getValue("id").jsonPrimitive.content, port, match.groupValues[2])
}

internal suspend fun bindLoopbackRedirect(port: Int): ServerSocket? =
  withContext(Dispatchers.IO) {
    runCatching { ServerSocket(port, 4, InetAddress.getByName("127.0.0.1")) }.getOrNull()
  }

private const val LOOPBACK_DONE_PAGE =
  "<!doctype html><meta name=viewport content=\"width=device-width\"><p>Sign-in is done. Return to OpenClaw.</p>"

/** Serves until the redirect arrives or the socket is closed; returns the redirect address. */
internal suspend fun ServerSocket.awaitLoopbackRedirect(
  path: String,
  closeAuthTab: Boolean,
): String? =
  withContext(Dispatchers.IO) {
    use { server ->
      var redirect: String? = null
      while (redirect == null) {
        val client = runCatching { server.accept() }.getOrNull() ?: break
        redirect =
          runCatching {
            client.use { socket ->
              socket.soTimeout = 10_000
              val reader = socket.getInputStream().bufferedReader()
              val request = reader.readLine().orEmpty().split(' ')
              val target = request.takeIf { it.size == 3 && it[0] == "GET" }?.get(1)
              do {
                val header = reader.readLine()
              } while (!header.isNullOrEmpty())
              val hit = target != null && target.substringBefore('?') == path
              val response =
                when {
                  !hit -> "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                  closeAuthTab -> "HTTP/1.1 302 Found\r\nLocation: $AUTH_TAB_DONE_SCHEME://done\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                  else -> "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${LOOPBACK_DONE_PAGE.length}\r\nConnection: close\r\n\r\n$LOOPBACK_DONE_PAGE"
                }
              socket.getOutputStream().apply {
                write(response.toByteArray())
                flush()
              }
              target.takeIf { hit }
            }
          }.getOrNull()?.let { "http://127.0.0.1:${server.localPort}$it" }
      }
      redirect
    }
  }
