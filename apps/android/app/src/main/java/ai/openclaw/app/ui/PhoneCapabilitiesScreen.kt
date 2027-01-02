package ai.openclaw.app.ui

import ai.openclaw.app.AndroidAccess
import ai.openclaw.app.LocationAccess
import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.readAndroidAccess
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import android.Manifest
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.lifecycle.compose.LocalLifecycleOwner

private enum class PhonePermissionPage {
  Android,
  Photos,
  Location,
  InstalledApps,
  AppControl,
}

@Composable
internal fun PhoneCapabilitiesScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val locationMode by viewModel.locationMode.collectAsState()
  val photosAvailable = SensitiveFeatureConfig.photosEnabled
  var access by remember { mutableStateOf(readAndroidAccess(context)) }
  var pages by rememberSaveable { mutableStateOf(emptyList<PhonePermissionPage>()) }
  val closePage = { pages = pages.dropLast(1) }
  val openPage = { page: PhonePermissionPage -> pages = pages + page }

  RefreshOnResume(LocalLifecycleOwner.current, context, locationMode) {
    access = readAndroidAccess(context)
    // Android can withdraw access at any time; never keep advertising more than it still allows.
    val foregroundGranted = access.location != LocationAccess.None
    if (locationMode == LocationMode.Always && !(SensitiveFeatureConfig.backgroundLocationEnabled && access.backgroundLocation)) {
      viewModel.setLocationMode(if (foregroundGranted) LocationMode.WhileUsing else LocationMode.Off)
    } else if (locationMode == LocationMode.WhileUsing && !foregroundGranted) {
      viewModel.setLocationMode(LocationMode.Off)
    }
  }
  BackHandler(enabled = pages.isNotEmpty(), onBack = closePage)

  rememberSaveableStateHolder().SaveableStateProvider(pages.lastOrNull()?.name ?: "home") {
    when (pages.lastOrNull()) {
      null -> {
        PhonePermissionsHomePage(
          viewModel = viewModel,
          access = access,
          onAccessChange = { access = readAndroidAccess(context) },
          onOpen = openPage,
          onBack = onBack,
        )
      }

      PhonePermissionPage.Android -> {
        AndroidPermissionsPage(access, photosAvailable, onManagePhotos = { openPage(PhonePermissionPage.Photos) }, onBack = closePage)
      }

      PhonePermissionPage.Photos -> {
        PhotoAccessPage(access.photos, onAccessChange = { access = readAndroidAccess(context) }, onBack = closePage)
      }

      PhonePermissionPage.Location -> {
        LocationSettingsScreen(viewModel, onOpenAndroidPermissions = { openPage(PhonePermissionPage.Android) }, onBack = closePage)
      }

      PhonePermissionPage.InstalledApps -> {
        InstalledAppsSharingPage(viewModel, onBack = closePage)
      }

      PhonePermissionPage.AppControl -> {
        FlavorAppControlPage(viewModel, onBack = closePage)
      }
    }
  }
}

@Composable
private fun PhonePermissionsHomePage(
  viewModel: MainViewModel,
  access: AndroidAccess,
  onAccessChange: () -> Unit,
  onOpen: (PhonePermissionPage) -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val cameraEnabled by viewModel.cameraEnabled.collectAsState()
  val locationMode by viewModel.locationMode.collectAsState()
  val installedAppsSharingEnabled by viewModel.installedAppsSharingEnabled.collectAsState()
  var cameraRefused by rememberSaveable { mutableStateOf(false) }
  val cameraPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.setCameraEnabled(granted)
      cameraRefused = !granted
      onAccessChange()
    }

  fun setCameraAccess(checked: Boolean) {
    if (!checked || context.hasPermission(Manifest.permission.CAMERA)) {
      viewModel.setCameraEnabled(checked)
    } else {
      cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
    }
  }

  SettingsPage(title = nativeString("Phone permissions"), onBack = onBack) {
    SettingsGroup(nativeString("Agent access")) {
      SettingsSwitchRow(
        title = nativeString("Camera"),
        checked = cameraEnabled,
        onCheckedChange = ::setCameraAccess,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_camera),
      )
      if (!access.camera && (cameraEnabled || cameraRefused)) {
        ClawStatusStrip(
          text = nativeString("Camera access required"),
          modifier = Modifier.settingsGroupStrip(),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
          actionLabel = nativeString("Set up"),
          onAction = { onOpen(PhonePermissionPage.Android) },
        )
      }
      SettingsRow(
        title = nativeString("Location"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_location_on),
        value = locationMode.displayLabel,
        onClick = { onOpen(PhonePermissionPage.Location) },
      )
      if (SensitiveFeatureConfig.photosEnabled) {
        SettingsRow(
          title = nativeString("Photos"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library),
          detail = photoAccessLabel(access.photos),
          onClick = { onOpen(PhonePermissionPage.Photos) },
        )
      }
      SettingsRow(
        title = nativeString("Installed apps"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_apps),
        value = if (installedAppsSharingEnabled) nativeString("Shared") else nativeString("Off"),
        onClick = { onOpen(PhonePermissionPage.InstalledApps) },
      )
      if (SensitiveFeatureConfig.accessibilityControlEnabled) {
        FlavorAppControlRow(viewModel, onClick = { onOpen(PhonePermissionPage.AppControl) })
      }
    }
    SettingsGroup {
      SettingsRow(
        title = nativeString("Android app permissions"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_settings),
        onClick = { onOpen(PhonePermissionPage.Android) },
      )
    }
  }
}

/** Opening this page shares nothing; only the confirmation does, and the switch takes it back. */
@Composable
private fun InstalledAppsSharingPage(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val shared by viewModel.installedAppsSharingEnabled.collectAsState()
  val gatewayName = rememberActiveGatewayName(viewModel)
  SettingsPage(
    title = nativeString("Installed apps"),
    onBack = onBack,
    footer = {
      if (shared) {
        ClawSecondaryButton(text = nativeString("Done"), onClick = onBack)
      } else {
        ClawTextButton(text = nativeString("Cancel"), onClick = onBack)
        ClawSecondaryButton(text = nativeString("Share app info"), onClick = viewModel::grantInstalledAppsDisclosureConsent)
      }
    },
  ) {
    if (shared) {
      SettingsGroup {
        SettingsSwitchRow(
          title = nativeString("Share installed apps"),
          checked = true,
          onCheckedChange = { viewModel.revokeInstalledAppsDisclosureConsent() },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_apps),
          detail = nativeString("\$gatewayName can request a list of visible apps.", gatewayName),
        )
      }
    } else {
      SettingsPrompt(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_apps),
        title = nativeString("Share installed app information?"),
        text = nativeString("On request, this phone sends \$gatewayName the names, package IDs and status of visible apps.", gatewayName),
      )
      SettingsCopy(nativeString("\$gatewayName may include that information in requests to your AI provider.", gatewayName))
    }
  }
}
