package ai.openclaw.app

import ai.openclaw.app.chat.ChatDisplayOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject

/** How much tool detail replies carry by default on one Gateway. */
internal enum class ChatVerbosity(
  val rawValue: String,
) {
  Off("off"),
  On("on"),
  Full("full"),
}

internal data class ChatVerbosityState(
  val loading: Boolean = false,
  val failed: Boolean = false,
  val value: ChatVerbosity? = null,
  val canEdit: Boolean = false,
)

/** The display choices every client of a profile shares, by their `ui.prefs` key. */
internal enum class ChatDisplayPreference(
  val key: String,
) {
  ToolCalls("chatShowToolCalls"),
  Commentary("chatPersistCommentary"),
}

/**
 * Reads and changes the chat settings that live on the Gateway. Every write names the config version it was
 * based on, so an edit made elsewhere in the meantime is never overwritten.
 */
internal class GatewayChatSettings(
  private val json: Json,
  private val prefs: SecurePrefs,
  private val connect: () -> Connection?,
) {
  /** One connection to one Gateway; [request] fails once either changes. */
  class Connection(
    val stableId: String,
    val canEdit: Boolean,
    val request: suspend (method: String, params: String) -> String,
  )

  private class Snapshot(
    val hash: String,
    val config: JsonObject,
  )

  private val writes = Mutex()
  private val _verbosity = MutableStateFlow(ChatVerbosityState())
  val verbosity: StateFlow<ChatVerbosityState> = _verbosity.asStateFlow()

  fun reset() {
    _verbosity.value = ChatVerbosityState()
  }

  suspend fun refresh() {
    val connection = connect() ?: return reset()
    _verbosity.value = _verbosity.value.copy(loading = true, failed = false)
    _verbosity.value =
      attempt { read(connection) }?.let { publish(it, connection) } ?: ChatVerbosityState(failed = true)
  }

  /** Returns whether the Gateway now uses [value]. A failed save reloads what it really has. */
  suspend fun saveVerbosity(value: ChatVerbosity): Boolean {
    // The choice belongs to the Gateway and value on screen, even if either changes while an earlier save finishes.
    val connection = connect()?.takeIf { it.canEdit } ?: return false
    val shown = _verbosity.value.value
    return writes.withLock {
      val saved =
        attempt {
          val snapshot = read(connection)
          // Someone else changed it since it was shown; let the person decide again.
          if (snapshot.verbosity() != shown) return@attempt false
          patch(connection, snapshot, listOf("agents", "defaults", "verboseDefault"), JsonPrimitive(value.rawValue))
          true
        } ?: false
      refresh()
      saved && _verbosity.value.value == value
    }
  }

  /** Shares a choice already applied on this phone with the Gateway it was made for. Until that Gateway accepts it, it stays on this phone only. */
  suspend fun share(preference: ChatDisplayPreference) =
    writes.withLock {
      val connection = connect()?.takeIf { it.canEdit && prefs.chatDisplayPreferenceOwedTo(preference) == it.stableId } ?: return@withLock
      val value = prefs.chatDisplayPreference(preference)
      attempt {
        patch(connection, read(connection), listOf("ui", "prefs", preference.key), JsonPrimitive(value))
        prefs.markChatDisplayPreferenceShared(preference, value)
      }
      Unit
    }

  /** Shares the choices made for this Gateway while it could not be reached. */
  suspend fun shareOwed() = ChatDisplayPreference.entries.forEach { share(it) }

  /** Adopts choices made on other clients, except those this phone keeps for itself. */
  fun adopt(config: JsonObject?) {
    val shared =
      config
        ?.get("ui")
        .asObjectOrNull()
        ?.get("prefs")
        .asObjectOrNull() ?: return
    ChatDisplayPreference.entries.forEach { preference ->
      (shared[preference.key] as? JsonPrimitive)?.booleanOrNull?.let { prefs.adoptChatDisplayPreference(preference, it) }
    }
  }

  private fun publish(
    snapshot: Snapshot,
    connection: Connection,
  ): ChatVerbosityState {
    adopt(snapshot.config)
    val value = snapshot.verbosity()
    return ChatVerbosityState(failed = value == null, value = value, canEdit = connection.canEdit)
  }

  private fun Snapshot.verbosity(): ChatVerbosity? {
    val raw =
      config["agents"]
        .asObjectOrNull()
        ?.get("defaults")
        .asObjectOrNull()
        ?.get("verboseDefault")
        .asStringOrNull() ?: return ChatVerbosity.Off
    return ChatVerbosity.entries.firstOrNull { it.rawValue == raw }
  }

  private suspend fun read(connection: Connection): Snapshot {
    val root = json.parseToJsonElement(connection.request("config.get", "{}")).asObjectOrNull()
    val hash = root?.get("hash").asStringOrNull()?.takeIf(String::isNotBlank)
    return Snapshot(checkNotNull(hash) { "The Gateway returned no config version" }, root?.get("config").asObjectOrNull() ?: JsonObject(emptyMap()))
  }

  private suspend fun patch(
    connection: Connection,
    snapshot: Snapshot,
    path: List<String>,
    value: JsonPrimitive,
  ) {
    val change = path.dropLast(1).foldRight(JsonObject(mapOf(path.last() to value))) { key, inner -> JsonObject(mapOf(key to inner)) }
    val params =
      buildJsonObject {
        put("raw", JsonPrimitive(change.toString()))
        put("baseHash", JsonPrimitive(snapshot.hash))
      }
    connection.request("config.patch", params.toString())
  }

  private suspend fun <T> attempt(block: suspend () -> T): T? =
    try {
      block()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
}
