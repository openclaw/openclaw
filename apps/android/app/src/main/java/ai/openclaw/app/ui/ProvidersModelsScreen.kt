package ai.openclaw.app.ui

import ai.openclaw.app.GatewayModelProviderSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.GatewayProviderAccess
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.ProviderBrandIcon
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

private enum class ProvidersPage { Overview, Models }

@Composable
internal fun ProvidersModelsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit = {},
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  onNavigate: () -> Unit = onBack,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  var page by rememberSaveable { mutableStateOf(ProvidersPage.Overview) }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshProviderModels() }
  BackHandler(enabled = page != ProvidersPage.Overview) { page = ProvidersPage.Overview }

  when (page) {
    ProvidersPage.Overview -> {
      ProvidersOverview(viewModel, navigation, onNavigate, onOpenRoute, onOpenModels = { page = ProvidersPage.Models })
    }

    ProvidersPage.Models -> {
      ConfiguredModelsScreen(viewModel, onBack = { page = ProvidersPage.Overview }, onOpenRoute = onOpenRoute)
    }
  }
}

@Composable
private fun ProvidersOverview(
  viewModel: MainViewModel,
  navigation: ClawTopBarNavigation?,
  onNavigate: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
  onOpenModels: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val models by viewModel.providerModelCatalog.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val refreshing by viewModel.providerModelCatalogRefreshing.collectAsState()
  val errorText by viewModel.providerModelCatalogErrorText.collectAsState()
  val rows = providerRows(providers = providers, models = models)
  val refresh = { viewModel.refreshProviderModels(refresh = true) }

  CatalogPage(
    title = nativeString("Providers & Models"),
    onNavigate = onNavigate,
    navigation = navigation,
    actions = { CatalogRefreshButton(nativeString("Refresh providers"), enabled = isConnected && !refreshing, onClick = refresh) },
  ) {
    when {
      !isConnected -> CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, onOpenConnection = { onOpenRoute(SettingsRoute.Gateway) })
      rows.isEmpty() && errorText != null -> CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load providers"), nativeString("Try again"), onAction = refresh)
      rows.isEmpty() && refreshing -> CatalogBlank(icon = null, title = nativeString("Loading providers"))
      rows.isEmpty() -> CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No configured providers"), nativeString("Refresh"), onAction = refresh)
      else -> ProvidersList(rows, models.size, gatewayName, errorText, refresh, onOpenModels)
    }
  }
}

@Composable
private fun ProvidersList(
  rows: List<ProviderRow>,
  modelCount: Int,
  gatewayName: String,
  errorText: String?,
  onRetry: () -> Unit,
  onOpenModels: () -> Unit,
) {
  var filter by rememberSaveable { mutableStateOf<ProviderReadiness?>(null) }
  val states = ProviderReadiness.entries.filter { state -> rows.any { it.readiness == state } }
  val activeFilter = filter?.takeIf { it in states && states.size > 1 }

  errorText?.let {
    ClawStatusStrip(
      text = it,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
      actionLabel = nativeString("Retry"),
      onAction = onRetry,
    )
  }
  if (states.size > 1) {
    CatalogFilters {
      ClawPill(nativeString("All"), selected = activeFilter == null, onClick = { filter = null })
      states.forEach { state ->
        val label = nativeString("\$state \$count", state.label.resolveNativeText(), rows.count { it.readiness == state })
        ClawPill(label, selected = activeFilter == state, onClick = { filter = state })
      }
    }
  }
  rows.filter { activeFilter == null || it.readiness == activeFilter }.forEach { row ->
    ClawRow(
      title = row.name,
      detail = nativeString("\$access · \$state", providerAccessText(row), row.readiness.label.resolveNativeText()),
      emphasized = true,
      detailSpacing = 2.dp,
      leading = { ProviderBrandIcon(row.id, size = 24.dp) },
    )
  }
  CatalogDivider()
  ClawRow(
    title = nativeString("Configured models"),
    detail = if (modelCount == 1) nativeString("1 model on \$gateway", gatewayName) else nativeString("\$count models on \$gateway", modelCount, gatewayName),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_view_list),
    emphasized = true,
    detailSpacing = 2.dp,
    onClick = onOpenModels,
  )
}

@Composable
internal fun CatalogRefreshButton(
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
) = ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), label, onClick, enabled = enabled)

internal data class ProviderRow(
  val id: String,
  val name: String,
  val availability: ProviderAvailability,
  val readiness: ProviderReadiness,
  val access: List<GatewayProviderAccess> = emptyList(),
  val models: List<GatewayModelSummary> = emptyList(),
) {
  val ready: Boolean
    get() = availability == ProviderAvailability.Available
}

internal enum class ProviderAvailability(
  val modelLabel: NativeText,
) {
  Available(nativeText("Available")),
  Unavailable(nativeText("Unavailable")),
  Unknown(nativeText("Unknown")),
}

internal enum class ProviderReadiness(
  val label: NativeText,
) {
  Ready(nativeText("Ready")),
  SignIn(nativeText("Sign-in needed")),
  NeedsAttention(nativeText("Needs attention")),
  Unknown(nativeText("Unknown")),
}

/** Combines gateway auth-provider readiness with configured model providers. */
internal fun providerRows(
  providers: List<GatewayModelProviderSummary>,
  models: List<GatewayModelSummary>,
): List<ProviderRow> {
  val providersById = providers.associateBy { it.id.normalizedProviderId() }
  val modelsByProvider =
    models
      .groupBy { it.provider.normalizedProviderId() }
      .mapValues { (_, providerModels) -> providerModels.sortedWith(modelComparator) }
  val providerIds = providersById.keys + modelsByProvider.keys
  return providerIds
    .map { providerId ->
      val providerModels = modelsByProvider[providerId].orEmpty()
      val authProvider = providersById[providerId]
      val availability = providerAvailability(authProvider = authProvider, models = providerModels)
      val displayId = providerModels.firstOrNull()?.provider?.takeIf { it.isNotBlank() } ?: authProvider?.id ?: providerId
      ProviderRow(
        id = displayId,
        name = authProvider?.displayName ?: providerDisplayName(displayId),
        availability = availability,
        readiness = providerReadiness(availability, authProvider, providerModels),
        access = authProvider?.access.orEmpty(),
        models = providerModels,
      )
    }.sortedWith(compareBy({ providerPriority(it.id) }, { it.name.lowercase() }))
}

private fun providerAvailability(
  authProvider: GatewayModelProviderSummary?,
  models: List<GatewayModelSummary>,
): ProviderAvailability {
  if (models.any { it.available == true }) return ProviderAvailability.Available
  if (models.isNotEmpty()) {
    return if (models.all { it.available == false }) ProviderAvailability.Unavailable else ProviderAvailability.Unknown
  }
  return if (authProvider != null && modelProviderReady(authProvider.status)) {
    ProviderAvailability.Available
  } else {
    ProviderAvailability.Unavailable
  }
}

private fun providerReadiness(
  availability: ProviderAvailability,
  authProvider: GatewayModelProviderSummary?,
  models: List<GatewayModelSummary>,
): ProviderReadiness {
  val signInMissing =
    authProvider?.status in setOf("missing", "expired") ||
      models.any { it.unavailableReason == GatewayModelUnavailableReason.MissingAuth || it.unavailableReason == GatewayModelUnavailableReason.AuthFailed }
  return when (availability) {
    ProviderAvailability.Available -> ProviderReadiness.Ready
    ProviderAvailability.Unavailable -> if (signInMissing) ProviderReadiness.SignIn else ProviderReadiness.NeedsAttention
    ProviderAvailability.Unknown -> ProviderReadiness.Unknown
  }
}

private fun String.normalizedProviderId(): String = trim().lowercase()

/** Normalizes gateway provider status strings into a ready/not-ready boolean. */
internal fun modelProviderReady(status: String): Boolean =
  when (status.trim().lowercase()) {
    "ok", "ready", "healthy", "configured", "static" -> true
    else -> false
  }

private val modelComparator = compareBy<GatewayModelSummary>({ it.name.lowercase() }, { it.id.lowercase() })

private fun providerPriority(provider: String): Int =
  when (provider.trim().lowercase()) {
    "openai" -> 0
    "anthropic" -> 1
    "google" -> 2
    "openrouter" -> 3
    "ollama", "ollama-local" -> 4
    "codex" -> 5
    else -> 100
  }

internal fun providerAccessText(row: ProviderRow): String =
  when (row.access.size) {
    0 -> {
      row.models.firstNotNullOfOrNull { it.runtimeName } ?: configuredModelsCountText(row.models.size)
    }

    1 -> {
      when (row.access.single()) {
        GatewayProviderAccess.BrowserSignIn -> nativeString("Browser sign-in")
        GatewayProviderAccess.ApiKey -> nativeString("API key")
        GatewayProviderAccess.EnvironmentKey -> nativeString("Environment key")
        GatewayProviderAccess.Token -> nativeString("Access token")
      }
    }

    else -> {
      nativeString("\$count accounts", row.access.size)
    }
  }

internal fun configuredModelsCountText(count: Int): String =
  when (count) {
    0 -> nativeString("No configured models")
    1 -> nativeString("1 configured model")
    else -> nativeString("\$count configured models", count)
  }
