package ai.openclaw.app

import android.Manifest
import android.content.Context
import android.os.Build

internal enum class PhotoAccess {
  None,
  Selected,
  All,
}

internal fun photoReadPermissionsForRequest(): List<String> =
  when {
    Build.VERSION.SDK_INT >= 34 -> {
      listOf(
        Manifest.permission.READ_MEDIA_IMAGES,
        Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
      )
    }

    Build.VERSION.SDK_INT >= 33 -> {
      listOf(Manifest.permission.READ_MEDIA_IMAGES)
    }

    else -> {
      listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }
  }

/** The first requested permission covers the whole library; on Android 14 the second covers only chosen photos. */
internal fun readPhotoAccess(context: Context): PhotoAccess {
  val permissions = photoReadPermissionsForRequest()
  return when {
    context.hasPermission(permissions.first()) -> PhotoAccess.All
    permissions.any(context::hasPermission) -> PhotoAccess.Selected
    else -> PhotoAccess.None
  }
}

internal fun hasPhotoReadPermission(context: Context): Boolean = readPhotoAccess(context) != PhotoAccess.None
