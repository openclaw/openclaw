package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawSheetHeader
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTonalElevationEnabled
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LocalLifecycleOwner

@Composable
internal fun SidebarGatewayControl(
  viewModel: MainViewModel,
  connection: GatewayConnectionDisplay,
  palette: SidebarPalette,
  openSettings: () -> Unit,
) {
  val entries by viewModel.pairedGateways.collectAsState()
  val handoff by viewModel.gatewayConnectionHandoff.collectAsState()
  val focused = entries.firstOrNull { it.stableId == handoff.focusedStableId }
  val activity = LocalActivity.current
  val host = LocalView.current
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  // A native window opening never survives replacement of its Activity or sidebar host.
  var opening by remember(activity, host, lifecycle) { mutableStateOf<FoldAwareSheetState?>(null) }
  var reviewedStableId by remember(activity, host, lifecycle) { mutableStateOf<String?>(null) }
  val features by rememberWindowDisplayFeatureState { opening?.publishFeatures(it) }

  fun dismiss(expected: FoldAwareSheetState? = opening) {
    expected?.revoke()
    if (opening === expected) opening = null
  }
  DisposableEffect(activity, host, lifecycle) {
    onDispose { opening?.revoke() }
  }
  LaunchedEffect(entries.size) { if (entries.size <= 1) dismiss() }
  val label = if (entries.isEmpty()) nativeString("Add Gateway") else focused?.displayName ?: nativeString("Gateways")
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .testTag("sidebar-gateway-control")
        .clickable(role = Role.Button) {
          if (entries.isEmpty()) {
            viewModel.openGatewayAddition()
          } else if (entries.size == 1) {
            openSettings()
          } else if (opening == null) {
            var next: FoldAwareSheetState? = null
            next =
              FoldAwareSheetState(activity, host, lifecycle) {
                // Geometry can be revoked during placement; defer Compose removal, not revocation.
                host.post { if (opening === next) opening = null }
              }
            next.publishFeatures(features)
            if (next.canOpen()) opening = next
          }
        }.padding(horizontal = 12.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Icon(Icons.Outlined.Storage, contentDescription = null, tint = palette.muted, modifier = Modifier.size(20.dp))
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      Text(label, style = ClawTheme.type.body, color = palette.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
      if (entries.isNotEmpty()) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          GatewayStatus(connection, palette, Modifier.weight(1f, fill = false))
          Text(savedGatewayCount(entries.size), style = ClawTheme.type.caption, color = palette.muted, maxLines = 1)
        }
      }
    }
    if (entries.size > 1) {
      Icon(Icons.Default.UnfoldMore, contentDescription = null, tint = palette.muted, modifier = Modifier.size(20.dp))
    }
  }
  val discovered by viewModel.gateways.collectAsState()
  opening?.let { geometry ->
    key(geometry) {
      GatewayPickerSheet(
        geometry = geometry,
        entries = entries,
        focusedStableId = handoff.focusedStableId,
        connection = connection,
        selectionEnabled = !handoff.pending,
        onDismiss = { dismiss(geometry) },
        onSelect = { stableId ->
          if (geometry.refresh()) {
            dismiss()
            val entry = entries.firstOrNull { it.stableId == stableId }?.let { viewModel.gatewaySettingsEntry(it, discovered) }
            when {
              stableId == handoff.focusedStableId -> Unit

              // Nothing to review until this network finds it; the switch explains that itself.
              entry?.host == null -> viewModel.switchGatewayFromSidebar(stableId)

              else -> reviewedStableId = stableId
            }
          }
        },
        onAdd = { if (geometry.refresh()) viewModel.openGatewayAddition() },
        openSettings = {
          if (geometry.refresh()) {
            dismiss()
            openSettings()
          }
        },
      )
    }
  }
  entries.firstOrNull { it.stableId == reviewedStableId }?.let { entry ->
    GatewaySwitchReviewDialog(
      gatewayName = entry.displayName,
      address = savedGatewayAddress(viewModel.gatewaySettingsEntry(entry, discovered)),
      currentName = focused?.displayName,
      onCancel = { reviewedStableId = null },
      onConnect = { address -> viewModel.switchToReviewedGateway(entry.stableId, address, fromSidebar = true).also { if (it) reviewedStableId = null } },
    )
  }
}

private fun savedGatewayCount(count: Int): String = if (count == 1) nativeString("1 gateway") else nativeString("\$count gateways", count)

private fun pickerStatus(connection: GatewayConnectionDisplay): String =
  when {
    connection.isConnected && connection.statusText.equals("connected", ignoreCase = true) -> nativeString("Connected")
    connection.statusText.contains("connecting", ignoreCase = true) -> nativeString("Reconnecting")
    else -> gatewayStatusLabel(connection)
  }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun GatewayPickerSheet(
  geometry: FoldAwareSheetState,
  entries: List<GatewayRegistryEntry>,
  focusedStableId: String?,
  connection: GatewayConnectionDisplay,
  selectionEnabled: Boolean,
  onDismiss: () -> Unit,
  onSelect: (String) -> Unit,
  onAdd: () -> Unit,
  openSettings: () -> Unit,
) {
  var query by rememberSaveable { mutableStateOf("") }
  val filter = query.trim()
  val visible = entries.filter { it.displayName.contains(filter, ignoreCase = true) || it.address.contains(filter, ignoreCase = true) }
  val repeatedNames =
    entries
      .groupingBy { it.displayName }
      .eachCount()
      .filterValues { it > 1 }
      .keys
  val density = LocalDensity.current
  var fullHeight by remember { mutableStateOf(0.dp) }
  val openedWith = remember { entries.size }
  val keepHeight = filter.isNotEmpty() || entries.size != openedWith
  // Surface also adds inherited tonal elevation, so zero elevation alone is insufficient.
  CompositionLocalProvider(LocalTonalElevationEnabled provides false) {
    ModalBottomSheet(
      modifier = Modifier.foldAwareSheet(geometry),
      onDismissRequest = onDismiss,
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      sheetGesturesEnabled = false,
      shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
      containerColor = ClawTheme.colors.surfaceRaised,
      tonalElevation = 0.dp,
      contentColor = ClawTheme.colors.text,
      contentWindowInsets = { WindowInsets.safeDrawing },
      dragHandle = {
        ClawSheetHandle(
          Modifier.semantics {
            dismiss {
              onDismiss()
              true
            }
          },
        )
      },
    ) {
      CompositionLocalProvider(LocalDensity provides density) {
        // Search and Gateways added meanwhile keep the height the sheet opened with. Resizing
        // the content under the native fold host can leave its previous sheet offset.
        BoxWithConstraints(
          Modifier
            .fillMaxWidth()
            .heightIn(max = 620.dp)
            .then(if (keepHeight) Modifier.height(fullHeight) else Modifier.onSizeChanged { fullHeight = with(density) { it.height.toDp() } })
            .testTag("gateway-picker-sheet"),
        ) {
          // A short pane, such as one above the keyboard, scrolls the title and actions with the results.
          val scrollControls = maxHeight < 320.dp * density.fontScale
          val header: @Composable () -> Unit = { ClawSheetHeader(nativeString("Gateway"), onClose = onDismiss) }
          val footer: @Composable () -> Unit = {
            ClawFooter {
              ClawTextButton(text = nativeString("Manage"), onClick = openSettings)
              ClawSecondaryButton(text = nativeString("Add Gateway"), onClick = onAdd, icon = ImageVector.vectorResource(R.drawable.ic_symbol_add))
            }
          }
          Column {
            if (!scrollControls) header()
            LazyColumn(
              modifier = Modifier.fillMaxWidth().weight(1f, fill = keepHeight).testTag("gateway-picker-list"),
              contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
            ) {
              if (scrollControls) item(key = "header") { header() }
              item(key = "search") {
                ClawSearchField(
                  value = query,
                  onValueChange = { query = it },
                  placeholder = nativeString("Search gateways"),
                  modifier = Modifier.padding(8.dp).testTag("gateway-picker-search"),
                  containerColor = ClawTheme.colors.surfacePressed,
                )
              }
              if (visible.isEmpty()) {
                item(key = "empty") { ClawEmptyState(title = nativeString("No gateways found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off)) }
              }
              items(visible, key = GatewayRegistryEntry::stableId) { entry ->
                val selected = entry.stableId == focusedStableId
                val status = if (selected) pickerStatus(connection) else nativeString("Available")
                ClawRow(
                  title = entry.displayName,
                  modifier =
                    Modifier
                      .clip(RoundedCornerShape(ClawTheme.radii.card))
                      .selectable(selected = selected, enabled = selectionEnabled, role = Role.RadioButton) { onSelect(entry.stableId) }
                      .semantics { if (selected) stateDescription = status },
                  detail = if (entry.displayName in repeatedNames) "$status · ${entry.address}" else status,
                  icon = ImageVector.vectorResource(if (selected) R.drawable.ic_symbol_sensors else R.drawable.ic_symbol_computer),
                  horizontalPadding = 16.dp,
                  trailing =
                    if (selected) {
                      { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) }
                    } else {
                      null
                    },
                )
              }
              if (scrollControls) item(key = "footer") { footer() }
            }
            if (!scrollControls) footer()
          }
        }
      }
    }
  }
}

@Composable
private fun GatewayStatus(
  connection: GatewayConnectionDisplay,
  palette: SidebarPalette,
  modifier: Modifier = Modifier,
) {
  Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
    Box(
      Modifier
        .size(6.dp)
        .clip(CircleShape)
        .background(if (connection.isConnected) ClawTheme.colors.success else palette.muted)
        .clearAndSetSemantics {},
    )
    Text(
      gatewayStatusLabel(connection),
      modifier = Modifier.weight(1f, fill = false),
      style = ClawTheme.type.caption,
      color = palette.muted,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
  }
}
