package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull

/** The paired device a chat runs on. A chat on the Gateway itself has none. */
data class ChatSessionDevice(
  val id: String,
  val online: Boolean,
  /** Changes whenever the chat moves, so a confirmation never stops a later run elsewhere. */
  val generation: Long,
  val environmentId: String? = null,
  val ownerEpoch: Long? = null,
)

private val placementsWithoutDevice = setOf("local", "reclaimed")

internal fun parseChatSessionDevice(placement: JsonObject?): ChatSessionDevice? {
  fun JsonObject.text(key: String): String? =
    (get(key) as? JsonPrimitive)
      ?.takeIf { it.isString }
      ?.content
      ?.trim()
      ?.takeIf(String::isNotEmpty)
  val state = placement?.text("state") ?: return null
  if (state in placementsWithoutDevice || (state == "failed" && placement.text("recoveryAction") == "restart")) return null
  val runner = placement["runner"] as? JsonObject ?: return null
  if (runner.text("kind") != "device") return null
  return ChatSessionDevice(
    id = runner.text("deviceId") ?: return null,
    online = runner.text("status") != "offline",
    generation = (placement["generation"] as? JsonPrimitive)?.longOrNull ?: return null,
    environmentId = placement.text("environmentId"),
    ownerEpoch = (placement["activeOwnerEpoch"] as? JsonPrimitive)?.longOrNull,
  )
}

internal enum class ChatDeviceStop {
  Stopped,

  /** The chat moved, went offline or started replying after the confirmation opened. */
  Changed,
  NotAllowed,
  Failed,
}

@Serializable
private data class DeviceEnvironments(
  val environments: List<DeviceEnvironment> = emptyList(),
)

@Serializable
private data class DeviceEnvironment(
  val id: String,
  val label: String? = null,
)

/** Null when this person may not list devices; the chat still says that it runs on one. */
internal suspend fun loadChatDeviceName(
  lease: GatewaySession.RequestLease,
  json: Json,
  deviceId: String,
): String? {
  if (!lease.supportsMethod("environments.list")) return null
  return try {
    json
      .decodeFromString<DeviceEnvironments>(lease.request("environments.list", "{}"))
      .environments
      .firstOrNull { it.id == "node:$deviceId" }
      ?.label
      ?.trim()
      ?.takeIf(String::isNotEmpty)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    null
  }
}

/** Ends only this chat's run on its device. The workspace is saved first, which can take longer than a request normally may. */
internal suspend fun stopChatOnDevice(
  lease: GatewaySession.RequestLease,
  sessionKey: String,
  agentId: String,
  device: ChatSessionDevice,
  isUnchanged: () -> Boolean,
): ChatDeviceStop {
  if (!isUnchanged()) return ChatDeviceStop.Changed
  val environmentId = device.environmentId ?: return ChatDeviceStop.Changed
  val ownerEpoch = device.ownerEpoch ?: return ChatDeviceStop.Changed
  if (!lease.supportsMethod("sessions.move")) return ChatDeviceStop.Failed
  val params =
    buildJsonObject {
      put("key", JsonPrimitive(sessionKey))
      put("agentId", JsonPrimitive(agentId))
      put(
        "expected",
        buildJsonObject {
          put("generation", JsonPrimitive(device.generation))
          put("environmentId", JsonPrimitive(environmentId))
          put("ownerEpoch", JsonPrimitive(ownerEpoch))
        },
      )
      put("target", buildJsonObject { put("kind", JsonPrimitive("gateway")) })
    }
  return try {
    lease.request("sessions.move", params.toString(), timeoutMs = 0) { enqueue ->
      if (!isUnchanged()) throw ChatDeviceChanged()
      enqueue()
    }
    ChatDeviceStop.Stopped
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: ChatDeviceChanged) {
    ChatDeviceStop.Changed
  } catch (refused: GatewayRequestRejected) {
    if (refused.gatewayError.code == "FORBIDDEN") ChatDeviceStop.NotAllowed else ChatDeviceStop.Failed
  } catch (_: Exception) {
    ChatDeviceStop.Failed
  }
}

private class ChatDeviceChanged : IllegalStateException()
