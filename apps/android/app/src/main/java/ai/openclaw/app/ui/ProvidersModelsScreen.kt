package ai.openclaw.app.ui

import ai.openclaw.app.GatewayModelProviderSummary
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.GatewayProviderAccess
import ai.openclaw.app.GatewayProviderAccount
import ai.openclaw.app.GatewayProviderSignInKind
import ai.openclaw.app.GatewayProviderSignInMethod
import ai.openclaw.app.GatewayProviderUsage
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.ProviderAuthState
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
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.ProviderBrandIcon
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private enum class ProvidersPage { Overview, Models, Methods, Access, Accounts, Limits, Managed, Remove, Check, SignIn }

private data class ProvidersLocation(
  val page: ProvidersPage,
  val provider: String = "",
  val account: String = "",
)

private val providersPathSaver =
  listSaver<List<ProvidersLocation>, String>(
    save = { path -> path.flatMap { listOf(it.page.name, it.provider, it.account) } },
    restore = { saved -> saved.chunked(3).map { (page, provider, account) -> ProvidersLocation(ProvidersPage.valueOf(page), provider, account) } },
  )

@Composable
internal fun ProvidersModelsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit = {},
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  onNavigate: () -> Unit = onBack,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  var path by rememberSaveable(gatewayId, stateSaver = providersPathSaver) { mutableStateOf(emptyList()) }
  val location = path.lastOrNull() ?: ProvidersLocation(ProvidersPage.Overview)
  val open = { next: ProvidersLocation -> path = path + next }
  val back = { path = path.dropLast(1) }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshProviderModels() }
  BackHandler(enabled = path.isNotEmpty(), onBack = back)

  val activity = LocalActivity.current
  DisposableEffect(viewModel) {
    onDispose { if (activity?.isChangingConfigurations != true) viewModel.closeProviderSettingsAuth() }
  }

  when (location.page) {
    ProvidersPage.Models -> {
      ConfiguredModelsScreen(viewModel, onBack = back, onOpenRoute = onOpenRoute)
    }

    ProvidersPage.SignIn -> {
      ProviderSettingsSignIn(
        viewModel = viewModel,
        location = location,
        onBack = back,
        onOtherProviders = { path = listOf(ProvidersLocation(ProvidersPage.Methods)) },
        onOpenModels = { path = listOf(ProvidersLocation(ProvidersPage.Models)) },
        onDone = { path = emptyList() },
      )
    }

    ProvidersPage.Remove, ProvidersPage.Check -> {
      ProviderActionPage(viewModel, location, onBack = back, onFinished = { path = emptyList() })
    }

    else -> {
      ProvidersPages(viewModel, location, open, back, onOpenRoute, navigation, onNavigate)
    }
  }
}

@Composable
private fun ProvidersPages(
  viewModel: MainViewModel,
  location: ProvidersLocation,
  open: (ProvidersLocation) -> Unit,
  back: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
  navigation: ClawTopBarNavigation?,
  onNavigate: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val isAdmin by viewModel.operatorAdminScopeAvailable.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val models by viewModel.providerModelCatalog.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val methods by viewModel.providerSignInMethods.collectAsState()
  val refreshing by viewModel.providerModelCatalogRefreshing.collectAsState()
  val errorText by viewModel.providerModelCatalogErrorText.collectAsState()
  val rows = providerRows(providers = providers, models = models)
  val provider = rows.firstOrNull { it.id.equals(location.provider, ignoreCase = true) }
  val account = provider?.accounts?.firstOrNull { it.id == location.account }
  val refresh = { viewModel.refreshProviderModels(refresh = true) }
  val openModels = { open(ProvidersLocation(ProvidersPage.Models)) }
  val openMethods = { open(ProvidersLocation(ProvidersPage.Methods)) }
  val openAccounts = { id: String -> open(ProvidersLocation(ProvidersPage.Accounts, id)) }
  val removeAccount: ((GatewayProviderAccount) -> Unit)? =
    if (isAdmin) {
      { removed -> open(ProvidersLocation(ProvidersPage.Remove, location.provider, removed.id)) }
    } else {
      null
    }
  val checkConnection = { open(ProvidersLocation(ProvidersPage.Check, location.provider)) }.takeIf { isAdmin }
  val root = location.page == ProvidersPage.Overview
  val startSignIn = { method: GatewayProviderSignInMethod ->
    if (viewModel.openProviderSettingsAuth() != null) open(ProvidersLocation(ProvidersPage.SignIn, method.provider, method.key))
  }

  CatalogPage(
    title =
      when (location.page) {
        ProvidersPage.Overview, ProvidersPage.Models, ProvidersPage.Remove, ProvidersPage.Check, ProvidersPage.SignIn -> nativeString("Providers & Models")
        ProvidersPage.Methods -> nativeString("Provider accounts")
        ProvidersPage.Access -> nativeString("Provider access")
        ProvidersPage.Accounts -> nativeString("Accounts")
        ProvidersPage.Limits -> nativeString("Plan and limits")
        ProvidersPage.Managed -> nativeString("Managed access")
      },
    onNavigate = if (root) onNavigate else back,
    navigation = if (root) navigation else ClawTopBarNavigation.Back,
    actions = {
      if (location.page != ProvidersPage.Access) {
        CatalogRefreshButton(providersRefreshLabel(location.page, provider), enabled = isConnected && !refreshing, onClick = refresh)
      }
    },
  ) {
    when {
      !isConnected -> {
        CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, onOpenConnection = { onOpenRoute(SettingsRoute.Gateway) })
      }

      location.page == ProvidersPage.Access -> {
        ProviderAccessContent(gatewayName, openModels)
      }

      location.page == ProvidersPage.Methods && !isAdmin -> {
        ProviderAccessDenied(gatewayName) { open(ProvidersLocation(ProvidersPage.Access)) }
      }

      rows.isEmpty() && methods.isEmpty() -> {
        when {
          errorText != null -> CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load providers"), nativeString("Try again"), onAction = refresh)
          refreshing -> CatalogBlank(icon = null, title = nativeString("Loading providers"))
          else -> CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No configured providers"), nativeString("Refresh"), onAction = refresh)
        }
      }

      location.page == ProvidersPage.Methods -> {
        val methodRows = providerMethodRows(providers, methods)
        if (methodRows.isEmpty()) {
          CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No sign-in methods available"), nativeString("Refresh"), onAction = refresh)
        } else {
          ProviderMethodsContent(methodRows, onOpenAccounts = openAccounts, onSignIn = { startSignIn(it) })
        }
      }

      root && rows.isEmpty() -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No configured providers"), nativeString("Sign in"), onAction = openMethods)
      }

      root -> {
        ProvidersList(
          rows = rows,
          methods = methods,
          canSignIn = isAdmin,
          modelCount = models.size,
          gatewayName = gatewayName,
          errorText = errorText,
          onRetry = refresh,
          onOpenProvider = { row, action ->
            val offered = methods.filter { it.provider.equals(row.id, ignoreCase = true) }
            when {
              action && offered.size == 1 -> startSignIn(offered.single())
              action -> openMethods()
              row.accounts.isNotEmpty() -> openAccounts(row.id)
              else -> openMethods()
            }
          },
          onOpenModels = openModels,
          onOpenMethods = openMethods,
        )
      }

      provider == null || provider.accounts.isEmpty() || (location.page != ProvidersPage.Accounts && account == null) -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No accounts connected"), nativeString("Sign in"), onAction = openMethods)
      }

      location.page == ProvidersPage.Accounts -> {
        ProviderAccountsContent(
          provider = provider,
          gatewayName = gatewayName,
          onOpenAccount = { open(ProvidersLocation(if (it.managedOnGateway) ProvidersPage.Managed else ProvidersPage.Limits, provider.id, it.id)) },
          onRemoveAccount = removeAccount,
          onCheckConnection = checkConnection,
          onOpenModels = openModels,
        )
      }

      location.page == ProvidersPage.Managed -> {
        ManagedAccessContent(provider, requireNotNull(account), gatewayName, checkConnection)
      }

      else -> {
        AccountLimitsContent(
          provider = provider,
          account = requireNotNull(account),
          gatewayName = gatewayName,
          refreshFailed = errorText != null,
          onRetry = refresh,
          onOpenUsage = { onOpenRoute(SettingsRoute.Usage) },
        )
      }
    }
  }
}

@Composable
private fun ProviderSettingsSignIn(
  viewModel: MainViewModel,
  location: ProvidersLocation,
  onBack: () -> Unit,
  onOtherProviders: () -> Unit,
  onOpenModels: () -> Unit,
  onDone: () -> Unit,
) {
  val controller by viewModel.providerSettingsAuth.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val offered by viewModel.providerSignInMethods.collectAsState()
  val saved = rememberSaveable(location.account) { offered.firstOrNull { it.key == location.account }?.kind ?: GatewayProviderSignInKind.Guided }
  val method = offered.firstOrNull { it.key == location.account } ?: GatewayProviderSignInMethod(location.provider, null, saved, location.account)

  fun leave(then: () -> Unit) {
    viewModel.closeProviderSettingsAuth()
    then()
  }
  LaunchedEffect(controller) { controller?.takeIf { it.state.value.authStatus == null }?.refresh() }
  ProviderSignInPage(
    controller = controller?.takeIf { it.usable },
    method = method,
    providerName = providers.firstOrNull { it.id.equals(location.provider, ignoreCase = true) }?.displayName ?: method.providerName ?: providerDisplayName(location.provider),
    gatewayName = settingsGatewayName(viewModel),
    onLeave = { leave(onBack) },
    onRestart = { method.choiceId?.let { viewModel.openProviderSettingsAuth()?.start(it) } },
    onOtherProviders = { leave(onOtherProviders) },
    onOpenModels = { leave(onOpenModels) },
    onDone = { leave(onDone) },
  )
}

@Composable
private fun ProviderActionPage(
  viewModel: MainViewModel,
  location: ProvidersLocation,
  onBack: () -> Unit,
  onFinished: () -> Unit,
) {
  val gatewayName = settingsGatewayName(viewModel)
  val models by viewModel.providerModelCatalog.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val controller by viewModel.providerSettingsAuth.collectAsState()
  val state = controller?.state?.collectAsState()?.value ?: ProviderAuthState()
  val current = providerRows(providers, models).firstOrNull { it.id.equals(location.provider, ignoreCase = true) }
  val opened = remember { current }
  val provider = current ?: opened
  val leave = {
    viewModel.closeProviderSettingsAuth()
    onBack()
  }
  BackHandler(onBack = leave)
  if (location.page == ProvidersPage.Check) {
    ProviderCheckPage(provider, location.provider, gatewayName, state, onCancel = leave, onCheck = { viewModel.openProviderSettingsAuth()?.checkConnection(location.provider) })
  } else {
    val index = opened?.accounts?.indexOfFirst { it.id == location.account } ?: -1
    val account = opened?.accounts?.getOrNull(index)
    if (opened == null || account == null) {
      CatalogPage(nativeString("Accounts"), onNavigate = leave) {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No accounts connected"))
      }
    } else {
      ProviderRemovePage(
        provider = opened,
        account = account,
        accountName = providerAccountName(account, index),
        remaining = current?.accounts.orEmpty().filter { it.id != account.id },
        gatewayName = gatewayName,
        state = state,
        onCancel = leave,
        onRemove = { account.profileId?.let { viewModel.openProviderSettingsAuth()?.removeSignIn(opened.id, it) } },
        onRetryRead = { viewModel.refreshProviderModels(refresh = true) },
        onDone = {
          viewModel.closeProviderSettingsAuth()
          onFinished()
        },
      )
    }
  }
}

private fun providersRefreshLabel(
  page: ProvidersPage,
  provider: ProviderRow?,
): String =
  when (page) {
    ProvidersPage.Methods -> nativeString("Refresh sign-in methods")
    ProvidersPage.Accounts -> nativeString("Refresh \$provider accounts", provider?.name.orEmpty())
    ProvidersPage.Limits -> nativeString("Refresh limits")
    ProvidersPage.Managed -> nativeString("Refresh managed access")
    else -> nativeString("Refresh providers")
  }

@Composable
private fun ProvidersList(
  rows: List<ProviderRow>,
  methods: List<GatewayProviderSignInMethod>,
  canSignIn: Boolean,
  modelCount: Int,
  gatewayName: String,
  errorText: String?,
  onRetry: () -> Unit,
  onOpenProvider: (ProviderRow, Boolean) -> Unit,
  onOpenModels: () -> Unit,
  onOpenMethods: () -> Unit,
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
    val method = methods.firstOrNull { it.provider.equals(row.id, ignoreCase = true) }
    val signInAction = canSignIn && row.readiness == ProviderReadiness.SignIn && method != null
    val access = providerAccessText(row, method.takeIf { signInAction })
    ClawRow(
      title = row.name,
      detail = if (signInAction) access else nativeString("\$access · \$state", access, row.readiness.label.resolveNativeText()),
      emphasized = true,
      detailSpacing = 2.dp,
      leading = { ProviderBrandIcon(row.id, size = 24.dp) },
      trailing =
        if (signInAction) {
          { Text(nativeString("Sign in"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text) }
        } else {
          null
        },
      onClick = { onOpenProvider(row, signInAction) },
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
  ClawRow(
    title = nativeString("Provider accounts"),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_login),
    emphasized = true,
    onClick = onOpenMethods,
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
  val accounts: List<GatewayProviderAccount> = emptyList(),
  val usage: GatewayProviderUsage? = null,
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
        accounts = authProvider?.accounts.orEmpty(),
        usage = authProvider?.usage,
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

internal fun providerPriority(provider: String): Int =
  when (provider.trim().lowercase()) {
    "openai" -> 0
    "anthropic" -> 1
    "google" -> 2
    "openrouter" -> 3
    "ollama", "ollama-local" -> 4
    "codex" -> 5
    else -> 100
  }

internal fun providerAccessText(
  row: ProviderRow,
  method: GatewayProviderSignInMethod? = null,
): String =
  when (row.accounts.size) {
    0 -> {
      when (method?.kind) {
        GatewayProviderSignInKind.Browser -> nativeString("Browser sign-in")
        GatewayProviderSignInKind.ApiKey -> nativeString("API key")
        else -> row.models.firstNotNullOfOrNull { it.runtimeName } ?: configuredModelsCountText(row.models.size)
      }
    }

    1 -> {
      val access = row.accounts.single().access
      val runtime = row.models.firstNotNullOfOrNull { it.runtimeName }
      if (access == GatewayProviderAccess.HostSignIn && runtime != null) runtime else providerAccessLabel(access)
    }

    else -> {
      nativeString("\$count accounts", row.accounts.size)
    }
  }

internal fun configuredModelsCountText(count: Int): String =
  when (count) {
    0 -> nativeString("No configured models")
    1 -> nativeString("1 configured model")
    else -> nativeString("\$count configured models", count)
  }
