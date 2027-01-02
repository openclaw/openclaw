package ai.openclaw.app.ui

import ai.openclaw.app.LocationAccess
import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.locationModeAfterBackgroundSettings
import ai.openclaw.app.readAndroidAccess
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import android.Manifest
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.lifecycle.compose.LocalLifecycleOwner

/** Chooses when the agent may ask for location, separately from how exact the answer is. */
@Composable
internal fun LocationSettingsScreen(
  viewModel: MainViewModel,
  onOpenAndroidPermissions: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val locationMode by viewModel.locationMode.collectAsState()
  val locationPreciseEnabled by viewModel.locationPreciseEnabled.collectAsState()
  val backgroundLocationAvailable = SensitiveFeatureConfig.backgroundLocationEnabled
  var access by remember { mutableStateOf(readAndroidAccess(context)) }
  var pendingLocationModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var pendingAlwaysPreviousModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var awaitingBackgroundSettings by rememberSaveable { mutableStateOf(false) }
  var showBackgroundLocationExplanation by rememberSaveable { mutableStateOf(false) }
  var pendingPreciseLocation by rememberSaveable { mutableStateOf(false) }
  val locationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
      access = readAndroidAccess(context)
      val foregroundGranted = hasLocationPermission(context)
      val fineGranted = context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)
      if (pendingPreciseLocation) {
        pendingPreciseLocation = false
        viewModel.setLocationPreciseEnabled(fineGranted)
        return@rememberLauncherForActivityResult
      }

      val requestedMode = LocationMode.fromRawValue(pendingLocationModeRaw)
      pendingLocationModeRaw = null
      when (requestedMode) {
        LocationMode.WhileUsing -> {
          viewModel.setLocationMode(if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off)
        }

        LocationMode.Always -> {
          if (foregroundGranted) {
            viewModel.setLocationMode(LocationMode.WhileUsing)
            showBackgroundLocationExplanation = true
          } else {
            viewModel.setLocationMode(LocationMode.Off)
            pendingAlwaysPreviousModeRaw = null
          }
        }

        LocationMode.Off -> {}
      }
      viewModel.setLocationPreciseEnabled(fineGranted)
    }

  RefreshOnResume(LocalLifecycleOwner.current, context, awaitingBackgroundSettings, pendingAlwaysPreviousModeRaw) {
    access = readAndroidAccess(context)
    if (awaitingBackgroundSettings && pendingAlwaysPreviousModeRaw != null) {
      viewModel.setLocationMode(
        locationModeAfterBackgroundSettings(
          previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw),
          foregroundGranted = access.location != LocationAccess.None,
          backgroundGranted = access.backgroundLocation,
        ),
      )
      awaitingBackgroundSettings = false
      pendingAlwaysPreviousModeRaw = null
      showBackgroundLocationExplanation = false
    }
  }

  fun requestLocationPermissions() {
    locationPermissionLauncher.launch(
      arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
    )
  }

  fun setLocationAccess(mode: LocationMode) {
    when (mode) {
      LocationMode.Off -> {
        viewModel.setLocationMode(LocationMode.Off)
      }

      LocationMode.WhileUsing -> {
        if (hasLocationPermission(context)) {
          viewModel.setLocationMode(LocationMode.WhileUsing)
        } else {
          pendingLocationModeRaw = mode.rawValue
          requestLocationPermissions()
        }
      }

      LocationMode.Always -> {
        if (!backgroundLocationAvailable) return
        if (hasLocationPermission(context) && hasBackgroundLocationPermission(context)) {
          viewModel.setLocationMode(LocationMode.Always)
          return
        }
        pendingAlwaysPreviousModeRaw = locationMode.rawValue
        if (hasLocationPermission(context)) {
          showBackgroundLocationExplanation = true
        } else {
          pendingLocationModeRaw = mode.rawValue
          requestLocationPermissions()
        }
      }
    }
  }

  fun setPreciseLocation(checked: Boolean) {
    if (!checked || context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)) {
      viewModel.setLocationPreciseEnabled(checked)
    } else {
      pendingPreciseLocation = true
      requestLocationPermissions()
    }
  }

  fun cancelBackgroundLocationRequest() {
    viewModel.setLocationMode(
      locationModeAfterBackgroundSettings(
        previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw),
        foregroundGranted = hasLocationPermission(context),
        backgroundGranted = hasBackgroundLocationPermission(context),
      ),
    )
    pendingAlwaysPreviousModeRaw = null
    awaitingBackgroundSettings = false
    showBackgroundLocationExplanation = false
  }

  if (showBackgroundLocationExplanation) {
    BackHandler(onBack = ::cancelBackgroundLocationRequest)
    BackgroundLocationPage(
      gatewayName = rememberActiveGatewayName(viewModel),
      onOpenSettings = {
        awaitingBackgroundSettings = true
        openAppPermissionSettings(context)
      },
      onCancel = ::cancelBackgroundLocationRequest,
    )
    return
  }

  SettingsPage(title = nativeString("Location"), onBack = onBack) {
    SettingsGroup(nativeString("Location requests"), exclusive = true) {
      locationModeOptions(backgroundLocationAvailable).forEach { mode ->
        SettingsRadioRow(
          title = mode.displayLabel,
          selected = mode == locationMode,
          onClick = { setLocationAccess(mode) },
          detail = nativeString("Requires background access").takeIf { mode == LocationMode.Always },
        )
      }
    }
    SettingsGroup {
      if (locationMode != LocationMode.Off) {
        SettingsSwitchRow(
          title = nativeString("Precise location"),
          checked = locationPreciseEnabled,
          onCheckedChange = ::setPreciseLocation,
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_my_location),
        )
      }
      SettingsRow(
        title = nativeString("Android app permissions"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_settings),
        detail =
          when {
            access.location == LocationAccess.None -> nativeString("Not allowed")
            access.backgroundLocation -> nativeString("Allowed all the time")
            else -> nativeString("Allowed while using the app")
          },
        onClick = onOpenAndroidPermissions,
      )
    }
  }
}

@Composable
private fun BackgroundLocationPage(
  gatewayName: String,
  onOpenSettings: () -> Unit,
  onCancel: () -> Unit,
) {
  val context = LocalContext.current
  val backgroundPermissionLabel =
    remember(context) {
      resolvedBackgroundPermissionLabel(context.packageManager.backgroundPermissionOptionLabel.toString())
    }
  SettingsPage(
    title = nativeString("Location"),
    onBack = onCancel,
    footer = {
      ClawTextButton(text = nativeString("Cancel"), onClick = onCancel)
      ClawSecondaryButton(text = nativeString("Open settings"), onClick = onOpenSettings)
    },
  ) {
    SettingsPrompt(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_location_on),
      title = nativeString("Allow background location?"),
      text = nativeString("\$gatewayName can request your location while OpenClaw is in the background. Android shows an ongoing notification.", gatewayName),
    )
    SettingsCopy(nativeString("In Android settings, choose “\$backgroundPermissionLabel”.", backgroundPermissionLabel))
  }
}

internal fun locationModeOptions(backgroundLocationAvailable: Boolean): List<LocationMode> = LocationMode.entries.filter { backgroundLocationAvailable || it != LocationMode.Always }

internal val LocationMode.displayLabel: String
  get() =
    when (this) {
      LocationMode.Off -> nativeString("Off")
      LocationMode.WhileUsing -> nativeString("While using")
      LocationMode.Always -> nativeString("Always")
    }

internal fun resolvedBackgroundPermissionLabel(platformLabel: String): String = platformLabel.trim().ifEmpty { nativeString("Allow all the time") }

/** Returns true when either fine or coarse location is available to settings callers. */
internal fun hasLocationPermission(context: Context): Boolean =
  context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
    context.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION)

private fun hasBackgroundLocationPermission(context: Context): Boolean = context.hasPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
