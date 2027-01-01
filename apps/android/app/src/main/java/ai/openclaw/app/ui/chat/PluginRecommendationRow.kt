package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayPlugin
import ai.openclaw.app.GatewayPluginListing
import ai.openclaw.app.GatewayPluginListingState
import ai.openclaw.app.GatewayPluginsState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatPluginRecommendation
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.ChatPluginScreen
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.pluginIcon
import ai.openclaw.app.ui.pluginSourceLabel
import ai.openclaw.app.ui.pluginStatusLabel
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp

@Stable
internal class ChatPluginAccess(
  val connected: Boolean,
  val adminAccess: Boolean,
  val plugins: GatewayPluginsState,
  val loadListing: (String) -> Unit,
  val requestInventory: () -> Unit = {},
  val open: (catalogId: String, name: String) -> Unit,
) {
  fun listing(catalogId: String): GatewayPluginListing? = (plugins.listings[catalogId] as? GatewayPluginListingState.Loaded)?.listing

  fun installed(recommendation: ChatPluginRecommendation): GatewayPlugin? = plugins.installed(recommendation.id, recommendation.pluginId)
}

internal fun GatewayPluginsState.installed(
  catalogId: String,
  pluginId: String?,
): GatewayPlugin? {
  val known = pluginId ?: (listings[catalogId] as? GatewayPluginListingState.Loaded)?.listing?.pluginId
  return inventory?.plugins?.firstOrNull { it.catalogId == catalogId || (known != null && it.id == known) }
}

internal val LocalChatPluginAccess = compositionLocalOf<ChatPluginAccess?> { null }

@Composable
internal fun ChatPluginHost(
  viewModel: MainViewModel,
  onOpenGatewaySettings: () -> Unit,
  content: @Composable () -> Unit,
) {
  val plugins by viewModel.pluginsState.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val adminAccess by viewModel.operatorAdminScopeAvailable.collectAsState()
  val focusManager = LocalFocusManager.current
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  var openId by rememberSaveable(sessionKey) { mutableStateOf<String?>(null) }
  var openName by rememberSaveable { mutableStateOf("") }
  var inventoryRequested by remember { mutableStateOf(false) }
  val inventoryMissing = inventoryRequested && connected && plugins.inventory == null && !plugins.refreshFailed
  LaunchedEffect(inventoryMissing) {
    if (inventoryMissing) viewModel.refreshPlugins()
  }
  val access =
    remember(plugins, connected, adminAccess) {
      ChatPluginAccess(
        connected = connected,
        adminAccess = adminAccess,
        plugins = plugins,
        loadListing = viewModel::loadPluginListing,
        requestInventory = { inventoryRequested = true },
        open = { id, name ->
          focusManager.clearFocus()
          openName = name
          openId = id
        },
      )
    }
  Box(modifier = Modifier.fillMaxSize()) {
    Box(modifier = if (openId == null) Modifier else Modifier.clearAndSetSemantics {}) {
      CompositionLocalProvider(LocalChatPluginAccess provides access, content = content)
    }
    openId?.let { catalogId ->
      Surface(modifier = Modifier.fillMaxSize(), color = ClawTheme.colors.canvas) {
        ChatPluginScreen(viewModel = viewModel, catalogId = catalogId, name = openName, onOpenConnection = onOpenGatewaySettings, onBack = { openId = null })
      }
    }
  }
}

@Composable
internal fun PluginRecommendations(recommendations: List<ChatPluginRecommendation>) {
  val access = LocalChatPluginAccess.current
  LaunchedEffect(access == null) { access?.requestInventory?.invoke() }
  BoxWithConstraints(modifier = Modifier.fillMaxWidth().padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp)) {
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
  ClawRow(
    title = recommendation.name,
    detail = recommendationDetail(recommendation, plugin, access),
    icon = pluginIcon(plugin?.category ?: access?.listing(recommendation.id)?.category),
    emphasized = true,
    horizontalPadding = if (compact) 6.dp else 12.dp,
    spacing = if (compact) 8.dp else 12.dp,
    detailSpacing = 2.dp,
    onClick = access?.let { { it.open(recommendation.id, recommendation.name) } },
  )
}

private fun recommendationDetail(
  recommendation: ChatPluginRecommendation,
  plugin: GatewayPlugin?,
  access: ChatPluginAccess?,
): String {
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
