package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayPlugin
import ai.openclaw.app.GatewayPluginChange
import ai.openclaw.app.GatewayPluginFeature
import ai.openclaw.app.GatewayPluginListing
import ai.openclaw.app.GatewayPluginListingState
import ai.openclaw.app.GatewayPluginStatus
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.chat.installed
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import android.icu.text.ListFormatter
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import java.util.Locale

/** One installed plugin: what it offers, why it may not work, and the Gateway-wide switch. */
@Composable
internal fun PluginDetailsScreen(
  plugin: GatewayPlugin?,
  loaded: Boolean,
  refreshing: Boolean,
  refreshFailed: Boolean,
  listing: GatewayPluginListingState?,
  change: GatewayPluginChange?,
  connection: GatewayConnectionDisplay,
  gatewayName: String,
  adminAccess: Boolean,
  changesAllowed: Boolean,
  onLoadListing: (String) -> Unit,
  onSetEnabled: (String, Boolean) -> Unit,
  onDismissChange: (String) -> Unit,
  onRefresh: () -> Unit,
  onReconnect: () -> Unit,
  onOpenConnection: () -> Unit,
  onBack: () -> Unit,
) {
  var confirmingDisable by rememberSaveable { mutableStateOf(false) }
  val catalogId = plugin?.catalogId
  LaunchedEffect(catalogId, connection.isConnected) {
    if (catalogId != null && connection.isConnected) onLoadListing(catalogId)
  }
  // The question stays until the Gateway settles it, so a failure can be retried where it happened.
  LaunchedEffect(plugin?.enabled, change?.stage) {
    if (confirmingDisable && (plugin?.enabled == false || change?.stage == GatewayPluginChange.Stage.Pending)) confirmingDisable = false
  }
  val leave = {
    plugin?.let { onDismissChange(it.id) }
    if (confirmingDisable) confirmingDisable = false else onBack()
  }
  BackHandler(onBack = leave)

  if (!connection.isConnected || plugin == null) {
    CatalogPage(title = nativeString("Plugin"), onNavigate = leave) {
      when {
        !connection.isConnected -> {
          CatalogDisconnected(gatewayName, connection, onReconnect, onOpenConnection)
        }

        loaded -> {
          CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("Plugin unavailable"), nativeString("All plugins"), onAction = onBack)
        }

        refreshFailed && !refreshing -> {
          CatalogFallback(ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem), nativeString("Couldn’t load this plugin")) {
            ClawSecondaryButton(nativeString("Refresh"), onRefresh)
          }
        }

        else -> {
          CatalogBlank(icon = null, title = nativeString("Loading plugin details"))
        }
      }
    }
    return
  }

  val features = (listing as? GatewayPluginListingState.Loaded)?.listing?.features.orEmpty()
  when {
    change?.stage == GatewayPluginChange.Stage.Pending -> {
      PluginPendingPage(plugin, gatewayName, refreshing, onRefresh, leave)
    }

    confirmingDisable -> {
      PluginDisablePage(plugin, features, change, gatewayName, onDisable = { onSetEnabled(plugin.id, false) }, onBack = leave)
    }

    else -> {
      PluginPage(
        plugin = plugin,
        listing = listing,
        features = features,
        change = change,
        gatewayName = gatewayName,
        adminAccess = adminAccess,
        changesAllowed = changesAllowed,
        refreshing = refreshing,
        onRefresh = onRefresh,
        onLoadListing = onLoadListing,
        onEnabledChange = { enabled ->
          onDismissChange(plugin.id)
          if (enabled) onSetEnabled(plugin.id, true) else confirmingDisable = true
        },
        onBack = leave,
      )
    }
  }
}

@Composable
private fun PluginPage(
  plugin: GatewayPlugin,
  listing: GatewayPluginListingState?,
  features: List<GatewayPluginFeature>,
  change: GatewayPluginChange?,
  gatewayName: String,
  adminAccess: Boolean,
  changesAllowed: Boolean,
  refreshing: Boolean,
  onRefresh: () -> Unit,
  onLoadListing: (String) -> Unit,
  onEnabledChange: (Boolean) -> Unit,
  onBack: () -> Unit,
) {
  val details = (listing as? GatewayPluginListingState.Loaded)?.listing
  val switchable = plugin.status == GatewayPluginStatus.Enabled || plugin.status == GatewayPluginStatus.Disabled
  val source = pluginSourceLabel(plugin.source)
  CatalogPage(title = nativeString("Plugin"), onNavigate = onBack) {
    CatalogIntro(plugin.name, if (switchable) source else pluginStatusLabel(plugin.status), pluginIcon(plugin.category))
    (plugin.description ?: details?.summary)?.let { CatalogProse(it) }
    when (plugin.status) {
      GatewayPluginStatus.Enabled, GatewayPluginStatus.Disabled -> {
        CatalogPanel {
          CatalogSwitchRow(
            title = nativeString("Enable on \$gateway", gatewayName),
            detail = nativeString("Applies to all agents"),
            checked = plugin.enabled,
            enabled = adminAccess && changesAllowed && change?.stage != GatewayPluginChange.Stage.Saving,
            onCheckedChange = onEnabledChange,
          )
        }
        when (val stage = change?.stage) {
          is GatewayPluginChange.Stage.Failed -> {
            PluginChangeFailure(plugin, change.enabled, stage.message, onRetry = { onEnabledChange(change.enabled) })
          }

          GatewayPluginChange.Stage.RestartRequired -> {
            CatalogWarning(nativeString("Restart the Gateway on the computer running \$gateway to apply this change.", gatewayName))
          }

          else -> {}
        }
        when {
          !adminAccess -> CatalogWarning(nativeString("Only admins can change plugins on \$gateway.", gatewayName))
          !changesAllowed -> CatalogWarning(nativeString("Plugins on \$gateway are managed on that computer.", gatewayName))
        }
      }

      GatewayPluginStatus.NeedsSetup -> {
        CatalogWarning(
          if (plugin.isChannel) {
            nativeString("Connect a \$plugin account on the computer running \$gateway.", plugin.name, gatewayName)
          } else {
            nativeString("Finish setting up \$plugin on the computer running \$gateway.", plugin.name, gatewayName)
          },
        )
      }

      GatewayPluginStatus.Failed -> {
        CatalogWarning(plugin.problem ?: nativeString("\$gateway couldn’t load this plugin.", gatewayName))
        ClawTextButton(nativeString("Refresh plugins"), onRefresh, enabled = !refreshing, icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh))
      }
    }
    if (listing.isOutOfDate()) PluginDetailsUnavailable(onRefresh = { plugin.catalogId?.let(onLoadListing) })
    if (features.isNotEmpty()) {
      CatalogSectionLabel(if (plugin.status == GatewayPluginStatus.Failed) nativeString("Features when loaded") else nativeString("Features"))
      features.forEach { feature ->
        ClawRow(title = feature.title.resolveNativeText(), detail = feature.names.joinToString(", ").ifEmpty { null }, emphasized = true, detailSpacing = 2.dp)
      }
    }
    CatalogDivider()
    CatalogFacts(
      listOfNotNull(
        nativeString("Package") to (plugin.packageName ?: plugin.id),
        plugin.version?.let { nativeString("Version") to it },
        (nativeString("Source") to source).takeIf { !switchable },
      ),
    )
    details?.websiteUrl?.takeIf { plugin.status != GatewayPluginStatus.Failed }?.let { url ->
      val uriHandler = LocalUriHandler.current
      ClawRow(
        title = nativeString("Website"),
        detail = details.publisher ?: url.toUri().host,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new),
        emphasized = true,
        detailSpacing = 2.dp,
        onClick = { uriHandler.openUri(url) },
      )
    }
  }
}

@Composable
private fun PluginDisablePage(
  plugin: GatewayPlugin,
  features: List<GatewayPluginFeature>,
  change: GatewayPluginChange?,
  gatewayName: String,
  onDisable: () -> Unit,
  onBack: () -> Unit,
) {
  val failure = change?.stage as? GatewayPluginChange.Stage.Failed
  val saving = change?.stage == GatewayPluginChange.Stage.Saving
  CatalogPage(
    title = nativeString("Disable \$plugin?", plugin.name),
    onNavigate = onBack,
    footer = {
      ClawTextButton(nativeString("Cancel"), onBack)
      ClawPrimaryButton(nativeString("Disable"), onDisable, enabled = !saving, loading = saving)
    },
  ) {
    CatalogIntro(plugin.name, gatewayName, pluginIcon(plugin.category))
    if (failure == null) {
      CatalogProse(pluginDisableImpact(plugin, features, gatewayName))
    } else {
      PluginChangeFailure(plugin, enabled = false, failure.message, onRetry = onDisable)
    }
  }
}

@Composable
private fun PluginPendingPage(
  plugin: GatewayPlugin,
  gatewayName: String,
  refreshing: Boolean,
  onRefresh: () -> Unit,
  onBack: () -> Unit,
) {
  CatalogPage(
    title = nativeString("Plugin"),
    onNavigate = onBack,
    footer = {
      ClawSecondaryButton(nativeString("Refresh plugins"), onRefresh, enabled = !refreshing, icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh))
    },
  ) {
    CatalogIntro(plugin.name, gatewayName, pluginIcon(plugin.category))
    CatalogStatus(
      text = nativeString("Request to change \$plugin access saved. Status hasn’t updated yet.", plugin.name),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_info),
    )
  }
}

@Composable
private fun PluginChangeFailure(
  plugin: GatewayPlugin,
  enabled: Boolean,
  message: String?,
  onRetry: () -> Unit,
) {
  CatalogStatus(
    text = if (enabled) nativeString("Couldn’t enable \$plugin", plugin.name) else nativeString("Couldn’t disable \$plugin", plugin.name),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Retry"),
    onAction = onRetry,
  )
  message?.let { CatalogProse(it) }
}

/** Names what every agent loses, from the features the Gateway reported for this plugin. */
private fun pluginDisableImpact(
  plugin: GatewayPlugin,
  features: List<GatewayPluginFeature>,
  gatewayName: String,
): String {
  if (features.isEmpty()) return nativeString("Agents on \$gateway won’t be able to use \$plugin.", gatewayName, plugin.name)
  val names = features.flatMap { feature -> feature.names.ifEmpty { listOf(feature.title.resolveNativeText().asSentenceNoun()) } }.distinct()
  return nativeString("Agents on \$gateway will lose access to \$features.", gatewayName, ListFormatter.getInstance().format(names))
}

/** Titles start with a capital; inside a sentence only acronyms and German nouns keep it. */
private fun String.asSentenceNoun(): String {
  val acronym = length > 1 && this[1].isUpperCase()
  return if (acronym || Locale.getDefault().language == "de") this else replaceFirstChar { it.lowercase(Locale.getDefault()) }
}

/** The exact plugin a reply recommended: its installed page, or the listing it would install. */
@Composable
internal fun ChatPluginScreen(
  viewModel: MainViewModel,
  catalogId: String,
  name: String,
  onOpenConnection: () -> Unit,
  onBack: () -> Unit,
) {
  val state by viewModel.pluginsState.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val adminAccess by viewModel.operatorAdminScopeAvailable.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  LaunchedEffect(catalogId, connection.isConnected) {
    if (!connection.isConnected) return@LaunchedEffect
    viewModel.loadPluginListing(catalogId)
    viewModel.refreshPlugins()
  }
  val installed = state.installed(catalogId, pluginId = null)
  if (installed != null) {
    PluginDetailsScreen(
      plugin = installed,
      loaded = true,
      refreshing = state.refreshing,
      refreshFailed = state.refreshFailed,
      listing = state.listings[installed.catalogId ?: catalogId],
      change = state.changes[installed.id],
      connection = connection,
      gatewayName = gatewayName,
      adminAccess = adminAccess,
      changesAllowed = state.inventory?.changesAllowed == true,
      onLoadListing = viewModel::loadPluginListing,
      onSetEnabled = viewModel::setPluginEnabled,
      onDismissChange = viewModel::dismissPluginChange,
      onRefresh = viewModel::refreshPlugins,
      onReconnect = viewModel::refreshGatewayConnection,
      onOpenConnection = onOpenConnection,
      onBack = onBack,
    )
    return
  }

  BackHandler(onBack = onBack)
  val listingState = state.listings[catalogId]
  val listing = (listingState as? GatewayPluginListingState.Loaded)?.listing
  CatalogPage(
    title = nativeString("Plugin"),
    onNavigate = onBack,
    actions = {
      if (connection.isConnected && listing != null) {
        ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), nativeString("Refresh plugin"), onClick = { viewModel.loadPluginListing(catalogId) })
      }
    },
  ) {
    val icon = pluginIcon(listing?.category)
    when {
      !connection.isConnected -> {
        CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, onOpenConnection)
      }

      listing != null -> {
        PluginListingBody(listing, name, gatewayName, adminAccess, icon)
        if (listingState.isOutOfDate()) PluginDetailsUnavailable(onRefresh = { viewModel.loadPluginListing(catalogId) })
      }

      listingState == GatewayPluginListingState.Failed -> {
        CatalogIntro(name, "ClawHub", icon)
        PluginDetailsUnavailable(onRefresh = { viewModel.loadPluginListing(catalogId) })
      }

      else -> {
        CatalogBlank(icon = null, title = nativeString("Loading plugin details"))
      }
    }
  }
}

private fun GatewayPluginListingState?.isOutOfDate(): Boolean = this == GatewayPluginListingState.Failed || (this as? GatewayPluginListingState.Loaded)?.stale == true

/** A catalog read failed. The plugin itself may be fine, and reading again never installs it. */
@Composable
private fun PluginDetailsUnavailable(onRefresh: () -> Unit) {
  CatalogStatus(
    text = nativeString("Plugin details unavailable"),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
    status = ClawStatus.Danger,
    actionLabel = nativeString("Refresh"),
    onAction = onRefresh,
  )
}

@Composable
private fun PluginListingBody(
  listing: GatewayPluginListing,
  fallbackName: String,
  gatewayName: String,
  adminAccess: Boolean,
  icon: ImageVector,
) {
  val name = listing.name ?: fallbackName
  CatalogIntro(name, listOfNotNull(listing.publisherHandle, if (listing.official) nativeString("Official") else "ClawHub").joinToString(" · "), icon)
  listing.summary?.let { CatalogProse(it) }
  when {
    listing.install == null -> CatalogWarning(nativeString("Manage \$plugin on the computer running \$gateway.", name, gatewayName))
    !adminAccess -> CatalogWarning(nativeString("Only admins can install \$plugin on \$gateway.", name, gatewayName))
    else -> CatalogFacts(listOf(nativeString("Source") to "ClawHub", nativeString("Gateway") to gatewayName))
  }
}
