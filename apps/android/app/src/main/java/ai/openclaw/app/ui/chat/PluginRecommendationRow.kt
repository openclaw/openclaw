package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayPlugin
import ai.openclaw.app.GatewayPluginInstall
import ai.openclaw.app.GatewayPluginListing
import ai.openclaw.app.GatewayPluginListingState
import ai.openclaw.app.GatewayPluginsState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatPluginRecommendation
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.ChatPluginScreen
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.pluginIcon
import ai.openclaw.app.ui.pluginSourceLabel
import ai.openclaw.app.ui.pluginStatusLabel
import ai.openclaw.app.ui.settingsGatewayName
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

internal data class ChatPluginTarget(
  val catalogId: String?,
  val pluginId: String?,
  val name: String,
  val official: Boolean = false,
  val confirmingInstall: Boolean = false,
) {
  companion object {
    val Saver =
      listSaver<ChatPluginTarget?, Any?>(
        save = { target -> target?.let { listOf(it.catalogId, it.pluginId, it.name, it.official, it.confirmingInstall) } ?: emptyList() },
        restore = { saved -> if (saved.isEmpty()) null else ChatPluginTarget(saved[0] as String?, saved[1] as String?, saved[2] as String, saved[3] as Boolean, saved[4] as Boolean) },
      )
  }
}

@Stable
internal class ChatPluginAccess(
  val connected: Boolean,
  val adminAccess: Boolean,
  val gatewayName: String,
  val plugins: GatewayPluginsState,
  val loadListing: (String) -> Unit = {},
  val requestInventory: () -> Unit = {},
  val open: (ChatPluginTarget) -> Unit = {},
  val resultsHidden: (String) -> Boolean = { false },
  val setResultsHidden: (String, Boolean) -> Unit = { _, _ -> },
) {
  fun listing(catalogId: String): GatewayPluginListing? = (plugins.listings[catalogId] as? GatewayPluginListingState.Loaded)?.listing

  fun installed(recommendation: ChatPluginRecommendation): GatewayPlugin? = plugins.installed(recommendation.id, recommendation.pluginId)
}

internal fun GatewayPluginsState.installed(
  catalogId: String?,
  pluginId: String?,
): GatewayPlugin? {
  val known = pluginId ?: (listings[catalogId] as? GatewayPluginListingState.Loaded)?.listing?.pluginId
  return inventory?.plugins?.firstOrNull { (catalogId != null && it.catalogId == catalogId) || (known != null && it.id == known) }
}

internal val LocalChatPluginAccess = compositionLocalOf<ChatPluginAccess?> { null }

@Composable
internal fun ChatPluginHost(
  viewModel: MainViewModel,
  onOpenGatewaySettings: () -> Unit,
  chatInfoOpen: Boolean = false,
  content: @Composable () -> Unit,
) {
  val plugins by viewModel.pluginsState.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val adminAccess by viewModel.operatorAdminScopeAvailable.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val focusManager = LocalFocusManager.current
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val sessionAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val verifiedDefaultAgent by viewModel.gatewayComposerDefaultAgentOwner.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val hiddenResults by viewModel.hiddenChatPluginResults.collectAsState()
  var opened by rememberSaveable(sessionKey, stateSaver = ChatPluginTarget.Saver) { mutableStateOf(null) }
  LaunchedEffect(chatInfoOpen) { if (chatInfoOpen) opened = null }
  var inventoryRequested by remember { mutableStateOf(false) }
  val inventoryMissing = inventoryRequested && connected && plugins.inventory == null && !plugins.refreshFailed
  LaunchedEffect(inventoryMissing) {
    if (inventoryMissing) viewModel.refreshPlugins()
  }
  val chat =
    resolveChatComposerOwner(
      gatewayStableId = gatewayId,
      gatewayDefaultAgentId = sessionAgentId ?: defaultAgentId,
      lastVerifiedOwner = if (sessionAgentId == null) verifiedDefaultAgent else null,
      sessionKey = sessionKey,
      mainSessionKey = mainSessionKey,
    )
  val access =
    remember(plugins, connected, adminAccess, gatewayName, chat, hiddenResults) {
      fun resultKey(pluginId: String) = JsonArray(listOf(chat.gatewayStableId, chat.agentId, chat.sessionKey, pluginId).map(::JsonPrimitive)).toString()

      ChatPluginAccess(
        connected = connected,
        adminAccess = adminAccess,
        gatewayName = gatewayName,
        plugins = plugins,
        loadListing = viewModel::loadPluginListing,
        requestInventory = { inventoryRequested = true },
        open = {
          focusManager.clearFocus()
          opened = it
        },
        resultsHidden = { resultKey(it) in hiddenResults },
        setResultsHidden = { pluginId, hidden -> viewModel.setChatPluginResultHidden(resultKey(pluginId), hidden) },
      )
    }
  Box(modifier = Modifier.fillMaxSize()) {
    Box(modifier = if (opened == null) Modifier else Modifier.clearAndSetSemantics {}) {
      CompositionLocalProvider(LocalChatPluginAccess provides access, content = content)
    }
    opened?.let { target ->
      Surface(modifier = Modifier.fillMaxSize(), color = ClawTheme.colors.canvas) {
        ChatPluginScreen(viewModel = viewModel, target = target, onOpenConnection = onOpenGatewaySettings, onBack = { opened = null })
      }
    }
  }
}

@Composable
internal fun PluginRecommendations(recommendations: List<ChatPluginRecommendation>) {
  val access = LocalChatPluginAccess.current
  LaunchedEffect(access == null) { access?.requestInventory?.invoke() }
  BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
    val compact = maxWidth <= 340.dp
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .background(ClawTheme.colors.surface, RoundedCornerShape(20.dp))
          .padding(6.dp),
    ) {
      recommendations.forEach { PluginRecommendationRow(it, compact) }
    }
  }
}

@Composable
private fun PluginRecommendationRow(
  recommendation: ChatPluginRecommendation,
  compact: Boolean,
) {
  val access = LocalChatPluginAccess.current
  LaunchedEffect(recommendation.id, access?.connected) {
    if (access?.connected == true && access.plugins.listings[recommendation.id] == null) access.loadListing(recommendation.id)
  }
  val plugin = access?.installed(recommendation)
  val target = ChatPluginTarget(recommendation.id, recommendation.pluginId, recommendation.name, recommendation.official)
  val row: @Composable () -> Unit = {
    ClawRow(
      title = recommendation.name,
      detail = recommendationDetail(recommendation, plugin, access),
      icon = pluginIcon(plugin?.category ?: access?.listing(recommendation.id)?.category),
      emphasized = true,
      horizontalPadding = if (compact) 6.dp else 12.dp,
      spacing = if (compact) 8.dp else 12.dp,
      detailSpacing = 2.dp,
      onClick = access?.let { { it.open(target) } },
    )
  }
  val reviewable =
    access != null && access.connected && access.adminAccess && plugin == null &&
      access.listing(recommendation.id)?.install != null && access.plugins.installs[recommendation.id] == null
  val review: @Composable (Modifier) -> Unit = { modifier ->
    ClawSecondaryButton(
      text = nativeString("Review"),
      onClick = { access?.open?.invoke(target.copy(confirmingInstall = true)) },
      modifier = modifier,
      contentPadding = PaddingValues(horizontal = if (compact) 12.dp else 14.dp, vertical = 8.dp),
    )
  }
  when {
    !reviewable -> {
      row()
    }

    LocalDensity.current.fontScale >= 1.6f -> {
      row()
      review(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp))
    }

    else -> {
      Row(modifier = Modifier.padding(end = 4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(modifier = Modifier.weight(1f)) { row() }
        review(Modifier)
      }
    }
  }
}

private fun recommendationDetail(
  recommendation: ChatPluginRecommendation,
  plugin: GatewayPlugin?,
  access: ChatPluginAccess?,
): String {
  val install =
    access
      ?.plugins
      ?.installs
      ?.get(recommendation.id)
      ?.stage
  if (install == GatewayPluginInstall.Stage.Installing) return nativeString("Installing")
  if ((install as? GatewayPluginInstall.Stage.Installed)?.restartRequired == true) return nativeString("Installed · Restart required")
  if (plugin != null) return nativeString("\$source · \$status", pluginSourceLabel(plugin.source), pluginStatusLabel(plugin.status))
  val listing = access?.listing(recommendation.id)
  val standing =
    when {
      listing == null -> return if (recommendation.official) nativeString("Official") else nativeString("ClawHub")
      listing.installed -> return nativeString("Installed")
      listing.install != null && !access.adminAccess -> nativeString("Admin required")
      listing.official -> nativeString("Official")
      else -> nativeString("ClawHub")
    }
  return listOfNotNull(listing.publisherHandle, standing).joinToString(" · ")
}
