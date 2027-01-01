package ai.openclaw.app.chat

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URLDecoder
import java.util.Locale

private val AGENT_ID = Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
private val SHORT_SESSION_REF = Regex("(?:[^\\n\\r\\u2028\\u2029]*-)?([0-9A-Fa-f]{8,32})")

internal data class ChatSessionLink(
  val agentId: String,
  val reference: Reference,
) {
  sealed interface Reference {
    val key: String

    data class Key(
      override val key: String,
    ) : Reference

    data class Slug(
      override val key: String,
      val slug: String,
    ) : Reference

    data class Short(
      override val key: String,
      val id: String,
      val slugHint: String?,
    ) : Reference
  }
}

internal fun parseHttpUrl(value: String?): HttpUrl? =
  value
    ?.takeIf { it.length <= 2_048 && (it.startsWith("https://", true) || it.startsWith("http://", true)) }
    ?.toHttpUrlOrNull()
    ?.takeIf { it.username.isEmpty() && it.password.isEmpty() }

internal fun isSameGatewayOrigin(
  url: HttpUrl,
  gatewayUrl: String?,
  publicOrigin: String?,
): Boolean =
  listOfNotNull(gatewayUrl, publicOrigin).mapNotNull(::parseHttpUrl).any {
    it.scheme == url.scheme && it.host == url.host && it.port == url.port
  }

internal fun gatewayMountPrefix(basePath: String): String {
  val mount = basePath.trim('/')
  return if (mount.isEmpty()) "/" else "/$mount/"
}

internal fun parseChatSessionLink(
  raw: String,
  gatewayUrl: String?,
  basePath: String = "",
  publicOrigin: String? = null,
  mainKey: String = "main",
): ChatSessionLink? {
  val url = parseHttpUrl(raw) ?: return null
  if (!isSameGatewayOrigin(url, gatewayUrl, publicOrigin)) return null
  val prefix = gatewayMountPrefix(basePath)
  val encodedPath = url.encodedPath
  if (!encodedPath.startsWith(prefix)) return null
  val segments = encodedPath.removePrefix(prefix).removeSuffix("/").split('/')
  if (segments.firstOrNull() != "chat") return null
  val nativeQuery = if (segments.size == 1) setOf("session") else emptySet()
  val query = if (url.query.isNullOrEmpty()) emptySet() else url.queryParameterNames
  if (url.fragment != null || !nativeQuery.containsAll(query)) return null
  if (segments.size == 1) {
    val session = url.queryParameterValues("session").singleOrNull() ?: return null
    return parseChatSessionKeyLink(session)
  }
  val agent = decodeSessionPathSegment(segments[1])?.takeIf(AGENT_ID::matches)?.lowercase(Locale.ROOT) ?: return null
  if (segments.size == 2) {
    return ChatSessionLink(agentId = agent, reference = ChatSessionLink.Reference.Key("agent:$agent:$mainKey"))
  }
  val literal = segments[2] == "~key"
  val rest = segments.drop(if (literal) 3 else 2)
  val decoded = rest.map { decodeSessionPathSegment(it) ?: return null }
  if (decoded.isEmpty()) return null
  val key = "agent:$agent:${decoded.joinToString(":")}"
  val reserved = setOf("main", "global", "boot", "sessions", mainKey.lowercase(Locale.ROOT))
  val singleSlug = decoded.singleOrNull()
  if (literal || singleSlug == null || singleSlug.lowercase(Locale.ROOT) in reserved) {
    return ChatSessionLink(agentId = agent, reference = ChatSessionLink.Reference.Key(key))
  }
  val id = SHORT_SESSION_REF.matchEntire(singleSlug)?.groupValues?.get(1)
  if (id != null) {
    val hint = singleSlug.dropLast(id.length).trimEnd('-')
    return ChatSessionLink(
      agentId = agent,
      reference =
        ChatSessionLink.Reference.Short(
          key = key,
          id = id.lowercase(Locale.ROOT),
          slugHint = hint.ifEmpty { null },
        ),
    )
  }
  return ChatSessionLink(
    agentId = agent,
    reference = ChatSessionLink.Reference.Slug(key = key, slug = singleSlug),
  )
}

private fun parseChatSessionKeyLink(raw: String): ChatSessionLink? {
  val parts = raw.split(':', limit = 3)
  if (
    parts.size != 3 ||
    !parts[0].equals("agent", ignoreCase = true) ||
    !AGENT_ID.matches(parts[1]) ||
    parts[2].isEmpty() ||
    raw.any(Char::isWhitespace)
  ) {
    return null
  }
  return ChatSessionLink(
    agentId = parts[1].lowercase(Locale.ROOT),
    reference = ChatSessionLink.Reference.Key(raw),
  )
}

private fun decodeSessionPathSegment(segment: String): String? {
  if (segment.isEmpty()) return null
  if (segment == "~dot") return "."
  if (segment == "~dotdot") return ".."
  val unescaped = if (segment.startsWith("~~")) segment.drop(1) else segment
  return runCatching {
    URLDecoder
      .decode(unescaped.replace("+", "%2B"), Charsets.ISO_8859_1.name())
      .toByteArray(Charsets.ISO_8859_1)
      .decodeToString(throwOnInvalidSequence = true)
  }.getOrNull()?.takeIf(String::isNotEmpty)
}
