package ai.openclaw.app.idv2

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.URI
import java.security.MessageDigest
import java.util.Base64

internal class ControlRequest(
  val head: ByteArray,
  val method: String,
  val length: Long,
  val socketKey: String?,
)

private val controlSocketPaths = setOf("/", "/desktop/observe", "/desktop/audio", "/browser/screencast")
private val requestHeaders =
  setOf(
    "accept",
    "accept-encoding",
    "accept-language",
    "content-type",
    "range",
    "if-range",
    "if-match",
    "if-none-match",
    "if-modified-since",
    "if-unmodified-since",
    "x-openclaw-reachability-probe",
    "x-openclaw-requester-session-key",
  )
private val responseHeaders =
  setOf(
    "content-type",
    "content-encoding",
    "content-language",
    "content-disposition",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
    "content-security-policy",
    "permissions-policy",
    "x-content-type-options",
    "x-frame-options",
    "cross-origin-embedder-policy",
    "cross-origin-opener-policy",
    "cross-origin-resource-policy",
    "retry-after",
  )
private val headerName = Regex("[!#$%&'*+.^_`|~0-9a-zA-Z-]+")

internal fun readControlRequest(
  input: DataInputStream,
  host: String,
  secret: String,
  hostname: String,
): ControlRequest {
  val raw = ByteArray(CONTROL_HEAD_LIMIT)
  var size = 0
  var tail = 0
  while (tail != 0x0d0a0d0a) {
    require(size < raw.size)
    val byte = input.readUnsignedByte()
    raw[size++] = byte.toByte()
    tail = (tail shl 8) or byte
  }
  val lines = String(raw, 0, size - 4, Charsets.ISO_8859_1).split("\r\n")
  val start = lines.first().split(' ')
  require(start.size == 3 && start[2] == "HTTP/1.1" && lines.size <= 129)
  val (method, path) = start
  require(method in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"))
  require(path.startsWith('/') && !path.startsWith("//") && path.all { it.code in 33..126 && it != '#' && it != '\\' })
  val route = URI.create(path).path
  require(!route.startsWith("//") && !route.contains('\\') && route.split('/').none { it == ".." || it == "." })
  require(!route.startsWith("/_openclaw-id/") && !route.startsWith("/__openclaw__/worker"))
  val fields = mutableMapOf<String, String>()
  for (line in lines.drop(1)) {
    val name = line.substringBefore(':').lowercase()
    val value = line.substringAfter(':', "").trim(' ', '\t')
    require(':' in line && headerName.matches(name) && value.all { it == '\t' || it.code in 32..126 })
    require(fields.put(name, value) == null)
  }
  require(fields["host"] == host)
  val origin = "http://$host"
  require(fields["origin"] == null || fields["origin"] == origin)
  require(fields["referer"]?.startsWith("$origin/") != false)
  require(fields["sec-fetch-site"] in setOf(null, "none", "same-origin"))
  val cookie =
    fields["cookie"]
      .orEmpty()
      .split(';')
      .map { it.trim() }
      .singleOrNull { it.startsWith("$CONTROL_COOKIE=") }
  require(cookie != null && MessageDigest.isEqual(cookie.substringAfter('=').toByteArray(), secret.toByteArray()))
  require(fields.keys.none { it in setOf("transfer-encoding", "trailer", "expect") })
  val length =
    fields["content-length"]?.let { value ->
      require(value.isNotEmpty() && value.all { it in '0'..'9' })
      value.toLong()
    } ?: 0L
  if (method == "GET" || method == "HEAD") require(length == 0L) else require(fields["origin"] == origin)
  val connection =
    fields["connection"]
      .orEmpty()
      .lowercase()
      .split(',')
      .map { it.trim() }
  val socketKey =
    if ("upgrade" in fields || "upgrade" in connection) {
      require(path.substringBefore('?') in controlSocketPaths && method == "GET" && fields["origin"] == origin)
      require(fields["upgrade"].equals("websocket", true) && "upgrade" in connection)
      require(fields["sec-websocket-version"] == "13" && "sec-websocket-protocol" !in fields)
      val key = requireNotNull(fields["sec-websocket-key"])
      require(Base64.getDecoder().decode(key).size == 16)
      key
    } else {
      null
    }
  val headers = mutableListOf(JsonArray(listOf(JsonPrimitive("host"), JsonPrimitive(hostname))))
  if ("origin" in fields) headers.add(JsonArray(listOf(JsonPrimitive("origin"), JsonPrimitive("https://$hostname"))))
  for ((name, value) in fields) {
    if (name in requestHeaders && name !in connection) headers.add(JsonArray(listOf(JsonPrimitive(name), JsonPrimitive(value))))
  }
  val head =
    buildJsonObject {
      put("kind", if (socketKey == null) "http" else "ws")
      put("path", path)
      put("headers", JsonArray(headers))
      if (socketKey == null) put("method", method) else put("protocols", JsonArray(emptyList()))
    }.toString().encodeToByteArray()
  require(head.size <= CONTROL_HEAD_LIMIT)
  return ControlRequest(head, method, length, socketKey)
}

internal suspend fun V2Stream.controlResponse(): Pair<Int, JsonObject> {
  val head = requireNotNull(readControlFrame(CONTROL_HEAD_LIMIT))
  val json = Json.parseToJsonElement(head.decodeToString(throwOnInvalidSequence = true)).jsonObject
  val status = json.getValue("status").jsonPrimitive
  require(!status.isString && (status.int in 200..599 || (status.int == 101 && (json["protocol"] ?: JsonNull) == JsonNull)))
  return status.int to json
}

internal suspend fun forwardControlHttp(
  request: ControlRequest,
  host: String,
  input: DataInputStream,
  output: DataOutputStream,
  stream: V2Stream,
  client: Closeable,
) = coroutineScope {
  val upload =
    if (request.length == 0L) {
      stream.finish()
      null
    } else {
      launch {
        var left = request.length
        while (left > 0) {
          val block = ByteArray(minOf(left, 64 * 1024L).toInt())
          input.readFully(block)
          stream.writeControlFrame(block)
          left -= block.size
        }
        stream.finish()
      }
    }
  try {
    val (status, response) = stream.controlResponse()
    require(status != 101)
    val body = request.method != "HEAD" && status !in setOf(204, 205, 304)
    val headers =
      buildString {
        append("HTTP/1.1 $status \r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n")
        append("Content-Security-Policy: connect-src 'self' ws://$host; frame-src 'self' blob:; form-action 'self'; frame-ancestors 'none'\r\n")
        for (entry in response["headers"]?.jsonArray.orEmpty()) {
          val pair = entry.jsonArray
          require(pair.size == 2 && pair.all { it.jsonPrimitive.isString })
          val name = pair[0].jsonPrimitive.content.lowercase()
          val value = pair[1].jsonPrimitive.content
          require(headerName.matches(name) && value.all { it == '\t' || it.code in 32..126 || it.code in 128..255 })
          if (name == "location") require(value.startsWith('/') && !value.startsWith("//") && '\\' !in value)
          if (name in responseHeaders || name == "location") append("$name: $value\r\n")
        }
        if (body) append("Transfer-Encoding: chunked\r\n")
        append("\r\n")
      }
    output.writeBytes(headers)
    output.flush()
    if (body) {
      while (true) {
        val block = stream.readControlFrame(1024 * 1024) ?: break
        if (block.isEmpty()) continue
        output.writeBytes("${block.size.toString(16)}\r\n")
        output.write(block)
        output.writeBytes("\r\n")
        output.flush()
      }
      output.writeBytes("0\r\n\r\n")
      output.flush()
    }
  } finally {
    upload?.cancel()
    client.close()
  }
}
