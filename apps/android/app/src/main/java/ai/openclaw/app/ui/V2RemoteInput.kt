package ai.openclaw.app.ui

import java.io.InputStream
import java.net.URI

internal enum class V2RemoteFile(
  private val maxBytes: Int,
) {
  Approval(262144),
  Kit(32768),
  SignIn(16384),
  ;

  fun read(input: InputStream): String {
    val buffer = ByteArray(maxBytes + 1)
    try {
      var size = 0
      while (size < buffer.size) {
        val count = input.read(buffer, size, buffer.size - size)
        if (count < 0) break
        require(count > 0)
        size += count
      }
      require(size in 1..maxBytes)
      val text = buffer.decodeToString(0, size, throwOnInvalidSequence = true)
      return if (this == SignIn) text.trim().also { require(it.isNotEmpty() && it.none(Char::isWhitespace)) } else text
    } finally {
      buffer.fill(0)
    }
  }
}

internal class V2RemotePage(
  val url: String,
) {
  private val origin = URI(url)

  init {
    require(origin.scheme == "http" && origin.port in 1..65535)
    require(origin.host?.matches(Regex("[a-z0-9-]+\\.localhost")) == true)
    require(origin.rawAuthority == "${origin.host}:${origin.port}")
  }

  fun allows(candidate: String): Boolean {
    val uri = runCatching { URI(candidate) }.getOrNull() ?: return false
    return uri.scheme == origin.scheme && uri.rawAuthority == origin.rawAuthority
  }
}
