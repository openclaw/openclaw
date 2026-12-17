package ai.openclaw.app.idv2

import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.security.MessageDigest
import java.util.Base64

private const val MAX_MESSAGE = 32 * 1024 * 1024
private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

internal suspend fun forwardControlSocket(
  key: String,
  input: DataInputStream,
  output: DataOutputStream,
  stream: V2Stream,
  client: Closeable,
) = coroutineScope {
  val (status, _) = stream.controlResponse()
  if (status != 101) {
    output.writeBytes("HTTP/1.1 $status \r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    output.flush()
    return@coroutineScope
  }
  val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + WS_GUID).toByteArray()))
  output.writeBytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n")
  output.flush()
  val upload =
    launch {
      try {
        while (true) {
          val message = readMessage(input, output)
          stream.writeControlFrame(message)
          if (message[0].toInt() == 8) {
            stream.finish()
            output.writeMessage(message)
            break
          }
        }
      } finally {
        this@coroutineScope.cancel()
        client.close()
      }
    }
  try {
    while (true) {
      val message = stream.readControlFrame(MAX_MESSAGE) ?: break
      require(message.isNotEmpty() && message[0].toInt() in setOf(1, 2, 8))
      if (message[0].toInt() == 8) {
        if (message.closeCode() == 1005) output.writeMessage(byteArrayOf(8)) else output.writeMessage(message)
        break
      }
      output.writeMessage(message)
    }
  } finally {
    upload.cancel()
    client.close()
  }
}

private fun readMessage(
  input: DataInputStream,
  output: DataOutputStream,
): ByteArray {
  var fragments: ByteArrayOutputStream? = null
  while (true) {
    val first = input.readUnsignedByte()
    val last = first and 128 != 0
    val op = first and 15
    require(first and 112 == 0 && op in setOf(0, 1, 2, 8, 9, 10))
    val second = input.readUnsignedByte()
    require(second and 128 != 0)
    val size =
      when (val short = second and 127) {
        126 -> input.readUnsignedShort().toLong().also { require(it >= 126) }
        127 -> input.readLong().also { require(it > 65535) }
        else -> short.toLong()
      }
    if (op >= 8) {
      require(last && size <= 125)
    } else {
      require((op == 0) == (fragments != null))
      require(size <= MAX_MESSAGE - (fragments?.size() ?: 1))
    }
    val mask = ByteArray(4).also(input::readFully)
    val frame = ByteArray(size.toInt() + 1)
    frame[0] = op.toByte()
    input.readFully(frame, 1, frame.size - 1)
    for (i in 1 until frame.size) frame[i] = (frame[i].toInt() xor mask[(i - 1) and 3].toInt()).toByte()
    when (op) {
      8 -> {
        require(frame.closeCode() != 1005)
        return frame
      }

      9 -> {
        frame[0] = 10
        output.writeMessage(frame)
      }

      10 -> {
        continue
      }

      0 -> {
        val buffer = requireNotNull(fragments)
        buffer.write(frame, 1, frame.size - 1)
        if (last) return buffer.toByteArray()
      }

      else -> {
        if (last) return frame
        fragments = ByteArrayOutputStream().apply { write(frame) }
      }
    }
  }
}

private fun ByteArray.closeCode(): Int? {
  if (size == 1) return null
  require(size in 3..126)
  val code = ((this[1].toInt() and 255) shl 8) or (this[2].toInt() and 255)
  require(code in 1000..1003 || code == 1005 || code in 1007..1014 || code in 3000..4999)
  decodeToString(3, size, throwOnInvalidSequence = true)
  return code
}

private fun DataOutputStream.writeMessage(message: ByteArray) =
  synchronized(this) {
    val size = message.size - 1
    writeByte(128 or message[0].toInt())
    when {
      size < 126 -> {
        writeByte(size)
      }

      size <= 65535 -> {
        writeByte(126)
        writeShort(size)
      }

      else -> {
        writeByte(127)
        writeLong(size.toLong())
      }
    }
    write(message, 1, size)
    flush()
  }
