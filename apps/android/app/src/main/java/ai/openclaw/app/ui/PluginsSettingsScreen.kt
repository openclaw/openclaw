package ai.openclaw.app.ui

import ai.openclaw.app.GatewayPlugin
import ai.openclaw.app.GatewayPluginChange
import ai.openclaw.app.GatewayPluginSource
import ai.openclaw.app.GatewayPluginStatus
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun PluginsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  onNavigate: () -> Unit = onBack,
  onOpenRoute: (SettingsRoute) -> Unit = {},
) {
  val state by viewModel.pluginsState.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val activeGatewayId by viewModel.activeGatewayStableId.collectAsState()
  val adminAccess by viewModel.operatorAdminScopeAvailable.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  var viewedGatewayId by rememberSaveable { mutableStateOf(activeGatewayId) }
  var selectedPluginId by rememberSaveable { mutableStateOf<String?>(null) }
  var query by rememberSaveable { mutableStateOf("") }
  val listScroll = rememberScrollState()
  val isConnected = connection.isConnected
  val gatewayChanged = viewedGatewayId != null && viewedGatewayId != activeGatewayId

  LaunchedEffect(isConnected, gatewayChanged) {
    if (gatewayChanged) return@LaunchedEffect
    viewedGatewayId = activeGatewayId
    if (isConnected) viewModel.refreshPlugins()
  }

  val openConnection = { onOpenRoute(SettingsRoute.Gateway) }
  if (gatewayChanged) {
    CatalogPage(title = nativeString("Plugins"), onNavigate = onBack) {
      CatalogFallback(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
        title = nativeString("Gateway changed"),
        detail = nativeString("Current Gateway: \$gateway", gatewayName),
      ) {
        ClawSecondaryButton(
          nativeString("Reload plugins"),
          onClick = {
            selectedPluginId = null
            query = ""
            viewedGatewayId = activeGatewayId
          },
        )
        ClawTextButton(nativeString("Connection settings"), openConnection)
      }
    }
    return
  }

  selectedPluginId?.let { pluginId ->
    val plugin = state.inventory?.plugins?.firstOrNull { it.id == pluginId }
    val pendingRestart = plugin?.let(state::restartPending)
    if (pendingRestart != null && isConnected) {
      PluginRestartPage(pendingRestart, gatewayName, onDone = { selectedPluginId = null })
      return
    }
    PluginDetailsScreen(
      plugin = plugin,
      loaded = state.inventory != null,
      refreshing = state.refreshing,
      refreshFailed = state.refreshFailed,
      listing = plugin?.catalogId?.let(state.listings::get),
      change = state.changes[pluginId],
      connection = connection,
      gatewayName = gatewayName,
      adminAccess = adminAccess,
      changesAllowed = state.inventory?.changesAllowed == true,
      onLoadListing = viewModel::loadPluginListing,
      onSetEnabled = viewModel::setPluginEnabled,
      onDismissChange = viewModel::dismissPluginChange,
      onRefresh = viewModel::refreshPlugins,
      onReconnect = viewModel::refreshGatewayConnection,
      onOpenConnection = openConnection,
      onBack = { selectedPluginId = null },
    )
    return
  }

  CatalogPage(
    title = nativeString("Plugins"),
    navigation = navigation,
    onNavigate = onNavigate,
    scrollState = listScroll,
    actions = {
      if (isConnected) {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = nativeString("Refresh plugins"),
          onClick = viewModel::refreshPlugins,
          enabled = !state.refreshing,
        )
      }
    },
  ) {
    val plugins = state.inventory?.plugins
    when {
      !isConnected -> {
        CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, openConnection)
      }

      plugins == null && state.refreshFailed && !state.refreshing -> {
        CatalogFallback(icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem), title = nativeString("Couldn’t load plugins")) {
          ClawSecondaryButton(nativeString("Retry"), viewModel::refreshPlugins)
          ClawTextButton(nativeString("Check access"), openConnection)
        }
      }

      plugins == null -> {
        CatalogBlank(icon = null, title = nativeString("Loading plugins"))
      }

      plugins.isEmpty() -> {
        CatalogBlank(
          ImageVector.vectorResource(R.drawable.ic_symbol_inbox),
          nativeString("No plugins on \$gateway", gatewayName),
          nativeString("Refresh"),
          onAction = viewModel::refreshPlugins,
        )
      }

      else -> {
        CatalogSearchField(value = query, onValueChange = { query = it }, placeholder = nativeString("Search plugins"))
        if (state.refreshFailed) {
          CatalogStatus(
            text = nativeString("Couldn’t refresh plugins"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
            status = ClawStatus.Danger,
            actionLabel = nativeString("Retry"),
            onAction = viewModel::refreshPlugins,
          )
        }
        val visible = plugins.filter { it.matchesSearch(query) }
        if (visible.isEmpty()) {
          ClawEmptyState(
            title = nativeString("No plugins found"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
            action = { ClawSecondaryButton(nativeString("Clear search"), onClick = { query = "" }) },
          )
        }
        visible.forEach { plugin ->
          key(plugin.id) { PluginRow(plugin, restartRequired = state.changes[plugin.id]?.stage == GatewayPluginChange.Stage.RestartRequired || state.restartPending(plugin) != null, onClick = { selectedPluginId = plugin.id }) }
        }
      }
    }
  }
}

@Composable
private fun PluginRow(
  plugin: GatewayPlugin,
  restartRequired: Boolean,
  onClick: () -> Unit,
) {
  val source = pluginSourceLabel(plugin.source)
  val status = if (restartRequired) nativeString("Restart required") else pluginStatusLabel(plugin.status)
  val statusAside = plugin.status == GatewayPluginStatus.Failed && LocalDensity.current.fontScale < 1.6f
  val detail = if (statusAside) source else nativeString("\$source · \$status", source, status)
  CatalogRow(
    title = plugin.name,
    detail = if (plugin.status == GatewayPluginStatus.Failed) detail.withColor(status, ClawTheme.colors.danger) else detail,
    icon = pluginIcon(plugin.category),
    trailing = if (statusAside) ({ PluginIssue(status) }) else null,
    onClick = onClick,
  )
}

private fun String.withColor(
  part: String,
  color: Color,
): AnnotatedString =
  buildAnnotatedString {
    append(this@withColor)
    val start = lastIndexOf(part)
    if (start >= 0) addStyle(SpanStyle(color = color), start, start + part.length)
  }

@Composable
private fun PluginIssue(text: String) {
  Row(modifier = Modifier.widthIn(max = 160.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_error), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.danger)
    Text(text = text, style = ClawTheme.type.label.copy(lineHeight = 21.sp), color = ClawTheme.colors.danger)
  }
}

@Composable
internal fun pluginIcon(category: String?): ImageVector =
  ImageVector.vectorResource(
    when (category) {
      "channels" -> R.drawable.ic_symbol_forum
      "developer-tools" -> R.drawable.ic_symbol_code
      "voice" -> R.drawable.ic_symbol_call
      "documents-files" -> R.drawable.ic_symbol_article
      else -> R.drawable.ic_symbol_extension
    },
  )

internal fun pluginSourceLabel(source: GatewayPluginSource): String =
  when (source) {
    GatewayPluginSource.BuiltIn -> nativeString("Built-in")
    GatewayPluginSource.ClawHub -> nativeString("ClawHub")
    GatewayPluginSource.Installed -> nativeString("Installed")
  }

internal fun pluginStatusLabel(status: GatewayPluginStatus): String =
  when (status) {
    GatewayPluginStatus.Enabled -> nativeString("Enabled")
    GatewayPluginStatus.Disabled -> nativeString("Disabled")
    GatewayPluginStatus.NeedsSetup -> nativeString("Needs setup")
    GatewayPluginStatus.Failed -> nativeString("Couldn’t load")
  }

private fun GatewayPlugin.matchesSearch(query: String): Boolean {
  val term = query.trim()
  return listOfNotNull(name, id, description, packageName, pluginSourceLabel(source), pluginStatusLabel(status)).any { it.contains(term, ignoreCase = true) }
}
