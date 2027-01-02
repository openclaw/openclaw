package ai.openclaw.app.chat

import ai.openclaw.app.asObjectOrNull
import ai.openclaw.app.asStringOrNull
import android.util.Base64
import kotlinx.serialization.json.JsonElement

/** A file read from the folder a conversation works in. */
internal class ChatSessionFile(
  val bytes: ByteArray,
  val mimeType: String,
)

/** Null when the Gateway knows the file but cannot send its contents. */
internal fun parseChatSessionFile(response: JsonElement): ChatSessionFile? {
  val file = response.asObjectOrNull()?.get("file").asObjectOrNull() ?: return null
  val content = file["content"].asStringOrNull() ?: return null
  val bytes = if (file["contentEncoding"].asStringOrNull() == "base64") Base64.decode(content, Base64.DEFAULT) else content.toByteArray()
  return ChatSessionFile(bytes, file["mimeType"].asStringOrNull() ?: "text/plain")
}
