package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

private const val PLUGIN_CHANGE_TIMEOUT_MS = 120_000L

/** The states the Gateway reports. An enabled provider that has not loaded yet is still enabled. */
enum class GatewayPluginStatus {
  Enabled,
  Disabled,
  NeedsSetup,
  Failed,
}

enum class GatewayPluginSource {
  BuiltIn,
  ClawHub,
  Installed,
}

data class GatewayPlugin(
  val id: String,
  val name: String,
  val description: String?,
  val packageName: String?,
  /** Identifies the same plugin in `plugins.catalog.get`. Older Gateways omit it. */
  val catalogId: String?,
  val version: String?,
  val source: GatewayPluginSource,
  val enabled: Boolean,
  val status: GatewayPluginStatus,
  val problem: String?,
  val isChannel: Boolean,
  /** The first category the plugin declares. */
  val category: String?,
)

data class GatewayPluginInventory(
  val plugins: List<GatewayPlugin>,
  /** False when the host manages its configuration outside OpenClaw, even for an admin. */
  val changesAllowed: Boolean,
)

/** Something a plugin adds for people. Plumbing contracts are left out. */
data class GatewayPluginFeature(
  val title: NativeText,
  val names: List<String>,
)

data class GatewayPluginListing(
  val id: String,
  val name: String?,
  val publisher: String?,
  val publisherHandle: String?,
  val official: Boolean,
  val installed: Boolean,
  /** The plugin this listing installs, once the Gateway has it. */
  val pluginId: String?,
  /** The release the Gateway selected for this listing. */
  val version: String?,
  /** Null when this Gateway does not offer the listing for installation from a client. */
  val install: GatewayPluginInstallSource?,
  val summary: String?,
  val websiteUrl: String?,
  val features: List<GatewayPluginFeature>,
  val category: String?,
)

sealed interface GatewayPluginInstallSource {
  data class ClawHub(
    val packageName: String,
  ) : GatewayPluginInstallSource

  data class Official(
    val pluginId: String,
  ) : GatewayPluginInstallSource
}

sealed interface GatewayPluginListingState {
  data object Loading : GatewayPluginListingState

  data object Failed : GatewayPluginListingState

  data class Loaded(
    val listing: GatewayPluginListing,
    /** The last refresh failed, so this is what the Gateway said before. */
    val stale: Boolean = false,
  ) : GatewayPluginListingState
}

/** A requested switch, from the write to the inventory that shows it. */
data class GatewayPluginChange(
  val enabled: Boolean,
  val stage: Stage,
) {
  sealed interface Stage {
    data object Saving : Stage

    /** Saved, but the inventory still shows the old state or could not be read. */
    data object Pending : Stage

    data object RestartRequired : Stage

    data class Failed(
      val message: String?,
    ) : Stage
  }
}

data class GatewayPluginsState(
  /** Null until this Gateway answers; an empty list means it has no plugins. */
  val inventory: GatewayPluginInventory? = null,
  val refreshing: Boolean = false,
  val refreshFailed: Boolean = false,
  val listings: Map<String, GatewayPluginListingState> = emptyMap(),
  val changes: Map<String, GatewayPluginChange> = emptyMap(),
)

/** One admitted Gateway connection. After it is replaced, it neither requests nor publishes. */
internal interface GatewayConnectionLease {
  suspend fun request(
    method: String,
    params: String,
    timeoutMs: Long = 15_000,
  ): String

  fun publish(update: () -> Unit): Boolean
}

/** Owns the plugin inventory of the connected Gateway and the changes requested from this phone. */
internal class GatewayPlugins(
  private val scope: () -> CoroutineScope,
  private val lease: () -> GatewayConnectionLease?,
  private val json: Json,
) {
  private val mutableState = MutableStateFlow(GatewayPluginsState())
  val state: StateFlow<GatewayPluginsState> = mutableState.asStateFlow()

  @Volatile private var newestRefresh: Any? = null

  fun reset() {
    newestRefresh = null
    mutableState.value = GatewayPluginsState()
  }

  fun refresh() {
    val connection = lease() ?: return
    scope().launch { readInventory(connection) }
  }

  fun loadListing(catalogId: String) {
    val connection = lease() ?: return
    var claimed = false
    connection.publish {
      mutableState.update { current ->
        claimed = current.listings[catalogId] != GatewayPluginListingState.Loading
        val keepsLoaded = current.listings[catalogId] is GatewayPluginListingState.Loaded
        if (claimed && !keepsLoaded) current.copy(listings = current.listings + (catalogId to GatewayPluginListingState.Loading)) else current
      }
    }
    if (claimed) scope().launch { readListing(connection, catalogId) }
  }

  fun setEnabled(
    pluginId: String,
    enabled: Boolean,
  ) {
    val connection = lease() ?: return
    var claimed = false
    connection.publish {
      mutableState.update { current ->
        claimed = current.changes[pluginId]?.stage != GatewayPluginChange.Stage.Saving
        if (claimed) current.copy(changes = current.changes + (pluginId to GatewayPluginChange(enabled, GatewayPluginChange.Stage.Saving))) else current
      }
    }
    if (claimed) scope().launch { writeEnabled(connection, pluginId, enabled) }
  }

  fun dismissChange(pluginId: String) {
    mutableState.update { current ->
      if (current.changes[pluginId]?.stage is GatewayPluginChange.Stage.Failed) current.copy(changes = current.changes - pluginId) else current
    }
  }

  private suspend fun readInventory(connection: GatewayConnectionLease): GatewayPluginInventory? {
    val ticket = Any()
    connection.publish {
      newestRefresh = ticket
      mutableState.update { it.copy(refreshing = true) }
    }
    val inventory =
      try {
        parsePluginInventory(connection.request("plugins.list", "{}"), json)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        null
      }
    connection.publish {
      if (newestRefresh === ticket) {
        mutableState.update { current ->
          current.copy(
            inventory = inventory ?: current.inventory,
            refreshing = false,
            refreshFailed = inventory == null,
            changes = if (inventory == null) current.changes else current.changes.filterNot { (id, change) -> change.isShownBy(inventory, id) },
          )
        }
      }
    }
    return inventory
  }

  private fun GatewayPluginChange.isShownBy(
    inventory: GatewayPluginInventory,
    pluginId: String,
  ): Boolean = stage == GatewayPluginChange.Stage.Pending && inventory.plugins.none { it.id == pluginId && it.enabled != enabled }

  private suspend fun readListing(
    connection: GatewayConnectionLease,
    catalogId: String,
  ) {
    val listing =
      try {
        parsePluginListing(connection.request("plugins.catalog.get", buildJsonObject { put("id", JsonPrimitive(catalogId)) }.toString()), catalogId, json)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        null
      }
    connection.publish {
      mutableState.update { current ->
        val known = current.listings[catalogId] as? GatewayPluginListingState.Loaded
        val next = listing?.let { GatewayPluginListingState.Loaded(it) } ?: known?.copy(stale = true) ?: GatewayPluginListingState.Failed
        current.copy(listings = current.listings + (catalogId to next))
      }
    }
  }

  private suspend fun writeEnabled(
    connection: GatewayConnectionLease,
    pluginId: String,
    enabled: Boolean,
  ) {
    fun publish(stage: GatewayPluginChange.Stage?) {
      connection.publish {
        mutableState.update { current ->
          current.copy(changes = if (stage == null) current.changes - pluginId else current.changes + (pluginId to GatewayPluginChange(enabled, stage)))
        }
      }
    }

    suspend fun isApplied(): Boolean = readInventory(connection)?.plugins?.any { it.id == pluginId && it.enabled == enabled } == true

    val params =
      buildJsonObject {
        put("pluginId", JsonPrimitive(pluginId))
        put("enabled", JsonPrimitive(enabled))
      }.toString()
    try {
      val receipt = json.parseToJsonElement(connection.request("plugins.setEnabled", params, PLUGIN_CHANGE_TIMEOUT_MS)).asObjectOrNull()
      val applied = isApplied()
      publish(
        when {
          !applied -> GatewayPluginChange.Stage.Pending
          receipt.boolean("restartRequired") -> GatewayPluginChange.Stage.RestartRequired
          else -> null
        },
      )
    } catch (err: CancellationException) {
      throw err
    } catch (_: GatewayRequestOutcomeUnknown) {
      publish(if (isApplied()) null else GatewayPluginChange.Stage.Failed(message = null))
    } catch (err: GatewayRequestRejected) {
      readInventory(connection)
      publish(
        GatewayPluginChange.Stage.Failed(
          err.gatewayError.message
            .trim()
            .takeIf(String::isNotEmpty),
        ),
      )
    } catch (_: Throwable) {
      publish(GatewayPluginChange.Stage.Failed(message = null))
    }
  }
}

internal fun parsePluginInventory(
  raw: String,
  json: Json,
): GatewayPluginInventory? {
  val root = json.parseToJsonElement(raw).asObjectOrNull() ?: return null
  val entries = root["plugins"].asArrayOrNull() ?: return null
  return GatewayPluginInventory(
    // The same reply also carries catalog offers. Only installed plugins belong to this Gateway.
    plugins = entries.mapObjects { entry -> if (entry.boolean("installed")) parsePlugin(entry) else null },
    changesAllowed = root.boolean("mutationAllowed"),
  )
}

private fun parsePlugin(entry: JsonObject): GatewayPlugin? {
  val id = entry.nonBlankString("id") ?: return null
  val enabled = entry.boolean("enabled")
  val state = entry.nonBlankString("state")
  val problem = (entry["runtime"] as? JsonObject).nonBlankString("error") ?: entry.nonBlankString("error")
  return GatewayPlugin(
    id = id,
    name = entry.nonBlankString("name") ?: id,
    description = entry.nonBlankString("description"),
    packageName = entry.nonBlankString("packageName"),
    catalogId = entry.nonBlankString("catalogId"),
    version = entry.nonBlankString("version"),
    source =
      when {
        entry.nonBlankString("origin") == "bundled" -> GatewayPluginSource.BuiltIn
        entry.nonBlankString("clawhubPackage") != null -> GatewayPluginSource.ClawHub
        else -> GatewayPluginSource.Installed
      },
    enabled = enabled,
    status =
      when {
        state == "error" || problem != null -> GatewayPluginStatus.Failed
        state == "needs-setup" -> GatewayPluginStatus.NeedsSetup
        enabled -> GatewayPluginStatus.Enabled
        else -> GatewayPluginStatus.Disabled
      },
    problem = problem,
    isChannel = entry["channelIds"].names().isNotEmpty(),
    category = entry["categories"].names().firstOrNull(),
  )
}

internal fun parsePluginListing(
  raw: String,
  catalogId: String,
  json: Json,
): GatewayPluginListing? {
  val root = json.parseToJsonElement(raw).asObjectOrNull()
  val entry = root?.get("plugin").asObjectOrNull()
  // A reply for another listing must never describe this plugin.
  if (entry.nonBlankString("id") != catalogId) return null
  val catalog = entry?.get("catalog").asObjectOrNull()
  val detail = root?.get("detail").asObjectOrNull()
  val author = detail?.get("author").asObjectOrNull()
  val local = entry?.get("local").asObjectOrNull()
  val official = catalog.boolean("official")
  val installed = local.boolean("installed")
  val handle = author.nonBlankString("handle") ?: catalog.nonBlankString("author")
  return GatewayPluginListing(
    id = catalogId,
    name = catalog.nonBlankString("name"),
    publisher = author.nonBlankString("displayName") ?: handle,
    publisherHandle = handle?.let { "@" + it.removePrefix("@") },
    official = official,
    installed = installed,
    pluginId = local.nonBlankString("pluginId"),
    version = detail?.get("selectedRelease").asObjectOrNull().nonBlankString("version"),
    // Only what the Gateway calls official and installable is offered; text in a reply never is.
    install = if (official && !installed && local.nonBlankString("action") == "install") pluginInstallSource(local, detail) else null,
    summary = catalog.nonBlankString("summary"),
    websiteUrl = listOf("documentationUrl", "repositoryUrl").firstNotNullOfOrNull { key -> detail.nonBlankString(key)?.takeIf { it.startsWith("https://") } },
    features = pluginFeatures(detail, pluginId = local.nonBlankString("pluginId")),
    category = catalog?.get("categories").names().firstOrNull(),
  )
}

private fun pluginInstallSource(
  local: JsonObject?,
  detail: JsonObject?,
): GatewayPluginInstallSource? {
  val install = local?.get("install").asObjectOrNull()
  val packageName = if (install == null) detail.nonBlankString("packageName") else install.nonBlankString("packageName")
  return when (install.nonBlankString("source")) {
    "official" -> install.nonBlankString("pluginId")?.let(GatewayPluginInstallSource::Official)
    "clawhub", null -> packageName?.let(GatewayPluginInstallSource::ClawHub)
    else -> null
  }
}

private val pluginFamilies =
  listOf(
    "speechProviders" to nativeText("Text to speech"),
    "realtimeTranscriptionProviders" to nativeText("Live transcription"),
    "realtimeVoiceProviders" to nativeText("Realtime voice"),
    "mediaUnderstandingProviders" to nativeText("Media understanding"),
    "imageGenerationProviders" to nativeText("Image generation"),
    "videoGenerationProviders" to nativeText("Video generation"),
    "musicGenerationProviders" to nativeText("Music generation"),
    "embeddingProviders" to nativeText("Embeddings"),
    "webSearchProviders" to nativeText("Web search"),
    "webFetchProviders" to nativeText("Web fetching"),
    "webContentExtractors" to nativeText("Web content extraction"),
    "documentExtractors" to nativeText("Document extraction"),
    "transcriptSourceProviders" to nativeText("Transcripts"),
    "migrationProviders" to nativeText("Migration"),
  )

private fun pluginFeatures(
  detail: JsonObject?,
  pluginId: String?,
): List<GatewayPluginFeature> {
  val contracts = detail?.get("contracts").asObjectOrNull()

  // A provider or channel named after its own plugin adds nothing to the title.
  fun distinct(values: List<String>) = values.filterNot { it == pluginId }
  return buildList {
    val providers = detail?.get("providers").names()
    if (providers.isNotEmpty()) add(GatewayPluginFeature(nativeText("Models"), distinct(providers)))
    val tools = contracts?.get("tools").names()
    if (tools.isNotEmpty()) add(GatewayPluginFeature(nativeText("Tools"), tools))
    val channels = detail?.get("channels").names()
    if (channels.isNotEmpty()) add(GatewayPluginFeature(nativeText("Chat channel"), distinct(channels)))
    pluginFamilies.forEach { (contract, title) ->
      if (contracts?.get(contract).names().isNotEmpty()) add(GatewayPluginFeature(title, emptyList()))
    }
    val skills = detail?.get("skills").asArrayOrNull().mapObjects { it.nonBlankString("name") }
    if (skills.isNotEmpty()) add(GatewayPluginFeature(nativeText("Skills"), skills))
    val servers = detail?.get("mcpServers").names()
    if (servers.isNotEmpty()) add(GatewayPluginFeature(nativeText("MCP servers"), servers))
  }
}

private fun JsonElement?.names(): List<String> = (this as? JsonArray)?.mapNotNull { it.asJsonStringOrNull()?.trim()?.takeIf(String::isNotEmpty) }.orEmpty()
