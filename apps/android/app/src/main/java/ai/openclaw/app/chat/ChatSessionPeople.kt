package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewaySessionRouting
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject

/** What one person may do in a chat. The owner is reported apart from the levels a member can have. */
internal enum class ChatAccess(
  val wireValue: String,
) {
  Owner("owner"),
  Send("send"),
  Suggest("suggest"),
  Read("read"),
  ;

  companion object {
    fun fromWireValue(value: String?): ChatAccess? = entries.firstOrNull { it != Owner && it.wireValue == value }
  }
}

internal data class ChatPerson(
  val id: String,
  val name: String,
  val isYou: Boolean = false,
  val viewing: Boolean = false,
  val access: ChatAccess? = null,
)

/** The people of the open chat. Empty on a Gateway that only one person signs in to. */
internal data class ChatPeople(
  val people: List<ChatPerson> = emptyList(),
  /** Presence belongs to the current connection; without it nobody is shown as viewing. */
  val live: Boolean = false,
  val typing: List<String> = emptyList(),
) {
  /** Others with the chat open. Being signed in to the Gateway is not enough. */
  val viewers: List<ChatPerson> get() = people.filter { it.viewing && !it.isYou }
}

internal data class ChatPeopleTarget(
  val sessionKey: String,
  val agentId: String,
  val sessionId: String?,
)

@Serializable
internal data class PresenceIdentity(
  val id: String,
)

@Serializable
internal data class PresenceUser(
  val id: String,
  val identity: PresenceIdentity? = null,
  val name: String? = null,
  val email: String? = null,
)

@Serializable
internal data class PresenceEntry(
  val reason: String? = null,
  val user: PresenceUser? = null,
  val watchedSessions: List<String> = emptyList(),
)

/** A whole roster in [presence], or what changed in it since [base]. Row keys belong to the Gateway. */
@Serializable
private data class PresenceUpdate(
  val presence: List<JsonObject>? = null,
  val keys: List<String> = emptyList(),
  val version: Long? = null,
  val base: Long? = null,
  val upsert: List<PresenceUpsert> = emptyList(),
  val remove: List<String> = emptyList(),
  val order: List<String> = emptyList(),
)

@Serializable
private data class PresenceUpsert(
  val key: String,
  val presence: JsonObject? = null,
  val set: Map<String, JsonElement> = emptyMap(),
  val unset: List<String> = emptyList(),
)

@Serializable
internal data class ChatSharingIdentity(
  val id: String,
  val label: String? = null,
)

@Serializable
internal data class ChatSharingMember(
  val identityId: String,
  val access: String? = null,
)

@Serializable
internal data class ChatSharingPermission(
  val identityId: String,
  val invitation: String? = null,
  val level: String,
  val options: List<String> = emptyList(),
)

/** session.members.listEvidence: who has access, and what you may change. */
@Serializable
internal data class ChatSharing(
  val owner: ChatSharingIdentity? = null,
  val members: List<ChatSharingMember> = emptyList(),
  val identities: List<ChatSharingIdentity> = emptyList(),
  val permissions: List<ChatSharingPermission> = emptyList(),
  val role: String? = null,
)

@Serializable
private data class SessionTypingEvent(
  val sessionKey: String,
  val sessionId: String,
  val agentId: String,
  val actor: ChatSharingIdentity,
  val typing: Boolean,
)

/**
 * Presence, access and typing of the chat on screen, on one connection.
 *
 * The Gateway keeps one viewed-chat declaration per connection and forgets it with the socket, so a new
 * connection declares the chat again. Typing carries only who and where: the draft never leaves the device.
 */
internal class ChatSessionPeople(
  private val scope: CoroutineScope,
  private val json: Json,
  private val now: () -> Long = System::currentTimeMillis,
) {
  private class Connection(
    val lease: GatewaySession.RequestLease,
    val routing: GatewaySessionRouting?,
  )

  private data class Typist(
    val id: String,
    val name: String,
    val retireAtMs: Long,
  )

  private val lock = Any()
  private val declarations = Mutex()
  private var connection: Connection? = null
  private var viewerId: String? = null
  private var target: ChatPeopleTarget? = null
  private var visible = false
  private var presenceRows: Map<String, JsonObject> = emptyMap()
  private var presenceVersion: Long? = null
  private var roster: List<PresenceEntry> = emptyList()
  private var sharing: ChatSharing? = null
  private var typists: List<Typist> = emptyList()
  private var typistExpiry: Job? = null
  private var typingSentAtMs: Long? = null

  // Guarded by declarations: the chat this connection last declared.
  private var declaredOn: Connection? = null
  private var declaredKey: String? = null

  private val _state = MutableStateFlow(ChatPeople())
  val state: StateFlow<ChatPeople> = _state.asStateFlow()

  /** Only a Gateway with several identities has people to show. */
  fun connect(
    lease: GatewaySession.RequestLease,
    routing: GatewaySessionRouting?,
    hasMultiplePeople: Boolean,
  ) {
    val next = Connection(lease, routing).takeIf { hasMultiplePeople }
    synchronized(lock) {
      connection = next
      clearRosterLocked()
      clearChatLocked()
      publishLocked()
    }
    if (next == null) return
    scope.launch {
      declare()
      readPresence(next)
      refreshAccess()
    }
  }

  fun disconnect() {
    synchronized(lock) {
      connection = null
      clearRosterLocked()
      typists = emptyList()
      typingSentAtMs = null
      typistExpiry?.cancel()
      publishLocked()
    }
  }

  fun setViewer(id: String?) {
    synchronized(lock) {
      viewerId = id
      publishLocked()
    }
  }

  /** [visible] is false in the background, where the chat must not count as being read. */
  fun show(
    target: ChatPeopleTarget?,
    visible: Boolean,
  ) {
    val changed =
      synchronized(lock) {
        val previous = this.target
        if (previous == target && this.visible == visible) return
        if (previous?.sessionKey != target?.sessionKey || previous?.agentId != target?.agentId) clearChatLocked()
        this.target = target
        this.visible = visible
        publishLocked()
        previous?.sessionKey != target?.sessionKey || previous?.agentId != target?.agentId
      }
    scope.launch {
      declare()
      if (changed && target != null) refreshAccess()
    }
  }

  fun handleEvent(
    event: String,
    payloadJson: String,
  ) {
    when (event) {
      "presence" -> {
        val current = synchronized(lock) { connection } ?: return
        val update = decode { json.decodeFromString<PresenceUpdate>(payloadJson) } ?: return
        if (!applyPresence(current, update)) scope.launch { readPresence(current) }
      }

      "session.typing" -> {
        decode { json.decodeFromString<SessionTypingEvent>(payloadJson) }?.let(::applyTyping)
      }

      "session.sharing", "session.sharing.evidence" -> {
        scope.launch { refreshAccess() }
      }
    }
  }

  /** Reads who has access. Someone who may not see the list keeps what presence already shows. */
  suspend fun refreshAccess() {
    val (current, chat) = synchronized(lock) { (connection ?: return) to (target ?: return) }
    if (!current.lease.supportsMethod(MEMBERS)) return
    val result = attempt { json.decodeFromString<ChatSharing>(current.lease.request(MEMBERS, chat.params().toString())) } ?: return
    synchronized(lock) {
      if (connection !== current || target?.sessionKey != chat.sessionKey || target?.agentId != chat.agentId) return
      sharing = result
      publishLocked()
    }
  }

  /** Reports typing at most once a second, and once more when it stops. */
  fun setTyping(typing: Boolean) {
    val request =
      synchronized(lock) {
        val current = connection
        val chat = target
        val sessionId = chat?.sessionId
        if (current == null || sessionId == null || !current.lease.supportsMethod(TYPING)) {
          typingSentAtMs = null
          return
        }
        val sentAt = typingSentAtMs
        if (typing) {
          if (!visible || (sentAt != null && now() - sentAt < TYPING_RESEND_MS)) return
        } else if (sentAt == null) {
          return
        }
        typingSentAtMs = if (typing) now() else null
        current to
          buildJsonObject {
            put("sessionKey", JsonPrimitive(chat.sessionKey))
            put("agentId", JsonPrimitive(chat.agentId))
            put("sessionId", JsonPrimitive(sessionId))
            put("typing", JsonPrimitive(typing))
          }
      }
    // A dropped signal only makes the line disappear sooner.
    scope.launch { attempt { request.first.lease.request(TYPING, request.second.toString()) } }
  }

  private suspend fun declare() {
    declarations.withLock {
      val (current, key, agentId) =
        synchronized(lock) {
          val current = connection ?: return
          val chat = target?.takeIf { visible }
          Triple(current, chat?.sessionKey, chat?.agentId)
        }
      if (!current.lease.supportsMethod(VIEWERS)) return
      if (declaredOn === current && declaredKey == key) return
      if (declaredOn !== current && key == null) return
      val params =
        buildJsonObject {
          put("sessionKeys", JsonArray(listOfNotNull(key?.let(::JsonPrimitive))))
          if (key != null && !key.startsWith("agent:")) agentId?.let { put("agentId", JsonPrimitive(it)) }
        }
      if (attempt { current.lease.request(VIEWERS, params.toString()) } != null) {
        declaredOn = current
        declaredKey = key
      } else {
        declaredOn = null
      }
    }
  }

  private suspend fun readPresence(expected: Connection) {
    if (!expected.lease.supportsMethod(PRESENCE)) return
    val update =
      attempt {
        // Gateways that do not send changes answer with the plain list.
        val response = json.parseToJsonElement(expected.lease.request(PRESENCE, """{"snapshot":true}"""))
        if (response is JsonArray) PresenceUpdate(presence = response.map { it.jsonObject }) else json.decodeFromJsonElement(PresenceUpdate.serializer(), response)
      }
    if (update != null) applyPresence(expected, update)
  }

  /** False when an earlier change was missed, so the whole roster has to be read again. */
  private fun applyPresence(
    expected: Connection,
    update: PresenceUpdate,
  ): Boolean {
    synchronized(lock) {
      val known = presenceVersion
      if (connection !== expected || (known != null && update.version != null && update.version < known)) return true
      presenceRows =
        if (update.presence != null) {
          update.presence.withIndex().associate { (index, row) -> (update.keys.getOrNull(index) ?: index.toString()) to row }
        } else {
          if (update.version == known) return true
          if (known == null || update.base != known) return false
          val rows = presenceRows - update.remove.toSet() + update.upsert.map { it.key to JsonObject((it.presence ?: presenceRows[it.key].orEmpty()) - it.unset.toSet() + it.set) }
          update.order.mapNotNull { key -> rows[key]?.let { key to it } }.toMap()
        }
      presenceVersion = update.version
      roster =
        presenceRows.values
          .mapNotNull { row -> decode { json.decodeFromJsonElement(PresenceEntry.serializer(), row) } }
          .filter { it.reason != "disconnect" && it.user != null }
      publishLocked()
      return true
    }
  }

  private fun clearRosterLocked() {
    presenceRows = emptyMap()
    presenceVersion = null
    roster = emptyList()
  }

  private fun applyTyping(event: SessionTypingEvent) {
    synchronized(lock) {
      val current = connection ?: return
      val chat = target ?: return
      if (event.actor.id == viewerId || event.sessionId != chat.sessionId) return
      if (!reactionEventMatchesSession(chat.sessionKey, chat.agentId, event.sessionKey, event.agentId, current.routing)) return
      typists =
        if (event.typing) {
          val actor = event.actor
          val name = actor.label?.trim().orEmpty()
          val typist = Typist(actor.id, name.ifEmpty { actor.id }, now() + TYPING_SHOWN_MS)
          if (typists.any { it.id == typist.id }) typists.map { if (it.id == typist.id) typist else it } else typists + typist
        } else {
          typists.filterNot { it.id == event.actor.id }
        }
      scheduleTypistExpiryLocked()
      publishLocked()
    }
  }

  private fun scheduleTypistExpiryLocked() {
    typistExpiry?.cancel()
    val next = typists.minOfOrNull { it.retireAtMs } ?: return
    typistExpiry =
      scope.launch {
        delay((next - now()).coerceAtLeast(1))
        synchronized(lock) {
          typists = typists.filter { it.retireAtMs > now() }
          scheduleTypistExpiryLocked()
          publishLocked()
        }
      }
  }

  private fun clearChatLocked() {
    sharing = null
    typists = emptyList()
    typingSentAtMs = null
    typistExpiry?.cancel()
  }

  private fun publishLocked() {
    val current = connection
    val chat = target
    _state.value =
      if (current == null || chat == null) {
        // The last known list stays readable offline, but nobody is viewing or typing.
        ChatPeople(people = if (chat == null) emptyList() else _state.value.people.map { it.copy(viewing = false) })
      } else {
        ChatPeople(
          people = projectChatPeople(chat, viewerId, visible, roster, sharing, current.routing),
          live = true,
          typing = typists.map { it.name },
        )
      }
  }

  private fun ChatPeopleTarget.params() =
    buildJsonObject {
      put("sessionKey", JsonPrimitive(sessionKey))
      put("agentId", JsonPrimitive(agentId))
    }

  private inline fun <T> decode(block: () -> T): T? = runCatching(block).getOrNull()

  private suspend fun <T> attempt(block: suspend () -> T): T? =
    try {
      block()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }

  private companion object {
    const val PRESENCE = "system-presence"
    const val VIEWERS = "sessions.viewers.set"
    const val MEMBERS = "session.members.listEvidence"
    const val TYPING = "session.typing"

    // The Gateway accepts one signal a second from each person and keeps it for 2.5 seconds.
    const val TYPING_RESEND_MS = 1_000L
    const val TYPING_SHOWN_MS = 2_500L
  }
}

/** You first, then others viewing now, then the owner and members who are away. */
internal fun projectChatPeople(
  target: ChatPeopleTarget,
  viewerId: String?,
  visible: Boolean,
  roster: List<PresenceEntry>,
  sharing: ChatSharing?,
  routing: GatewaySessionRouting?,
): List<ChatPerson> {
  val names = LinkedHashMap<String, String>()

  fun add(
    id: String?,
    name: String?,
  ) {
    if (id.isNullOrBlank()) return
    val label = name?.trim()?.takeIf(String::isNotEmpty)
    if (label != null) names[id] = label else names.putIfAbsent(id, id)
  }
  val viewing = LinkedHashSet<String>()
  add(viewerId, null)
  if (visible) viewerId?.let(viewing::add)
  for (entry in roster) {
    // A shared credential does not identify one person, so only signed-in profiles are listed.
    val id = entry.user?.identity?.id ?: continue
    val here = entry.watchedSessions.any { reactionEventMatchesSession(target.sessionKey, target.agentId, it, sessionAgentId(it) ?: target.agentId, routing) }
    if (here || id == viewerId) add(id, entry.user.name ?: entry.user.email)
    if (here && id != viewerId) viewing += id
  }
  val access = HashMap<String, ChatAccess>()
  sharing?.let { current ->
    val labels = current.identities.associate { it.id to it.label }
    val levels = current.permissions.filter { it.invitation != "available" }.associate { it.identityId to it.level }
    current.owner?.let {
      add(it.id, it.label ?: labels[it.id])
      access[it.id] = ChatAccess.Owner
    }
    for (member in current.members) {
      add(member.identityId, labels[member.identityId])
      ChatAccess.fromWireValue(levels[member.identityId] ?: member.access)?.let { access.putIfAbsent(member.identityId, it) }
    }
  }
  val people = names.map { (id, name) -> ChatPerson(id, name, isYou = id == viewerId, viewing = id in viewing, access = access[id]) }
  return people.filter { it.viewing } + people.filterNot { it.viewing }
}

private fun sessionAgentId(key: String): String? = key.split(":", limit = 3).takeIf { it.size == 3 && it[0] == "agent" }?.get(1)
