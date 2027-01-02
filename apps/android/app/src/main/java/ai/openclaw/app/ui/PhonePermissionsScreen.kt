package ai.openclaw.app.ui

import ai.openclaw.app.AndroidAccess
import ai.openclaw.app.LocationAccess
import ai.openclaw.app.PhotoAccess
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.photoReadPermissionsForRequest
import ai.openclaw.app.ui.design.ClawSecondaryButton
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource

/** Lists what Android allows. Changes happen in Android settings and never switch on agent access. */
@Composable
internal fun AndroidPermissionsPage(
  access: AndroidAccess,
  photosAvailable: Boolean,
  onManagePhotos: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  SettingsPage(
    title = nativeString("Android permissions"),
    onBack = onBack,
    footer = {
      ClawSecondaryButton(
        text = nativeString("Open app settings"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new),
        onClick = { openAppPermissionSettings(context) },
      )
    },
  ) {
    SettingsGroup("OpenClaw") {
      SettingsRow(
        title = nativeString("Camera"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_camera),
        detail = whileUsingLabel(access.camera),
      )
      SettingsRow(
        title = nativeString("Location"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_location_on),
        detail = locationAccessLabel(access.location, access.backgroundLocation),
      )
      if (photosAvailable) {
        SettingsRow(
          title = nativeString("Photos"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library),
          detail = photoAccessLabel(access.photos),
          action = nativeString("Manage"),
          onClick = onManagePhotos,
        )
      }
      SettingsRow(
        title = nativeString("Microphone"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_mic),
        detail = whileUsingLabel(access.microphone),
      )
    }
    blockedPermissionHint(access, photosAvailable)?.let { SettingsNote(it) }
  }
}

/** Library access for the agent. Attaching a photo to a message uses Android's own picker and does not need it. */
@Composable
internal fun PhotoAccessPage(
  access: PhotoAccess,
  onAccessChange: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  var requested by rememberSaveable { mutableStateOf(false) }
  val launcher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
      requested = true
      onAccessChange()
    }
  SettingsPage(
    title = nativeString("Photos"),
    onBack = onBack,
    footer = {
      ClawSecondaryButton(
        text = nativeString("Manage photos"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new),
        onClick = {
          // Android stops showing its prompt after a refusal, so the second try goes to settings.
          if (access == PhotoAccess.None && !requested) {
            launcher.launch(photoReadPermissionsForRequest().toTypedArray())
          } else {
            openAppPermissionSettings(context)
          }
        },
      )
    },
  ) {
    SettingsGroup {
      SettingsRow(title = photoAccessLabel(access), icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library))
    }
    SettingsCopy(
      when (access) {
        PhotoAccess.None -> nativeString("Allow access to selected photos or the whole library in Android settings.")
        PhotoAccess.Selected -> nativeString("Change the selection or allow access to all photos in Android settings.")
        PhotoAccess.All -> nativeString("Limit access to selected photos or turn it off in Android settings.")
      },
    )
  }
}

internal fun photoAccessLabel(access: PhotoAccess): String =
  when (access) {
    PhotoAccess.None -> nativeString("Not allowed")
    PhotoAccess.Selected -> nativeString("Selected photos")
    PhotoAccess.All -> nativeString("All photos")
  }

private fun whileUsingLabel(granted: Boolean): String = if (granted) nativeString("Allowed while using the app") else nativeString("Not allowed")

internal fun locationAccessLabel(
  access: LocationAccess,
  background: Boolean,
): String {
  val timing = if (background) nativeString("All the time") else nativeString("While using")
  return when (access) {
    LocationAccess.None -> nativeString("Not allowed")
    LocationAccess.Approximate -> listOf(nativeString("Approximate"), timing).joinToString(" · ")
    LocationAccess.Precise -> listOf(nativeString("Precise"), timing).joinToString(" · ")
  }
}

private fun blockedPermissionHint(
  access: AndroidAccess,
  photosAvailable: Boolean,
): String? {
  val hints =
    listOfNotNull(
      nativeString("To use the camera, allow access in Android settings.").takeUnless { access.camera },
      nativeString("To share your location, allow access in Android settings.").takeIf { access.location == LocationAccess.None },
      nativeString("To share photos, allow access in Android settings.").takeIf { photosAvailable && access.photos == PhotoAccess.None },
      nativeString("To use the microphone, allow access in Android settings.").takeUnless { access.microphone },
    )
  return if (hints.size > 1) nativeString("To use what is not allowed, change access in Android settings.") else hints.firstOrNull()
}

internal fun openAppPermissionSettings(context: Context) {
  context.startActivity(
    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
  )
}
