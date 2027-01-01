package ai.openclaw.app.ui

import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.hasPermission
import ai.openclaw.app.hasPhotoReadPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.locationModeAfterBackgroundSettings
import ai.openclaw.app.photoReadPermissionsForRequest
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawSegmentedControl
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

@Composable
internal fun PhoneCapabilitiesScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val cameraEnabled by viewModel.cameraEnabled.collectAsState()
  val locationMode by viewModel.locationMode.collectAsState()
  val locationPreciseEnabled by viewModel.locationPreciseEnabled.collectAsState()
  val preventSleep by viewModel.preventSleep.collectAsState()
  val installedAppsSharingEnabled by viewModel.installedAppsSharingEnabled.collectAsState()
  val photosAvailable = remember { SensitiveFeatureConfig.photosEnabled }
  val backgroundLocationAvailable = remember { SensitiveFeatureConfig.backgroundLocationEnabled }
  val photoPermissions = remember { photoReadPermissionsForRequest() }
  var photosGranted by remember { mutableStateOf(photosAvailable && hasPhotoReadPermission(context)) }
  var pendingLocationModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var pendingAlwaysPreviousModeRaw by rememberSaveable { mutableStateOf<String?>(null) }
  var awaitingBackgroundSettings by rememberSaveable { mutableStateOf(false) }
  var showBackgroundLocationExplanation by rememberSaveable { mutableStateOf(false) }
  var showInstalledAppsDisclosure by rememberSaveable { mutableStateOf(false) }
  var pendingPreciseLocation by rememberSaveable { mutableStateOf(false) }
  val platformBackgroundPermissionLabel =
    remember(context) {
      context.packageManager.backgroundPermissionOptionLabel.toString()
    }
  val backgroundPermissionLabel = resolvedBackgroundPermissionLabel(platformBackgroundPermissionLabel)
  val cameraPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.setCameraEnabled(granted)
    }
  val locationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
      val foregroundGranted = hasLocationPermission(context)
      val fineGranted = context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)
      if (pendingPreciseLocation) {
        pendingPreciseLocation = false
        viewModel.setLocationPreciseEnabled(fineGranted)
        if (foregroundGranted && locationMode == LocationMode.Off) {
          viewModel.setLocationMode(LocationMode.WhileUsing)
        }
        return@rememberLauncherForActivityResult
      }

      val requestedMode = LocationMode.fromRawValue(pendingLocationModeRaw)
      pendingLocationModeRaw = null
      when (requestedMode) {
        LocationMode.WhileUsing -> {
          viewModel.setLocationMode(
            if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off,
          )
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
  val photoPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
      photosGranted = photosAvailable && hasPhotoReadPermission(context)
    }

  RefreshOnResume(
    lifecycleOwner,
    context,
    photosAvailable,
    backgroundLocationAvailable,
    locationMode,
    awaitingBackgroundSettings,
    pendingAlwaysPreviousModeRaw,
  ) {
    photosGranted = photosAvailable && hasPhotoReadPermission(context)
    val foregroundGranted = hasLocationPermission(context)
    val backgroundGranted = hasBackgroundLocationPermission(context)
    if (awaitingBackgroundSettings && pendingAlwaysPreviousModeRaw != null) {
      val previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw)
      viewModel.setLocationMode(
        locationModeAfterBackgroundSettings(
          previousMode = previousMode,
          foregroundGranted = foregroundGranted,
          backgroundGranted = backgroundGranted,
        ),
      )
      awaitingBackgroundSettings = false
      pendingAlwaysPreviousModeRaw = null
    } else if (
      locationMode == LocationMode.Always &&
      (!backgroundLocationAvailable || !foregroundGranted || !backgroundGranted)
    ) {
      viewModel.setLocationMode(
        if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off,
      )
    } else if (locationMode == LocationMode.WhileUsing && !foregroundGranted) {
      viewModel.setLocationMode(LocationMode.Off)
    }
  }

  fun setCameraAccess(checked: Boolean) {
    if (!checked || context.hasPermission(Manifest.permission.CAMERA)) {
      viewModel.setCameraEnabled(checked)
    } else {
      cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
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
    if (!checked) {
      viewModel.setLocationPreciseEnabled(false)
      return
    }
    if (context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)) {
      viewModel.setLocationPreciseEnabled(true)
      if (locationMode == LocationMode.Off) {
        viewModel.setLocationMode(LocationMode.WhileUsing)
      }
    } else {
      pendingPreciseLocation = true
      requestLocationPermissions()
    }
  }

  fun setPhotoAccess(checked: Boolean) {
    if (checked && !hasPhotoReadPermission(context)) {
      photoPermissionLauncher.launch(photoPermissions.toTypedArray())
    } else {
      openAppPermissionSettings(context)
    }
  }

  fun setInstalledAppsSharing(checked: Boolean) {
    if (checked) {
      showInstalledAppsDisclosure = true
    } else {
      viewModel.revokeInstalledAppsDisclosureConsent()
    }
  }

  SettingsDetailFrame(subtitle = nativeString("Choose what this phone can share."), route = SettingsRoute.PhoneCapabilities, onBack = onBack) {
    SettingsTogglePanel(
      rows =
        listOfNotNull(
          SettingsToggleRow(nativeString("Camera"), nativeString("Allow camera tools when requested."), Icons.Default.CameraAlt, cameraEnabled, ::setCameraAccess),
          SettingsToggleRow(nativeString("Precise Location"), nativeString("Share precise location while location is enabled."), Icons.Default.LocationOn, locationPreciseEnabled, ::setPreciseLocation),
          if (photosAvailable) {
            SettingsToggleRow(
              nativeString("Photos"),
              if (photosGranted) nativeString("Selected or full photo access granted.") else nativeString("Allow photo library access."),
              Icons.Default.Image,
              photosGranted,
              ::setPhotoAccess,
            )
          } else {
            null
          },
          SettingsToggleRow(
            nativeString("Installed Apps"),
            if (installedAppsSharingEnabled) nativeString("OpenClaw can list launcher-visible apps.") else nativeString("App list stays on this phone."),
            Icons.Default.Storage,
            installedAppsSharingEnabled,
            ::setInstalledAppsSharing,
          ),
          SettingsToggleRow(nativeString("Keep Awake"), nativeString("Keep the node available during active work."), Icons.Default.Bolt, preventSleep, viewModel::setPreventSleep),
        ),
    )
    if (SensitiveFeatureConfig.accessibilityControlEnabled) {
      FlavorPhoneCapabilitiesSettings(viewModel)
    }
    ClawPanel(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(text = nativeString("Location"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      ClawSegmentedControl(
        options = locationModeOptions(backgroundLocationAvailable),
        selected = locationMode,
        onSelect = ::setLocationAccess,
        optionLabel = { it.displayLabel },
      )
      if (backgroundLocationAvailable) {
        Text(
          text = nativeString("Always allows requested location checks while OpenClaw is in the background; Android shows this in the persistent node notification."),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }

  if (showInstalledAppsDisclosure) {
    InstalledAppsDisclosureDialog(
      onDismiss = { showInstalledAppsDisclosure = false },
      onAgree = {
        showInstalledAppsDisclosure = false
        viewModel.grantInstalledAppsDisclosureConsent()
      },
    )
  }

  if (showBackgroundLocationExplanation) {
    fun cancelBackgroundLocationRequest() {
      val previousMode = LocationMode.fromRawValue(pendingAlwaysPreviousModeRaw)
      viewModel.setLocationMode(
        locationModeAfterBackgroundSettings(
          previousMode = previousMode,
          foregroundGranted = hasLocationPermission(context),
          backgroundGranted = hasBackgroundLocationPermission(context),
        ),
      )
      pendingAlwaysPreviousModeRaw = null
      showBackgroundLocationExplanation = false
    }

    AppConfirmationDialog(
      onDismiss = ::cancelBackgroundLocationRequest,
      title = nativeString("Allow background location?"),
      confirmLabel = nativeString("Open Settings"),
      dismissLabel = nativeString("Not Now"),
      onConfirm = {
        showBackgroundLocationExplanation = false
        awaitingBackgroundSettings = true
        openAppPermissionSettings(context)
      },
      text = {
        Text(
          nativeString(
            "OpenClaw only checks location when your paired Gateway requests it. On the next Android screen, choose \$backgroundPermissionLabel to allow checks while the app is in the background.",
            backgroundPermissionLabel,
          ),
        )
      },
    )
  }
}

@Composable
private fun InstalledAppsDisclosureDialog(
  onDismiss: () -> Unit,
  onAgree: () -> Unit,
) {
  AppConfirmationDialog(
    onDismiss = onDismiss,
    title = nativeString("Share installed app information?"),
    confirmLabel = nativeString("Agree and Enable"),
    dismissLabel = nativeString("Not Now"),
    onConfirm = onAgree,
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(
          nativeString("OpenClaw collects and sends the names, package IDs, and status of apps visible on this phone when your paired OpenClaw Gateway asks for them. This lets your assistant answer questions and take actions using installed apps."),
        )
        Text(
          nativeString("Your phone sends this information to your Gateway, not to a server run by OpenClaw. Your Gateway may include it in requests to the AI provider you chose."),
        )
      }
    },
  )
}

internal fun locationModeOptions(backgroundLocationAvailable: Boolean): List<LocationMode> = LocationMode.entries.filter { backgroundLocationAvailable || it != LocationMode.Always }

private val LocationMode.displayLabel: String
  get() =
    when (this) {
      LocationMode.Off -> nativeString("Off")
      LocationMode.WhileUsing -> nativeString("While Using")
      LocationMode.Always -> nativeString("Always")
    }

internal fun resolvedBackgroundPermissionLabel(platformLabel: String): String = platformLabel.trim().ifEmpty { nativeString("Allow all the time") }

/** Returns true when either fine or coarse location is available to settings callers. */
internal fun hasLocationPermission(context: Context): Boolean =
  context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
    context.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION)

private fun hasBackgroundLocationPermission(context: Context): Boolean = context.hasPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)

private fun openAppPermissionSettings(context: Context) {
  val intent =
    Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
  context.startActivity(intent)
}
