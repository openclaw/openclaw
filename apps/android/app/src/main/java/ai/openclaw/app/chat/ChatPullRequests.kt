package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewaySessionRouting
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.net.URI

@Serializable
internal data class ChatPullRequestAuthor(
  val login: String,
)

@Serializable
internal data class ChatPullRequestChecks(
  val state: String,
  val passed: Int = 0,
  val failed: Int = 0,
  val skipped: Int = 0,
  val running: Int = 0,
)

@Serializable
internal data class ChatPullRequest(
  val number: Int,
  val owner: String,
  val repo: String,
  val branch: String = "",
  val title: String = "",
  val url: String,
  val state: String,
  val additions: Int? = null,
  val deletions: Int? = null,
  val changedFiles: Int? = null,
  val checks: ChatPullRequestChecks? = null,
  val author: ChatPullRequestAuthor? = null,
) {
  val repository: String get() = "$owner/$repo"
  val numberLabel: String get() = "#$number"

  /** Two repositories can use the same number, so it never identifies a pull request alone. */
  val reference: String get() = repository + numberLabel
}

/** A pull request this chat opened. GitHub's own facts are absent when it did not answer. */
@Serializable
private data class ChatOpenedPullRequest(
  val number: Int,
  val owner: String,
  val repo: String,
  val branch: String = "",
  val title: String = "",
  val url: String,
  val pullRequest: ChatPullRequest? = null,
) {
  fun linked(): ChatPullRequest = pullRequest ?: ChatPullRequest(number, owner, repo, branch, title, url, state = "")
}

@Serializable
private data class ChatPullRequestSnapshot(
  val pullRequests: List<ChatPullRequest> = emptyList(),
  val taskPullRequests: List<ChatOpenedPullRequest> = emptyList(),
  val branchRead: Boolean = true,
  val status: String? = null,
  val discardPrevious: Boolean = false,
) {
  /** An unread branch, a rate limit or an outage reports nothing new; it does not unlink what was already [known]. */
  fun linked(known: List<ChatPullRequest>): List<ChatPullRequest> {
    val kept = if (pullRequests.isEmpty() && !discardPrevious && (!branchRead || status != "ready")) known else emptyList()
    val linked = LinkedHashMap<String, ChatPullRequest>()
    for (next in kept + taskPullRequests.map { it.linked() } + pullRequests) {
      val key = next.reference.lowercase()
      if (next.state.isNotEmpty() || key !in linked) linked[key] = next
    }
    return linked.values.sortedBy { pullRequestStates.indexOf(it.state) }
  }
}

/** Open work first. An empty state means GitHub has not confirmed one. */
private val pullRequestStates = listOf("open", "draft", "", "merged", "closed")

@Serializable
private data class ChatPullRequestsChanged(
  val sessions: Map<String, ChatPullRequestSnapshot>,
)

internal data class ChatPullRequestFeed(
  val owner: ChatComposerOwner? = null,
  val readerRevision: Long = 0,
  val items: List<ChatPullRequest> = emptyList(),
) {
  fun forChat(chat: ChatComposerOwner): List<ChatPullRequest> = if (owner == chat) items else emptyList()
}

/** The pull requests linked to the chat on screen. The Gateway sends them again whenever they change. */
internal class ChatPullRequests(
  private val scope: CoroutineScope,
  private val json: Json,
) {
  private class Connection(
    val lease: GatewaySession.RequestLease,
    val routing: GatewaySessionRouting?,
  )

  private val lock = Any()
  private val subscriptions = Mutex()
  private var connection: Connection? = null

  // Guarded by subscriptions.
  private var subscribedOn: Connection? = null
  private var subscribedKey: String? = null
  private val _state = MutableStateFlow(ChatPullRequestFeed())
  val state: StateFlow<ChatPullRequestFeed> = _state.asStateFlow()

  private fun resetReader(owner: ChatComposerOwner? = _state.value.owner) {
    _state.value = ChatPullRequestFeed(owner, _state.value.readerRevision + 1)
  }

  fun connect(
    lease: GatewaySession.RequestLease,
    routing: GatewaySessionRouting?,
  ) {
    synchronized(lock) {
      connection = Connection(lease, routing).takeIf { lease.supportsMethod(SUBSCRIBE) }
      resetReader(_state.value.owner?.takeIf { it.gatewayStableId == lease.endpointStableId })
    }
    scope.launch { subscribe() }
  }

  fun disconnect() {
    synchronized(lock) {
      connection = null
      resetReader()
    }
  }

  fun show(owner: ChatComposerOwner?) {
    synchronized(lock) {
      if (_state.value.owner == owner) return
      resetReader(owner)
    }
    scope.launch { subscribe() }
  }

  fun handleEvent(
    event: String,
    payloadJson: String,
  ) {
    if (event == "sessions.changed") {
      val change = runCatching { json.parseToJsonElement(payloadJson) as? JsonObject }.getOrNull() ?: return
      if (change["reason"] == JsonPrimitive("profile-identity")) {
        synchronized(lock) { resetReader() }
        scope.launch { subscribe(refresh = true) }
      }
      return
    }
    if (event != CHANGED) return
    val sessions = runCatching { json.decodeFromString<ChatPullRequestsChanged>(payloadJson) }.getOrNull()?.sessions ?: return
    synchronized(lock) {
      val owner = _state.value.owner ?: return
      val current = connection ?: return
      if (owner.gatewayStableId != current.lease.endpointStableId || !current.lease.isCurrent()) return
      val snapshot =
        sessions.entries
          .firstOrNull {
            reactionEventMatchesSession(owner.sessionKey, owner.agentId, it.key, it.key.agentId() ?: owner.agentId, current.routing)
          }?.value ?: return
      _state.value = _state.value.copy(items = snapshot.linked(_state.value.items))
    }
  }

  private suspend fun subscribe(refresh: Boolean = false) {
    subscriptions.withLock {
      val (current, key) =
        synchronized(lock) {
          val current = connection ?: return
          val owner = _state.value.owner
          current to owner?.takeIf { it.gatewayStableId == current.lease.endpointStableId }?.sessionKey
        }
      if (!refresh && subscribedOn === current && subscribedKey == key) return
      if (subscribedOn !== current && key == null) return
      val params = buildJsonObject { put("sessionKeys", JsonArray(listOfNotNull(key?.let(::JsonPrimitive)))) }
      try {
        current.lease.request(SUBSCRIBE, params.toString())
        subscribedOn = current
        subscribedKey = key
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // Linked pull requests are optional; the next chat or connection asks again.
        subscribedOn = null
      }
    }
  }

  private fun String.agentId(): String? = split(":", limit = 3).takeIf { it.size == 3 && it[0] == "agent" }?.get(1)

  private companion object {
    const val SUBSCRIBE = "controlUi.sessionPullRequests.subscribe"
    const val CHANGED = "controlUi.sessionPullRequests.changed"
  }
}

@Serializable
internal data class ChatPullRequestCheck(
  val name: String,
  val state: String,
)

@Serializable
private data class ChatPullRequestCheckList(
  val state: String? = null,
  val items: List<ChatPullRequestCheck> = emptyList(),
)

@Serializable
private data class ChatPullRequestFile(
  val path: String,
  val status: String,
  val additions: Int = 0,
  val deletions: Int = 0,
  val previousPath: String? = null,
  val patch: String? = null,
  val patchTruncated: Boolean = false,
)

@Serializable
private data class ChatPullRequestDocument(
  val url: String,
  val createdAt: String? = null,
  val checks: ChatPullRequestCheckList? = null,
  val files: List<ChatPullRequestFile> = emptyList(),
  val filesTruncated: Boolean = false,
)

internal data class ChatPullRequestFiles(
  val files: List<SessionDiffFile>,
  val truncated: Boolean,
)

/** Reads one pull request from GitHub through the Gateway. Local workspace changes are never mixed in. */
internal class ChatPullRequestReader(
  private val lease: GatewaySession.RequestLease,
  private val json: Json,
  private val sessionKey: String,
) {
  val isAvailable: Boolean get() = lease.supportsMethod("github.detail") || lease.supportsMethod("github.sessionDetail")

  suspend fun createdAt(url: String): String? = read(url, "overview").createdAt

  /** Null when GitHub could not report them, which is not the same as having none. */
  suspend fun checks(url: String): List<ChatPullRequestCheck>? {
    val checks = read(url, "checks").checks
    return if (checks == null || (checks.items.isEmpty() && checks.state == "unavailable")) null else checks.items
  }

  suspend fun files(url: String): ChatPullRequestFiles {
    val document = read(url, "files")
    return ChatPullRequestFiles(
      files =
        document.files.map { file ->
          SessionDiffFile(
            path = file.path,
            status = file.status,
            additions = file.additions,
            deletions = file.deletions,
            oldPath = file.previousPath,
            binary = file.patch == null && file.additions + file.deletions == 0 && file.status == "modified",
            patch = file.patch,
            truncated = file.patch != null && file.patchTruncated,
          )
        },
      truncated = document.filesTruncated,
    )
  }

  private suspend fun read(
    url: String,
    section: String,
  ): ChatPullRequestDocument {
    val enterprise = !URI(url).host.equals("github.com", ignoreCase = true)
    val params =
      buildJsonObject {
        put("url", JsonPrimitive(url))
        put("section", JsonPrimitive(section))
        if (enterprise) put("sessionKey", JsonPrimitive(sessionKey))
      }
    val document = json.decodeFromString<ChatPullRequestDocument>(lease.request(if (enterprise) "github.sessionDetail" else "github.detail", params.toString(), timeoutMs = 30_000))
    check(document.url.equals(url, ignoreCase = true)) { "The Gateway returned a different pull request." }
    return document
  }
}
