package ai.openclaw.app.idv2

import ai.openclaw.iroh.BiStream
import ai.openclaw.iroh.CancelToken
import ai.openclaw.iroh.Connection
import ai.openclaw.iroh.Endpoint
import ai.openclaw.iroh.bind
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import java.io.Closeable

private class V2NativeStream(
  private val stream: BiStream,
) : V2Stream {
  override suspend fun write(data: ByteArray) = awaitV2Native(cancel = { stream.send.reset(0) }) { stream.send.write(data) }

  override suspend fun finish() = awaitV2Native(cancel = { stream.send.reset(0) }) { stream.send.finish() }

  override suspend fun read(maxBytes: Int): ByteArray? {
    require(maxBytes in 1..1_048_576)
    return awaitV2Native(cancel = { stream.recv.stop(0) }) { stream.recv.read(maxBytes.toUInt()) }
  }

  override fun close() = stream.destroy()
}

internal class V2NativeTunnel private constructor(
  private val endpoint: Endpoint,
  private val connection: Connection,
) : V2Tunnel,
  Closeable {
  override suspend fun open(): V2Stream =
    CancelToken().use { token ->
      val stream = awaitV2Native(cancel = token::cancel, discard = { it.destroy() }) { connection.openBi(token) }
      V2NativeStream(stream)
    }

  override fun close() {
    try {
      connection.close(0, byteArrayOf())
    } finally {
      connection.close()
      endpoint.close()
    }
  }

  companion object {
    suspend fun connect(
      dial: JsonObject,
      device: V2Device,
      seed: ByteArray,
    ): V2NativeTunnel {
      val route = verifyV2Route(dial)
      val relay = dial.str("relayUrl")
      val server = route.str("serverKey").removePrefix("iroh:")
      var endpoint: Endpoint? = null
      var transport: V2NativeTunnel? = null
      try {
        return withTimeout(30_000L) {
          val local = awaitV2Native(cancel = {}, discard = { it.close() }) { bind(seed, relay, emptyList(), false, 1_000u) }
          endpoint = local
          val connection =
            CancelToken().use { token ->
              awaitV2Native(cancel = token::cancel, discard = { it.close() }) {
                local.connect(server, V2_ALPN.encodeToByteArray(), relay, emptyList(), token)
              }
            }
          val tunnel = V2NativeTunnel(local, connection)
          transport = tunnel
          val binding = connection.tlsExporterBinding()
          try {
            tunnel.open().use { stream ->
              stream.authenticateV2(dial, route, device, "iroh:${local.id()}", "iroh:${connection.remoteId()}", binding)
            }
          } finally {
            binding.fill(0)
          }
          tunnel
        }
      } catch (failure: Throwable) {
        transport?.close() ?: endpoint?.close()
        throw failure
      }
    }
  }
}
