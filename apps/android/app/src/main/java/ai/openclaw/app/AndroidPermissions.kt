package ai.openclaw.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat

internal fun Context.hasPermission(permission: String): Boolean = ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

internal enum class LocationAccess {
  None,
  Approximate,
  Precise,
}

/** What Android currently allows this app to use. It never implies that the agent may use it too. */
internal data class AndroidAccess(
  val camera: Boolean,
  val microphone: Boolean,
  val location: LocationAccess,
  val backgroundLocation: Boolean,
  val photos: PhotoAccess,
)

internal fun readAndroidAccess(context: Context): AndroidAccess {
  val location =
    when {
      context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) -> LocationAccess.Precise
      context.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION) -> LocationAccess.Approximate
      else -> LocationAccess.None
    }
  return AndroidAccess(
    camera = context.hasPermission(Manifest.permission.CAMERA),
    microphone = context.hasPermission(Manifest.permission.RECORD_AUDIO),
    location = location,
    backgroundLocation = location != LocationAccess.None && context.hasPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
    photos = readPhotoAccess(context),
  )
}
