package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.gateway.isTailscaleGatewayHost
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.BackHandler
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.text.font.FontWeight
import kotlinx.coroutines.delay

private const val SEARCH_FEEDBACK_MS = 4_000L

private fun nearbyAddress(endpoint: GatewayEndpoint): String = formatGatewayAuthority(endpoint.host, endpoint.port) + endpoint.contextPath

/** Looks on this network only while the page is open. Choosing a result reviews it; it never connects by itself. */
@Composable
internal fun NearbyGatewaysScreen(
  viewModel: MainViewModel,
  gateways: List<GatewayRegistryEntry>,
  currentName: String?,
  onManual: () -> Unit,
  onBack: () -> Unit,
  onConnecting: () -> Unit,
) {
  val discovered by viewModel.gateways.collectAsState()
  var search by remember { mutableIntStateOf(0) }
  var searching by remember { mutableStateOf(true) }
  var reviewedStableId by rememberSaveable { mutableStateOf<String?>(null) }
  DisposableEffect(viewModel) {
    val discovery = viewModel.startGatewayDiscovery()
    onDispose { discovery.cancel() }
  }
  LaunchedEffect(search) {
    searching = true
    if (search > 0) viewModel.rescanGateways()
    delay(SEARCH_FEEDBACK_MS)
    searching = false
  }

  fun name(endpoint: GatewayEndpoint) = gateways.firstOrNull { it.stableId == endpoint.stableId }?.displayName ?: endpoint.name

  val activeStableId by viewModel.activeGatewayStableId.collectAsState()
  val reviewed = discovered.firstOrNull { it.stableId == reviewedStableId }
  if (reviewed != null) {
    BackHandler { reviewedStableId = null }
    GatewaySwitchReviewScreen(
      gatewayName = name(reviewed),
      address = nearbyAddress(reviewed),
      currentName = currentName.takeIf { reviewed.stableId != activeStableId },
      onCancel = { reviewedStableId = null },
      onConnect = { address ->
        val latest = viewModel.gateways.value.firstOrNull { it.stableId == reviewed.stableId && nearbyAddress(it) == address }
        if (latest != null) {
          viewModel.connect(latest)
          onConnecting()
        }
        latest != null
      },
    )
    return
  }

  SettingsPage(
    title = nativeString("Nearby Gateways"),
    onBack = onBack,
    actions = { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), nativeString("Refresh"), onClick = { search++ }) },
  ) {
    when {
      discovered.isNotEmpty() -> {
        SettingsGroup {
          discovered.forEach { endpoint ->
            SettingsRow(
              title = name(endpoint),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
              detail = if (isTailscaleGatewayHost(endpoint.host)) nearbyAddress(endpoint) else nativeString("Local network · \$address", nearbyAddress(endpoint)),
              onClick = { reviewedStableId = endpoint.stableId },
              trailing = { Text(nativeString("Connect"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text) },
            )
          }
        }
      }

      searching -> {
        ClawLoadingState(nativeString("Looking for nearby Gateways"))
      }

      else -> {
        ClawEmptyState(title = nativeString("No Gateways found"), action = { ClawSecondaryButton(text = nativeString("Scan again"), onClick = { search++ }) })
      }
    }
    ClawRow(nativeString("Enter manually"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_edit), emphasized = true, onClick = onManual)
  }
}
