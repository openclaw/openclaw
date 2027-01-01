package ai.openclaw.app.ui

import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.ProviderBrandIcon
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

@Composable
internal fun ConfiguredModelsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val catalog by viewModel.providerModelCatalog.collectAsState()
  val refreshing by viewModel.providerModelCatalogRefreshing.collectAsState()
  val errorText by viewModel.providerModelCatalogErrorText.collectAsState()
  var query by rememberSaveable { mutableStateOf("") }
  var expanded by rememberSaveable { mutableStateOf(emptyList<String>()) }
  val entries = remember(catalog) { configuredModelEntries(catalog) }
  val matches = remember(entries, query) { entries.filter { it.matches(query) } }
  val refresh = { viewModel.refreshProviderModels(refresh = true) }

  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      ClawTopBar(
        title = nativeString("Configured models"),
        onNavigate = onBack,
        actions = { CatalogRefreshButton(nativeString("Refresh models"), enabled = isConnected && !refreshing, onClick = refresh) },
      )
      CatalogWidth(modifier = Modifier.weight(1f).widthIn(max = 696.dp).fillMaxWidth()) {
        LazyColumn(
          modifier = Modifier.fillMaxSize(),
          contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
        ) {
          when {
            !isConnected -> {
              item { CatalogColumn(Modifier) { CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, onOpenConnection = { onOpenRoute(SettingsRoute.Gateway) }) } }
            }

            entries.isEmpty() && errorText != null -> {
              item { CatalogColumn(Modifier) { CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load models"), nativeString("Try again"), onAction = refresh) } }
            }

            entries.isEmpty() && refreshing -> {
              item { CatalogColumn(Modifier) { CatalogBlank(icon = null, title = nativeString("Loading models")) } }
            }

            entries.isEmpty() -> {
              item { CatalogColumn(Modifier) { CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No configured models"), nativeString("Refresh"), onAction = refresh) } }
            }

            else -> {
              errorText?.let { message ->
                item(key = "refresh-failed") {
                  ClawStatusStrip(
                    text = message,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
                    actionLabel = nativeString("Retry"),
                    onAction = refresh,
                  )
                }
              }
              item(key = "search") {
                CatalogColumn(Modifier) {
                  CatalogSearchField(query, { query = it }, nativeString("Search models"))
                  if (matches.isEmpty()) {
                    CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_search_off), nativeString("No models found"), nativeString("Clear search"), onAction = { query = "" })
                  }
                }
              }
              items(matches, key = { it.key }) { entry ->
                ConfiguredModelRow(
                  entry = entry,
                  expanded = entry.key in expanded,
                  onToggle = { expanded = if (entry.key in expanded) expanded - entry.key else expanded + entry.key },
                )
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ConfiguredModelRow(
  entry: ConfiguredModelEntry,
  expanded: Boolean,
  onToggle: () -> Unit,
) {
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  CatalogRow(
    title = entry.model.name,
    modifier = Modifier.semantics { stateDescription = state },
    detail = entry.detail,
    leading = { ProviderBrandIcon(entry.model.provider, size = 24.dp) },
    trailing = {
      Icon(
        ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
        contentDescription = null,
        modifier = Modifier.size(20.dp),
        tint = ClawTheme.colors.textMuted,
      )
    },
    onClick = onToggle,
  )
  if (expanded) CatalogFacts(entry.facts, nested = true)
}

internal class ConfiguredModelEntry(
  val key: String,
  val model: GatewayModelSummary,
  showRuntime: Boolean,
) {
  val detail: String =
    listOfNotNull(
      providerDisplayName(model.provider),
      model.runtimeName.takeIf { showRuntime },
      model.available
        .toProviderAvailability()
        .modelLabel
        .resolveNativeText(),
    ).joinToString(" · ")

  val facts: List<Pair<String, String>> =
    buildList {
      add(nativeString("Model ID") to model.id)
      model.contextTokens?.let { add(nativeString("Context") to nativeString("\$count tokens", compactTokenCount(it))) }
      add(nativeString("Input") to modelInputs(model))
      if (model.supportsReasoning) add(nativeString("Reasoning") to nativeString("Supported"))
    }

  fun matches(query: String): Boolean {
    val words = query.trim().split(' ').filter(String::isNotEmpty)
    val text = listOfNotNull(model.name, model.id, providerDisplayName(model.provider), model.runtimeName, modelInputs(model)).joinToString(" ")
    return words.all { text.contains(it, ignoreCase = true) }
  }
}

internal fun configuredModelEntries(models: List<GatewayModelSummary>): List<ConfiguredModelEntry> {
  val routes = models.groupingBy { it.provider to it.name }.eachCount()
  val seen = mutableMapOf<String, Int>()
  return providerRows(emptyList(), models).flatMap { it.models }.map { model ->
    val route = listOfNotNull(model.providerQualifiedRef(), model.runtimeName).joinToString("@")
    val copy = seen.merge(route, 1, Int::plus)
    ConfiguredModelEntry("$route#$copy", model, showRuntime = routes.getValue(model.provider to model.name) > 1)
  }
}

private fun Boolean?.toProviderAvailability(): ProviderAvailability =
  when (this) {
    true -> ProviderAvailability.Available
    false -> ProviderAvailability.Unavailable
    null -> ProviderAvailability.Unknown
  }

internal fun modelInputs(model: GatewayModelSummary): String =
  listOfNotNull(
    nativeString("Text"),
    nativeString("images").takeIf { model.supportsVision },
    nativeString("audio").takeIf { model.supportsAudio },
    nativeString("video").takeIf { model.supportsVideo },
    nativeString("documents").takeIf { model.supportsDocuments },
  ).joinToString(", ")

internal fun compactTokenCount(tokens: Long): String =
  when {
    tokens >= 1_000_000 -> compactUnits(tokens, 1_000_000) + "M"
    tokens >= 1_000 -> compactUnits(tokens, 1_000) + "K"
    else -> tokens.toString()
  }

private fun compactUnits(
  tokens: Long,
  unit: Long,
): String {
  val tenths = tokens * 10 / unit
  return if (tenths % 10 == 0L || tenths >= 1_000) (tenths / 10).toString() else "${tenths / 10}.${tenths % 10}"
}
