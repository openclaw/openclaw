package ai.openclaw.app.chat

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val youTubePages = setOf("youtube.com", "www.youtube.com", "m.youtube.com")
private val youTubePlayers = youTubePages + setOf("youtube-nocookie.com", "www.youtube-nocookie.com")
private val youTubeId = Regex("[A-Za-z0-9_-]{11}")
private val youTubeStart = Regex("""([0-9]{1,9})|(?:([0-9]{1,9})h)?(?:([0-9]{1,9})m)?(?:([0-9]{1,9})s)?""")

internal data class ChatYouTubeVideo(
  val id: String,
  val startSeconds: Long,
) {
  val watchUrl: String get() = "https://www.youtube.com/watch?v=$id" + if (startSeconds > 0) "&t=$startSeconds" else ""
  val coverUrl: String get() = "https://i.ytimg.com/vi/$id/hqdefault.jpg"
  val playerUrl: String get() = "https://www.youtube-nocookie.com/embed/$id?playsinline=1&autoplay=1" + if (startSeconds > 0) "&start=$startSeconds" else ""
}

internal fun parseYouTubeVideo(raw: String?): ChatYouTubeVideo? {
  val url = raw?.toHttpUrlOrNull()?.takeIf { it.isHttps && it.port == 443 && it.username.isEmpty() && it.password.isEmpty() } ?: return null
  val fragmentStart =
    url.encodedFragment
      ?.let { "https://fragment/?$it".toHttpUrlOrNull() }
      ?.queryParameterValues("t")
      .orEmpty()
  if (fragmentStart.size > 1 || listOf("v", "t", "start").any { url.queryParameterValues(it).size > 1 }) return null
  val page = url.host in youTubePages
  val path = url.pathSegments.dropLastWhile(String::isEmpty)
  val queryId = url.queryParameter("v")
  val id =
    when {
      page && path == listOf("watch") -> queryId
      queryId != null -> null
      url.host == "youtu.be" -> path.singleOrNull()
      path.size != 2 -> null
      path[0] == "embed" && url.host in youTubePlayers -> path[1]
      page && (path[0] == "shorts" || path[0] == "live") -> path[1]
      else -> null
    }?.takeIf(youTubeId::matches) ?: return null
  val start = url.queryParameter("start") ?: url.queryParameter("t") ?: fragmentStart.firstOrNull() ?: return ChatYouTubeVideo(id, 0)
  val (seconds, hours, minutes, rest) = youTubeStart.matchEntire(start)?.takeIf { start.isNotEmpty() }?.destructured ?: return null

  fun part(value: String) = value.toLongOrNull() ?: 0L
  return ChatYouTubeVideo(id, part(seconds) + part(hours) * 3600 + part(minutes) * 60 + part(rest))
}
