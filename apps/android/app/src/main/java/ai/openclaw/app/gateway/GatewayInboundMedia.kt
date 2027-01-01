package ai.openclaw.app.gateway

import ai.openclaw.app.asJsonStringOrNull
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import java.io.IOException
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/** The Gateway default is "scripts", but it withholds this setting from non-admins, so their omission grants nothing. */
internal fun resolveGatewayAllowsEmbedScripts(
  config: JsonObject?,
  adminView: Boolean,
): Boolean {
  if (config == null) return false
  val controlUi = (config["gateway"] as? JsonObject)?.get("controlUi") as? JsonObject
  return (controlUi?.get("embedSandbox").asJsonStringOrNull() ?: "scripts".takeIf { adminView }) in setOf("scripts", "trusted")
}

internal fun resolveGatewayMediaBasePath(
  config: JsonObject?,
  controlUiUrl: String,
): String? {
  if (config == null) return null
  val controlUi = (config["gateway"] as? JsonObject)?.get("controlUi") as? JsonObject
  val basePath =
    controlUi
      ?.get("basePath")
      .asJsonStringOrNull()
      .orEmpty()
      .trim()
      .trim('/')
  // The native Control UI URL owns the mount; explicit prefixes share its encoded representation.
  val location = controlUiUrl.toHttpUrlOrNull()?.newBuilder() ?: return null
  if (basePath.isNotEmpty()) location.encodedPath("/$basePath")
  return location.build().encodedPath.trimEnd('/')
}

/** Reads Gateway-owned image routes with the current connection's HTTP policy and credentials. */
internal class GatewayImageLoader(
  client: OkHttpClient,
) {
  private val client =
    client
      .newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  suspend fun loadInboundImage(
    gatewayUrl: String,
    basePath: String,
    source: String,
    sessionKey: String,
    agentId: String?,
    headers: Map<String, String>,
    credentials: List<String>,
    dedicatedHeaderAvailable: Boolean = false,
    preserveProxyAuthorization: Boolean = false,
    withEnqueue: (() -> Unit) -> Unit,
  ): GatewayLoadedImage? {
    if (!isInboundMediaSource(source)) return null
    val url =
      gatewayUrl
        .toHttpUrlOrNull()
        ?.newBuilder()
        ?.encodedPath("${basePath.trimEnd('/')}/__openclaw__/assistant-media")
        ?.query(null)
        ?.fragment(null)
        ?.addQueryParameter("source", source.trim())
        ?.addQueryParameter("sessionKey", sessionKey)
        ?.apply { agentId?.trim()?.takeIf(String::isNotEmpty)?.let { addQueryParameter("agentId", it) } }
        ?.build() ?: return null
    return load(url, headers, credentials, dedicatedHeaderAvailable, preserveProxyAuthorization, GatewayMediaKind.Image.maximumBufferedBytes, 20, withEnqueue) { mime ->
      mime.startsWith("image/") && mime != "image/svg+xml"
    }
  }

  private suspend fun load(
    url: HttpUrl,
    headers: Map<String, String>,
    credentials: List<String>,
    dedicatedHeaderAvailable: Boolean,
    preserveProxyAuthorization: Boolean,
    maximumBytes: Long,
    timeoutSeconds: Long,
    withEnqueue: (() -> Unit) -> Unit,
    acceptsMimeType: (String) -> Boolean,
  ): GatewayLoadedImage? {
    val baseRequest =
      Request
        .Builder()
        .url(url)
        .header("Accept", "image/*")
        .apply {
          headers.forEach { (name, value) -> header(name, value) }
        }.build()
    for (request in GatewayHttpAuthorization.readRequests(baseRequest, credentials, dedicatedHeaderAvailable, preserveProxyAuthorization)) {
      val (code, image) = fetch(request, maximumBytes, timeoutSeconds, acceptsMimeType, withEnqueue)
      if (code != 401 && code != 403) return image
    }
    return null
  }

  private suspend fun fetch(
    request: Request,
    maximumBytes: Long,
    timeoutSeconds: Long,
    acceptsMimeType: (String) -> Boolean,
    withEnqueue: (() -> Unit) -> Unit,
  ): Pair<Int, GatewayLoadedImage?> =
    suspendCancellableCoroutine { continuation ->
      val call = client.newCall(request)
      call.timeout().timeout(timeoutSeconds, TimeUnit.SECONDS)
      continuation.invokeOnCancellation { call.cancel() }
      withEnqueue {
        if (!continuation.isActive) return@withEnqueue
        call.enqueue(
          object : Callback {
            override fun onFailure(
              call: Call,
              e: IOException,
            ) {
              if (continuation.isActive) continuation.resume(0 to null)
            }

            override fun onResponse(
              call: Call,
              response: Response,
            ) {
              val result =
                response.use {
                  val image =
                    runCatching {
                      if (!response.isSuccessful) return@runCatching null
                      val body = response.body
                      val mime = body.contentType()?.let { "${it.type}/${it.subtype}".lowercase(Locale.ROOT) } ?: return@runCatching null
                      if (!acceptsMimeType(mime) || body.contentLength() > maximumBytes) return@runCatching null
                      val buffer = Buffer()
                      val source = body.source()
                      while (continuation.isActive && buffer.size <= maximumBytes) {
                        if (source.read(buffer, minOf(8_192, maximumBytes + 1 - buffer.size)) == -1L) break
                      }
                      if (!continuation.isActive || buffer.size > maximumBytes) null else GatewayLoadedImage(buffer.readByteArray(), mime)
                    }.getOrNull()
                  response.code to image
                }
              if (continuation.isActive) continuation.resume(result)
            }
          },
        )
      }
    }
}

private val INBOUND_MEDIA_SOURCE_REGEX = Regex("^media://inbound/([^/?#]+)$", RegexOption.IGNORE_CASE)

/** Only Gateway-projected, single-segment inbound references may reach assistant-media. */
internal fun isInboundMediaSource(source: String?): Boolean {
  val encoded =
    source
      ?.trim()
      ?.let(INBOUND_MEDIA_SOURCE_REGEX::matchEntire)
      ?.groupValues
      ?.get(1) ?: return false
  val id = runCatching { URLDecoder.decode(encoded, Charsets.UTF_8.name()) }.getOrNull() ?: return false
  return id != "." && id != ".." && '/' !in id && '\\' !in id && '\u0000' !in id
}
