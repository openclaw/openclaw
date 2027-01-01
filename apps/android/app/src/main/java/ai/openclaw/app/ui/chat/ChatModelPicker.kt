package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.providerQualifiedRef
import java.util.Locale

internal class ChatModelSearch(
  private val models: List<GatewayModelSummary>,
) {
  private class Entry(
    val model: GatewayModelSummary,
  ) {
    val ref = model.providerQualifiedRef()
    val fields = listOf(model.name, model.id, ref, model.provider, providerDisplayName(model.provider)).map(::normalizeModelSearch)
    val words = fields.flatMap { it.split(' ') }.filter { it.isNotEmpty() }.distinct()
  }

  private data class Match(
    val entry: Entry,
    val tier: Int,
    val cost: Int,
  )

  private val entries by lazy {
    synchronized(indexCacheLock) {
      cachedIndex?.takeIf { it.first === models }?.second
        ?: models.map(::Entry).also {
          indexBuildCount++
          cachedIndex = models to it
        }
    }
  }

  fun prewarmIndex() {
    entries
  }

  companion object {
    private val indexCacheLock = Any()

    @Volatile
    private var cachedIndex: Pair<List<GatewayModelSummary>, List<Entry>>? = null

    @Volatile
    internal var indexBuildCount = 0
      private set
  }

  fun search(query: String): List<GatewayModelSummary> {
    if (query.isBlank()) return models
    val normalized = normalizeModelSearch(query)
    if (normalized.isEmpty()) return emptyList()
    val terms = normalized.split(' ').distinct()
    return entries
      .mapNotNull { entry ->
        if (normalized in entry.fields) return@mapNotNull Match(entry, 0, 0)
        var fuzzyTerms = 0
        var cost = 0
        for (term in terms) {
          when {
            term in entry.words -> Unit
            entry.words.any { it.startsWith(term) } -> cost += 1
            entry.words.any { it.contains(term) } -> cost += 2
            term.length >= 4 && term.all(Char::isLetter) && entry.words.any { oneModelSearchTypo(term, it) } -> fuzzyTerms += 1
            else -> return@mapNotNull null
          }
        }
        Match(entry, if (fuzzyTerms == 0) 1 else 2, fuzzyTerms * terms.size * 2 + cost)
      }.sortedWith(compareBy<Match>({ it.tier }, { it.cost }, { it.entry.fields.first() }, { it.entry.ref }))
      .map { it.entry.model }
  }
}

private val modelSearchSeparators = Regex("[^\\p{L}\\p{N}.]+")

private fun normalizeModelSearch(value: String): String = value.lowercase(Locale.ROOT).replace(modelSearchSeparators, " ").trim()

// One edit or adjacent transposition; short terms and version numbers stay literal.
private fun oneModelSearchTypo(
  query: String,
  word: String,
): Boolean {
  if (kotlin.math.abs(query.length - word.length) > 1 || !word.all(Char::isLetter)) return false
  val commonLength = minOf(query.length, word.length)
  var index = 0
  while (index < commonLength && query[index] == word[index]) index++
  if (index == commonLength) return true
  return when {
    query.length > word.length -> {
      query.regionMatches(index + 1, word, index, word.length - index)
    }

    query.length < word.length -> {
      query.regionMatches(index, word, index + 1, query.length - index)
    }

    query.regionMatches(index + 1, word, index + 1, query.length - index - 1) -> {
      true
    }

    else -> {
      index + 1 < commonLength && query[index] == word[index + 1] && query[index + 1] == word[index] &&
        query.regionMatches(index + 2, word, index + 2, query.length - index - 2)
    }
  }
}

internal enum class ChatModelPickerAction {
  Select,
  OpenProviders,
  Disabled,
}

internal fun thinkingSupportedForSelection(
  selectedModelRef: String?,
  catalog: List<GatewayModelSummary>,
): Boolean {
  val selected = selectedModelRef ?: return false
  return catalog.firstOrNull { it.providerQualifiedRef() == selected }?.thinkingLevels?.any { it.id != "off" } == true
}

internal fun fastModeRequestSupportedForSelection(
  selectedModelRef: String?,
  sessionModelProvider: String?,
  catalog: List<GatewayModelSummary>,
): Boolean {
  val selected = selectedModelRef?.trim() ?: return false
  val qualified = catalog.filter { it.providerQualifiedRef().equals(selected, ignoreCase = true) }
  val matches =
    qualified.ifEmpty {
      catalog.filter { it.id == selected && it.provider == sessionModelProvider }
    }
  return matches.isNotEmpty() && matches.all { it.supportsFastMode == true }
}

internal fun fastModeSupportedForSelection(
  requestSupported: Boolean,
  hasConfiguredFastModeOverride: Boolean,
): Boolean = requestSupported || hasConfiguredFastModeOverride

internal fun chatModelPickerAction(model: GatewayModelSummary): ChatModelPickerAction =
  when {
    model.manualSelectionAllowed == false -> ChatModelPickerAction.Disabled

    model.available != false -> ChatModelPickerAction.Select

    model.unavailableReason == GatewayModelUnavailableReason.MissingAuth ||
      model.unavailableReason == GatewayModelUnavailableReason.AuthFailed -> ChatModelPickerAction.OpenProviders

    else -> ChatModelPickerAction.Disabled
  }

internal fun chatModelUnavailableText(reason: GatewayModelUnavailableReason?): NativeText? =
  when (reason) {
    GatewayModelUnavailableReason.MissingAuth,
    GatewayModelUnavailableReason.AuthFailed,
    -> nativeText("Authentication needed")

    else -> null
  }

internal fun chatModelPickerChoices(
  catalog: List<GatewayModelSummary>,
  favorites: List<String>,
  recents: List<String>,
): List<GatewayModelSummary> {
  val choices = catalog.filter { it.manualSelectionAllowed != false }
  val modelsByRef = choices.associateBy { it.providerQualifiedRef() }
  return ((favorites + recents).mapNotNull(modelsByRef::get) + choices).distinctBy { it.providerQualifiedRef() }
}

internal class ChatModelPickerSearch(
  private val catalog: List<GatewayModelSummary>,
) {
  private val search = ChatModelSearch(catalog.filter { it.manualSelectionAllowed != false })

  fun prewarmIndex() {
    search.prewarmIndex()
  }

  fun search(query: String): List<GatewayModelSummary> = search.search(query)

  fun blankChoices(
    favorites: List<String>,
    recents: List<String>,
  ): List<GatewayModelSummary> = chatModelPickerChoices(catalog, favorites, recents)
}

internal fun chatModelPickerMatchingModels(
  query: String,
  blankModels: List<GatewayModelSummary>,
  typedResults: Pair<String, List<GatewayModelSummary>>?,
): List<GatewayModelSummary> =
  if (query.isBlank()) {
    blankModels
  } else {
    typedResults?.takeIf { it.first == query }?.second ?: emptyList()
  }

internal fun chatModelPickerShowsNoMatches(
  query: String,
  typedResults: Pair<String, List<GatewayModelSummary>>?,
): Boolean = query.isNotBlank() && typedResults?.first == query && typedResults.second.isEmpty()

internal fun chatModelPickerProviderGroups(
  models: List<GatewayModelSummary>,
  blankQuery: Boolean,
  defaultProvider: String?,
): List<Pair<String, List<GatewayModelSummary>>> =
  models
    .groupBy { it.provider }
    .entries
    .sortedBy { if (blankQuery && it.key == defaultProvider) 0 else 1 }
    .map { it.key to it.value }

internal fun chatModelPickerExpandedEntries(
  entries: List<GatewayModelSummary>,
  blankQuery: Boolean,
  defaultModelRef: String?,
): List<GatewayModelSummary> {
  if (!blankQuery || defaultModelRef == null) return entries
  val default = entries.firstOrNull { it.providerQualifiedRef() == defaultModelRef } ?: return entries
  return listOf(default) + entries.filter { it !== default }
}
