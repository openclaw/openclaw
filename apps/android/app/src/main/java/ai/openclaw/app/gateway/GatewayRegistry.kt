package ai.openclaw.app.gateway

import ai.openclaw.app.SecurePrefs
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Required
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Serializable
enum class GatewayRegistryEntryKind {
  @SerialName("manual")
  MANUAL,

  @SerialName("discovered")
  DISCOVERED,
}

@Serializable
data class GatewayRegistryEntry(
  val stableId: String,
  val kind: GatewayRegistryEntryKind,
  val name: String,
  val host: String? = null,
  val port: Int? = null,
  val tls: Boolean = true,
  val lastConnectedAtMs: Long = 0L,
  val contextPath: String = "",
  val localName: String? = null,
) {
  val displayName: String get() = localName ?: name

  val address: String
    get() {
      val host = host ?: return stableId
      val authority = if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
      val scheme = if (kind == GatewayRegistryEntryKind.MANUAL) "${if (tls) "wss" else "ws"}://" else ""
      return "$scheme$authority${port?.let { ":$it" }.orEmpty()}$contextPath"
    }
}

@Serializable
internal data class PersistedGatewayRegistry(
  @Required
  val version: Int = 1,
  val activeStableId: String? = null,
  val connectedStableIds: List<String>? = null,
  val entries: List<GatewayRegistryEntry> = emptyList(),
)

class GatewayRegistryStore(
  private val prefs: SecurePrefs,
) {
  companion object {
    internal const val STORAGE_KEY = "gateway.registry"
  }

  private val json =
    Json {
      ignoreUnknownKeys = true
      encodeDefaults = true
    }
  private val mutationLock = Any()
  private val initialRaw = prefs.getString(STORAGE_KEY)
  private val initialDecode = decode(initialRaw)
  private val initial = initialDecode.registry
  private val mutationsAllowed = initialRaw == null || initialDecode.canRewrite
  private val _entries = MutableStateFlow(initial.entries.sortedForStorage())
  val entries: StateFlow<List<GatewayRegistryEntry>> = _entries.asStateFlow()
  private val _activeStableId = MutableStateFlow(initial.activeStableId)
  val activeStableId: StateFlow<String?> = _activeStableId.asStateFlow()
  private val _connectedStableIds = MutableStateFlow(initial.connectedStableIds.orEmpty())
  val connectedStableIds: StateFlow<List<String>> = _connectedStableIds.asStateFlow()

  init {
    if (initialDecode.canRewrite && initialRaw != encodedRegistry()) persist()
  }

  fun upsert(entry: GatewayRegistryEntry): Unit =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized
      val stableId = entry.stableId.trim()
      require(stableId.isNotEmpty()) { "Gateway stable id cannot be empty" }
      val existing = _entries.value.firstOrNull { it.stableId == stableId }
      val normalized =
        entry.copy(
          stableId = stableId,
          name = entry.name.trim().ifEmpty { stableId },
          // Reconnect/discovery metadata never owns the user's local name.
          localName = existing?.localName,
          host = entry.host?.trim()?.takeIf { it.isNotEmpty() },
          contextPath = normalizeGatewayContextPath(entry.contextPath),
          lastConnectedAtMs =
            if (entry.lastConnectedAtMs == 0L) {
              existing?.lastConnectedAtMs ?: 0L
            } else {
              entry.lastConnectedAtMs
            },
        )
      _entries.value = (_entries.value.filterNot { it.stableId == stableId } + normalized).sortedForStorage()
      persist()
    }

  /**
   * Atomically replaces a gateway's connection config and migrates identity-derived state.
   * Host/port/contextPath changes alter the stable id, so active + connected ids must follow the
   * new id while the user's local name and last-connected timestamp are preserved. Returns false
   * when the old entry is gone or the durable commit fails.
   */
  fun replaceConfig(
    oldStableId: String,
    newEntry: GatewayRegistryEntry,
  ): Boolean =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized false
      val oldId = oldStableId.trim()
      val newId = newEntry.stableId.trim()
      require(newId.isNotEmpty()) { "Gateway stable id cannot be empty" }
      val existing = _entries.value.firstOrNull { it.stableId == oldId } ?: return@synchronized false
      val normalized =
        newEntry.copy(
          stableId = newId,
          name = newEntry.name.trim().ifEmpty { newId },
          // Reconnect/discovery metadata never owns the user's local name.
          localName = existing.localName,
          host = newEntry.host?.trim()?.takeIf { it.isNotEmpty() },
          contextPath = normalizeGatewayContextPath(newEntry.contextPath),
          lastConnectedAtMs =
            if (newEntry.lastConnectedAtMs == 0L) {
              existing.lastConnectedAtMs
            } else {
              newEntry.lastConnectedAtMs
            },
        )
      // Drop the old id and any entry already occupying the new id (merge on conflict).
      val nextEntries =
        (_entries.value.filterNot { it.stableId == oldId || it.stableId == newId } + normalized).sortedForStorage()
      val nextActive =
        (if (_activeStableId.value == oldId) newId else _activeStableId.value)
          ?.takeIf { id -> nextEntries.any { it.stableId == id } }
      val nextConnected =
        _connectedStableIds.value
          .map { if (it == oldId) newId else it }
          .distinct()
      if (!prefs.putStringSynchronously(STORAGE_KEY, encodedRegistry(nextEntries, nextActive, nextConnected))) {
        return@synchronized false
      }
      // Publish only after the durable commit.
      _entries.value = nextEntries
      _activeStableId.value = nextActive
      _connectedStableIds.value = nextConnected
      true
    }

  fun rename(
    stableId: String,
    name: String,
  ): Boolean =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized false
      val existing = _entries.value.firstOrNull { it.stableId == stableId } ?: return@synchronized false
      val renamed = existing.copy(localName = name.trim().takeIf { it.isNotEmpty() })
      val nextEntries = _entries.value.map { if (it.stableId == stableId) renamed else it }.sortedForStorage()
      if (!prefs.commitSecureStrings(mapOf(STORAGE_KEY to encodedRegistry(entries = nextEntries)))) return@synchronized false
      _entries.value = nextEntries
      true
    }

  fun setActive(stableId: String?): Unit =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized
      val normalized = stableId?.trim()?.takeIf { it.isNotEmpty() }
      require(normalized == null || _entries.value.any { it.stableId == normalized }) {
        "Active gateway must exist in the registry"
      }
      _activeStableId.value = normalized
      persist()
    }

  fun setConnectionEnabled(
    stableId: String,
    enabled: Boolean,
  ): Unit =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized
      val normalized = stableId.trim()
      require(_entries.value.any { it.stableId == normalized }) {
        "Connected gateway must exist in the registry"
      }
      _connectedStableIds.value =
        if (enabled) {
          (_connectedStableIds.value + normalized).distinct()
        } else {
          _connectedStableIds.value.filterNot { it == normalized }
        }
      persist()
    }

  fun markConnected(
    stableId: String,
    atMs: Long,
  ): Unit =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized
      val existing = _entries.value.firstOrNull { it.stableId == stableId } ?: return
      // Background reconnection is earned by a completed connection, not by selection: a target
      // that only failed setup must not keep reconnecting after the user moves to another gateway.
      if (stableId !in _connectedStableIds.value) {
        _connectedStableIds.value = _connectedStableIds.value + stableId
      }
      upsert(existing.copy(lastConnectedAtMs = atMs))
    }

  fun remove(stableId: String): Boolean =
    synchronized(mutationLock) {
      if (!mutationsAllowed) return@synchronized false
      val normalized = stableId.trim()
      val nextEntries = _entries.value.filterNot { it.stableId == normalized }
      val nextActiveStableId = _activeStableId.value?.takeUnless { it == normalized }
      val nextConnectedStableIds = _connectedStableIds.value.filterNot { it == normalized }
      if (!prefs.putStringSynchronously(STORAGE_KEY, encodedRegistry(nextEntries, nextActiveStableId, nextConnectedStableIds))) return@synchronized false

      // Publish only after the durable commit.
      _entries.value = nextEntries
      _activeStableId.value = nextActiveStableId
      _connectedStableIds.value = nextConnectedStableIds
      true
    }

  fun activeEntry(): GatewayRegistryEntry? =
    synchronized(mutationLock) {
      val activeId = _activeStableId.value ?: return@synchronized null
      _entries.value.firstOrNull { it.stableId == activeId }
    }

  internal fun storedActiveStableId(): String? = decode(prefs.getString(STORAGE_KEY)).registry.activeStableId

  private fun persist() {
    if (!mutationsAllowed) return
    prefs.putString(STORAGE_KEY, encodedRegistry())
  }

  private fun encodedRegistry(
    entries: List<GatewayRegistryEntry> = _entries.value,
    activeStableId: String? = _activeStableId.value,
    connectedStableIds: List<String> = _connectedStableIds.value,
  ): String =
    json.encodeToString(
      PersistedGatewayRegistry(
        activeStableId = activeStableId,
        connectedStableIds =
          connectedStableIds
            .distinct()
            .filter { connectedId -> entries.any { it.stableId == connectedId } },
        entries = entries.sortedForStorage(),
      ),
    )

  private data class DecodedRegistry(
    val registry: PersistedGatewayRegistry,
    val canRewrite: Boolean,
  )

  private fun decode(rawValue: String?): DecodedRegistry {
    val raw = rawValue ?: return DecodedRegistry(PersistedGatewayRegistry(), canRewrite = false)
    val decoded =
      runCatching { json.decodeFromString<PersistedGatewayRegistry>(raw) }
        .getOrNull()
        ?.takeIf { it.version in 1..2 }
        ?: return DecodedRegistry(PersistedGatewayRegistry(), canRewrite = false)
    val entries = decoded.entries.sortedForStorage()
    val active = decoded.activeStableId?.takeIf { activeId -> entries.any { it.stableId == activeId } }
    val connected =
      (decoded.connectedStableIds ?: if (decoded.version == 1) listOfNotNull(active) else emptyList())
        .distinct()
        .filter { connectedId -> entries.any { it.stableId == connectedId } }
    return DecodedRegistry(
      registry =
        PersistedGatewayRegistry(
          version = 1,
          activeStableId = active,
          connectedStableIds = connected,
          entries = entries,
        ),
      canRewrite = true,
    )
  }
}

internal fun List<GatewayRegistryEntry>.sortedForStorage(): List<GatewayRegistryEntry> = sortedWith(compareBy<GatewayRegistryEntry>({ it.displayName.lowercase() }, { it.stableId }))
