package ai.openclaw.app.ui

import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.hasPermission
import ai.openclaw.app.hasPhotoReadPermission
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.locationModeAfterBackgroundSettings
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.photoReadPermissionsForRequest
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.ActivityCompat
import androidx.core.net.toUri
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** One permission row plus launcher callback for onboarding's final setup step. */
internal enum class PermissionRowId(
  val title: NativeText,
  val subtitle: NativeText,
  val icon: Int,
  private val permissions: List<String> = emptyList(),
) {
  Voice(nativeText("Microphone"), nativeText("Transcribe voice prompts"), R.drawable.ic_symbol_mic_none, listOf(Manifest.permission.RECORD_AUDIO)),
  Camera(nativeText("Camera"), nativeText("Take photos and videos"), R.drawable.ic_symbol_photo_camera, listOf(Manifest.permission.CAMERA)),
  Location(nativeText("Location"), nativeText("Read this phone’s location"), R.drawable.ic_symbol_location_on, listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)),
  Photos(nativeText("Photos"), nativeText("Read recent photos"), R.drawable.ic_symbol_photo_library),
  Contacts(nativeText("Contacts"), nativeText("Find contact details"), R.drawable.ic_symbol_person, requiredContactPermissions),
  Calendar(nativeText("Calendar"), nativeText("Read and edit events"), R.drawable.ic_symbol_calendar_month, requiredCalendarPermissions),
  Notifications(nativeText("Notifications"), nativeText("Show alerts"), R.drawable.ic_symbol_notifications),
  NotificationListener(nativeText("Notification access"), nativeText("Not included in Request all"), R.drawable.ic_symbol_notifications_active),
  Motion(nativeText("Motion"), nativeText("Share steps and activity"), R.drawable.ic_symbol_directions_walk, listOf(Manifest.permission.ACTIVITY_RECOGNITION)),
  Sms(nativeText("SMS"), nativeText("Requires Gateway opt-in"), R.drawable.ic_symbol_sms, listOf(Manifest.permission.SEND_SMS, Manifest.permission.READ_SMS)),
  CallLog(nativeText("Call log"), nativeText("Access call history"), R.drawable.ic_symbol_call, listOf(Manifest.permission.READ_CALL_LOG)),
  ;

  val runtimePermissions: List<String>
    get() =
      when (this) {
        Photos -> photoReadPermissionsForRequest()
        Notifications -> if (Build.VERSION.SDK_INT >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()
        else -> permissions
      }
}

internal data class PermissionRowModel(
  val id: PermissionRowId,
  val granted: Boolean,
  val subtitle: NativeText = id.subtitle,
  val blocked: Boolean = false,
  val onClick: (() -> Unit)? = null,
)

/** Permission screen model plus a commit hook that persists granted feature toggles. */
internal class PermissionState(
  val rows: List<PermissionRowModel>,
  val requiresNodeApprovalAfterApply: Boolean,
  val requesting: Boolean,
  val canRequestAll: Boolean,
  val requestAll: () -> Unit,
  val requestPermission: (List<String>) -> Unit,
  val cancelRequest: () -> Unit,
  val requestError: NativeText?,
  val applyToViewModel: () -> Unit,
)

private val requiredContactPermissions = listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
private val requiredCalendarPermissions = listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

internal fun initialDeviceCapabilityEnabled(
  savedCapabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): Boolean = savedCapabilityEnabled && androidPermissionGranted

/** Android access and agent access are separate; a granted permission alone does not share the camera or location. */
private fun deviceCapabilitySubtitle(
  id: PermissionRowId,
  capabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): NativeText = if (androidPermissionGranted && !capabilityEnabled) nativeText("Allowed on Android, not shared with agents") else id.subtitle

internal fun deviceCapabilityAfterRowTap(
  currentCapabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): Boolean? = if (androidPermissionGranted) !currentCapabilityEnabled else null

internal fun permissionChangesRequireNodeApproval(
  currentCameraEnabled: Boolean,
  requestedCameraEnabled: Boolean,
  currentLocationMode: LocationMode,
  requestedLocationMode: LocationMode,
  currentSmsGranted: Boolean,
  requestedSmsGranted: Boolean,
): Boolean =
  currentCameraEnabled != requestedCameraEnabled ||
    currentLocationMode != requestedLocationMode ||
    currentSmsGranted != requestedSmsGranted

/** Builds permission rows and applies granted feature toggles after onboarding. */
@Composable
internal fun rememberPermissionState(
  context: Context,
  viewModel: MainViewModel,
): PermissionState {
  val currentCameraEnabled by viewModel.cameraEnabled.collectAsState()
  val currentLocationMode by viewModel.locationMode.collectAsState()
  var microphoneGranted by rememberSaveable { mutableStateOf(context.hasPermission(Manifest.permission.RECORD_AUDIO)) }
  var cameraPermissionGranted by remember { mutableStateOf(context.hasPermission(Manifest.permission.CAMERA)) }
  var cameraGranted by rememberSaveable { mutableStateOf(initialDeviceCapabilityEnabled(currentCameraEnabled, cameraPermissionGranted)) }

  var locationPermissionGranted by remember { mutableStateOf(hasLocationPermission(context)) }
  var locationGranted by rememberSaveable {
    mutableStateOf(initialDeviceCapabilityEnabled(currentLocationMode != LocationMode.Off, locationPermissionGranted))
  }
  val photosPermissions = photoReadPermissionsForRequest()
  var photosGranted by rememberSaveable { mutableStateOf(hasPhotoReadPermission(context)) }
  var photosLimited by remember { mutableStateOf(hasOnlySelectedPhotos(context)) }
  var blockedRows by rememberSaveable(stateSaver = blockedRowsSaver) { mutableStateOf(emptySet<PermissionRowId>()) }
  // Android reports a dismissed prompt and a permanent refusal the same way, so one such answer proves nothing.
  var unclearRows by rememberSaveable(stateSaver = blockedRowsSaver) { mutableStateOf(emptySet<PermissionRowId>()) }
  var contactsGranted by rememberSaveable {
    mutableStateOf(requiredContactPermissions.all { permission -> context.hasPermission(permission) })
  }
  var calendarGranted by rememberSaveable {
    mutableStateOf(requiredCalendarPermissions.all { permission -> context.hasPermission(permission) })
  }
  var notificationsGranted by rememberSaveable {
    mutableStateOf(Build.VERSION.SDK_INT < 33 || context.hasPermission(Manifest.permission.POST_NOTIFICATIONS))
  }
  var notificationListenerGranted by rememberSaveable { mutableStateOf(DeviceNotificationListenerService.isAccessEnabled(context)) }
  val photosAvailable = SensitiveFeatureConfig.photosEnabled
  val motionAvailable = remember(context) { hasMotionCapabilities(context) }
  val smsAvailable =
    remember(context) {
      SensitiveFeatureConfig.smsEnabled &&
        context.packageManager?.hasSystemFeature(PackageManager.FEATURE_TELEPHONY) == true
    }
  val currentSmsGranted =
    !smsAvailable ||
      (
        context.hasPermission(Manifest.permission.SEND_SMS) &&
          context.hasPermission(Manifest.permission.READ_SMS)
      )
  val callLogAvailable = SensitiveFeatureConfig.callLogEnabled
  var motionGranted by rememberSaveable { mutableStateOf(!motionAvailable || context.hasPermission(Manifest.permission.ACTIVITY_RECOGNITION)) }
  var smsReadGranted by rememberSaveable { mutableStateOf(context.hasPermission(Manifest.permission.READ_SMS)) }
  var smsSendGranted by rememberSaveable { mutableStateOf(context.hasPermission(Manifest.permission.SEND_SMS)) }
  val smsGranted = !smsAvailable || (smsReadGranted && smsSendGranted)
  var callLogGranted by rememberSaveable { mutableStateOf(!callLogAvailable || context.hasPermission(Manifest.permission.READ_CALL_LOG)) }
  val lifecycleOwner = LocalLifecycleOwner.current
  val activity = LocalActivity.current
  val requestScope = rememberCoroutineScope()
  val requester = (context.applicationContext as NodeApp).permissionRequester
  var requestJob by remember { mutableStateOf<Job?>(null) }
  var requestError by remember { mutableStateOf<NativeText?>(null) }

  RefreshOnResume(lifecycleOwner, context) {
    microphoneGranted = context.hasPermission(Manifest.permission.RECORD_AUDIO)
    cameraPermissionGranted = context.hasPermission(Manifest.permission.CAMERA)
    locationPermissionGranted = hasLocationPermission(context)
    cameraGranted = cameraGranted && cameraPermissionGranted
    locationGranted = locationGranted && locationPermissionGranted
    photosGranted = hasPhotoReadPermission(context)
    photosLimited = hasOnlySelectedPhotos(context)
    contactsGranted = requiredContactPermissions.all { context.hasPermission(it) }
    calendarGranted = requiredCalendarPermissions.all { context.hasPermission(it) }
    notificationsGranted = Build.VERSION.SDK_INT < 33 || context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)
    notificationListenerGranted = DeviceNotificationListenerService.isAccessEnabled(context)
    motionGranted = !motionAvailable || context.hasPermission(Manifest.permission.ACTIVITY_RECOGNITION)
    smsReadGranted = context.hasPermission(Manifest.permission.READ_SMS)
    smsSendGranted = context.hasPermission(Manifest.permission.SEND_SMS)
    callLogGranted = !callLogAvailable || context.hasPermission(Manifest.permission.READ_CALL_LOG)
  }

  fun applyPermissionResult(
    permissions: Map<String, Boolean>,
    isBatch: Boolean,
  ) {
    cameraPermissionGranted = context.hasPermission(Manifest.permission.CAMERA)
    locationPermissionGranted = hasLocationPermission(context)
    microphoneGranted = permissions[Manifest.permission.RECORD_AUDIO] ?: microphoneGranted
    if (!isBatch) {
      cameraGranted = permissions[Manifest.permission.CAMERA] ?: cameraGranted
      locationGranted =
        permissions[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
        permissions[Manifest.permission.ACCESS_COARSE_LOCATION] == true ||
        locationGranted
    }
    cameraGranted = cameraGranted && cameraPermissionGranted
    locationGranted = locationGranted && locationPermissionGranted
    photosGranted = hasPhotoReadPermission(context) || photosPermissions.any { permissions[it] == true }
    contactsGranted =
      mergedRequiredPermissionGrantState(
        permissions = permissions,
        requiredPermissions = requiredContactPermissions,
        currentlyGranted = { permission -> context.hasPermission(permission) },
      )
    calendarGranted =
      mergedRequiredPermissionGrantState(
        permissions = permissions,
        requiredPermissions = requiredCalendarPermissions,
        currentlyGranted = { permission -> context.hasPermission(permission) },
      )
    notificationsGranted =
      if (Build.VERSION.SDK_INT >= 33) {
        permissions[Manifest.permission.POST_NOTIFICATIONS] ?: notificationsGranted
      } else {
        true
      }
    motionGranted = permissions[Manifest.permission.ACTIVITY_RECOGNITION] ?: motionGranted
    smsReadGranted = permissions[Manifest.permission.READ_SMS] ?: context.hasPermission(Manifest.permission.READ_SMS)
    smsSendGranted = permissions[Manifest.permission.SEND_SMS] ?: context.hasPermission(Manifest.permission.SEND_SMS)
    callLogGranted = permissions[Manifest.permission.READ_CALL_LOG] ?: callLogGranted
  }

  fun request(
    permissions: List<String>,
    isBatch: Boolean = false,
  ) {
    if (requestJob?.isActive == true) return
    requestError = null
    val requested = PermissionRowId.entries.filter { row -> row.runtimePermissions.any(permissions::contains) }
    val refusedBefore = requested.filter { row -> activity != null && row.runtimePermissions.any { ActivityCompat.shouldShowRequestPermissionRationale(activity, it) } }
    requestJob =
      requestScope.launch {
        try {
          val result =
            requester.requestIfMissing(
              permissions,
              // User-driven setup keeps prompts serialized until a result or leaving setup.
              timeoutMs = Long.MAX_VALUE,
              showSettingsOnDenial = !isBatch,
            )
          applyPermissionResult(result, isBatch)
          photosLimited = hasOnlySelectedPhotos(context)
          val unanswered = requested.filter { row -> androidBlocksPermission(activity, row.runtimePermissions) }.toSet()
          blockedRows = blockedRows - requested.toSet() + unanswered.filter { it in refusedBefore || it in unclearRows }
          unclearRows = unclearRows - requested.toSet() + unanswered
        } catch (error: CancellationException) {
          throw error
        } catch (_: Exception) {
          requestError = nativeText("Could not request permissions. Try again or continue without access.")
        } finally {
          if (requestJob === coroutineContext[Job]) requestJob = null
        }
      }
  }

  val rows =
    listOfNotNull(
      PermissionRowModel(PermissionRowId.Voice, microphoneGranted),
      PermissionRowModel(
        PermissionRowId.Camera,
        cameraGranted,
        deviceCapabilitySubtitle(PermissionRowId.Camera, cameraGranted, cameraPermissionGranted),
      ) {
        val nextCapabilityEnabled =
          deviceCapabilityAfterRowTap(
            currentCapabilityEnabled = cameraGranted,
            androidPermissionGranted = context.hasPermission(Manifest.permission.CAMERA),
          )
        if (nextCapabilityEnabled != null) {
          cameraGranted = nextCapabilityEnabled
        } else {
          request(PermissionRowId.Camera.runtimePermissions)
        }
      },
      PermissionRowModel(
        PermissionRowId.Location,
        locationGranted,
        deviceCapabilitySubtitle(PermissionRowId.Location, locationGranted, locationPermissionGranted),
      ) {
        val nextCapabilityEnabled = deviceCapabilityAfterRowTap(locationGranted, hasLocationPermission(context))
        if (nextCapabilityEnabled != null) {
          locationGranted = nextCapabilityEnabled
        } else {
          request(PermissionRowId.Location.runtimePermissions)
        }
      },
      if (photosAvailable) {
        PermissionRowModel(PermissionRowId.Photos, photosGranted, if (photosLimited) nativeText("Selected photos only") else PermissionRowId.Photos.subtitle)
      } else {
        null
      },
      PermissionRowModel(PermissionRowId.Contacts, contactsGranted),
      PermissionRowModel(PermissionRowId.Calendar, calendarGranted),
      PermissionRowModel(PermissionRowId.Notifications, notificationsGranted),
      PermissionRowModel(PermissionRowId.NotificationListener, notificationListenerGranted) {
        openNotificationListenerSettings(context)
      },
      if (motionAvailable) PermissionRowModel(PermissionRowId.Motion, motionGranted) else null,
      if (smsAvailable) {
        PermissionRowModel(
          PermissionRowId.Sms,
          granted = smsGranted,
          subtitle =
            when {
              smsReadGranted && !smsSendGranted -> nativeText("Read allowed, sending not allowed")
              smsSendGranted && !smsReadGranted -> nativeText("Sending allowed, read not allowed")
              else -> PermissionRowId.Sms.subtitle
            },
        )
      } else {
        null
      },
      if (callLogAvailable) PermissionRowModel(PermissionRowId.CallLog, callLogGranted) else null,
    ).map { row ->
      if (row.id in blockedRows && row.id.runtimePermissions.none(context::hasPermission)) {
        row.copy(subtitle = nativeText("Blocked in Android settings"), blocked = true, onClick = context::openAppSettings)
      } else {
        row
      }
    }

  val requestedLocationMode =
    locationModeAfterBackgroundSettings(
      previousMode = currentLocationMode.takeUnless { it == LocationMode.Off } ?: LocationMode.WhileUsing,
      foregroundGranted = locationGranted,
      backgroundGranted =
        currentLocationMode == LocationMode.Always &&
          SensitiveFeatureConfig.backgroundLocationEnabled &&
          context.hasPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
    )

  val batchPermissions =
    rows
      .filterNot { row ->
        when (row.id) {
          PermissionRowId.Camera -> cameraPermissionGranted
          PermissionRowId.Location -> locationPermissionGranted
          else -> row.granted
        }
      }.flatMap { it.id.runtimePermissions }

  return PermissionState(
    rows = rows,
    requesting = requestJob?.isActive == true,
    canRequestAll = batchPermissions.isNotEmpty(),
    requestAll = { request(batchPermissions, isBatch = true) },
    requestPermission = { request(it) },
    cancelRequest = { requestJob?.cancel() },
    requestError = requestError,
    requiresNodeApprovalAfterApply =
      permissionChangesRequireNodeApproval(
        currentCameraEnabled = currentCameraEnabled,
        requestedCameraEnabled = cameraGranted,
        currentLocationMode = currentLocationMode,
        requestedLocationMode = requestedLocationMode,
        currentSmsGranted = currentSmsGranted,
        requestedSmsGranted = smsGranted,
      ),
    applyToViewModel = {
      requestJob?.cancel()
      viewModel.setCameraEnabled(cameraGranted)
      viewModel.setLocationMode(requestedLocationMode)
      viewModel.setNotificationForwardingEnabled(notificationListenerGranted && viewModel.notificationForwardingEnabled.value)
    },
  )
}

/** Permission results cover only the requested group; other entries use current system state. */
internal fun mergedRequiredPermissionGrantState(
  permissions: Map<String, Boolean>,
  requiredPermissions: List<String>,
  currentlyGranted: (String) -> Boolean,
): Boolean = requiredPermissions.all { permission -> permissions[permission] ?: currentlyGranted(permission) }

/** Returns true when Android exposes any motion sensor that can back node motion commands. */
private fun hasMotionCapabilities(context: Context): Boolean {
  val sensorManager = context.getSystemService(SensorManager::class.java) ?: return false
  return sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) != null ||
    sensorManager.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) != null ||
    sensorManager.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR) != null
}

private val blockedRowsSaver =
  listSaver<Set<PermissionRowId>, String>(save = { rows -> rows.map { it.name } }, restore = { names -> names.map(PermissionRowId::valueOf).toSet() })

/** After a refusal Android stops asking; only its settings can change the answer. */
private fun androidBlocksPermission(
  activity: Activity?,
  permissions: List<String>,
): Boolean = activity != null && permissions.none { activity.hasPermission(it) || ActivityCompat.shouldShowRequestPermissionRationale(activity, it) }

private fun hasOnlySelectedPhotos(context: Context): Boolean =
  Build.VERSION.SDK_INT >= 34 &&
    context.hasPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) &&
    !context.hasPermission(Manifest.permission.READ_MEDIA_IMAGES)

internal fun Context.openAppSettings() {
  startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:$packageName".toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

@Composable
internal fun PermissionSetupScreen(
  permissionState: PermissionState,
  onBack: () -> Unit,
  onContinue: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  var explainNotificationAccess by rememberSaveable { mutableStateOf(false) }
  if (explainNotificationAccess) {
    BackHandler { explainNotificationAccess = false }
    NotificationAccessScreen(
      onNotNow = { explainNotificationAccess = false },
      onOpenSettings = {
        explainNotificationAccess = false
        openNotificationListenerSettings(context)
      },
      modifier = modifier,
    )
    return
  }
  val primaryIds = listOf(PermissionRowId.Notifications, PermissionRowId.Voice, PermissionRowId.Camera, PermissionRowId.Location)
  val rows = permissionState.rows.associateBy { it.id }
  val additional = permissionState.rows.filterNot { it.id in primaryIds || it.id == PermissionRowId.NotificationListener }
  ConnectPage(
    title = nativeString("Permissions"),
    onBack = onBack,
    modifier = modifier,
    secondary =
      if (permissionState.requesting || permissionState.canRequestAll) {
        { fill ->
          if (permissionState.requesting) {
            ClawSecondaryButton(text = nativeString("Requesting"), onClick = {}, modifier = fill, enabled = false, loading = true)
          } else {
            ClawTextButton(text = nativeString("Request all"), onClick = permissionState.requestAll, modifier = fill)
          }
        }
      } else {
        null
      },
    primary = { ClawPrimaryButton(text = nativeString("Continue"), onClick = onContinue, modifier = it) },
  ) {
    ConnectNote(nativeString("All permissions are optional. Agents need separate access to the camera and location."))
    permissionState.requestError?.let { ConnectError(it.resolveNativeText()) }
    primaryIds.mapNotNull(rows::get).forEach { PermissionRow(it, permissionState) }
    if (additional.isNotEmpty()) {
      ConnectLabel(nativeString("Additional features"))
      additional.forEach { PermissionRow(it, permissionState) }
    }
    rows[PermissionRowId.NotificationListener]?.let { row ->
      ConnectLabel(nativeString("Special access"))
      ClawRow(
        title = row.id.title.resolveNativeText(),
        detail = row.subtitle.resolveNativeText(),
        icon = ImageVector.vectorResource(row.id.icon),
        trailing = if (row.granted) ({ PermissionAllowedIcon() }) else null,
        onClick = { explainNotificationAccess = true },
      )
    }
  }
}

@Composable
private fun PermissionRow(
  row: PermissionRowModel,
  state: PermissionState,
) {
  val title = row.id.title.resolveNativeText()
  val onClick = row.onClick ?: { state.requestPermission(row.id.runtimePermissions) }.takeUnless { row.granted }
  val allowed = nativeString("Allowed")
  ClawRow(
    title = title,
    detail = row.subtitle.resolveNativeText(),
    icon = ImageVector.vectorResource(row.id.icon),
    modifier = if (row.granted) Modifier.semantics(mergeDescendants = true) { stateDescription = allowed } else Modifier,
    trailing =
      when {
        row.granted -> ({ PermissionAllowedIcon() })
        state.requesting -> null
        else -> ({ Text(if (row.blocked) nativeString("Open settings") else nativeString("Allow"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold, lineHeight = 21.sp), color = ClawTheme.colors.accent) })
      },
    onClick = onClick.takeUnless { state.requesting },
  )
}

@Composable
private fun PermissionAllowedIcon() {
  Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(22.dp), tint = ClawTheme.colors.success)
}

/** Reading other apps' notifications is a separate Android setting, never part of the permission batch. */
@Composable
private fun NotificationAccessScreen(
  onNotNow: () -> Unit,
  onOpenSettings: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Notification access"),
    onBack = onNotNow,
    modifier = modifier,
    secondary = { ClawTextButton(text = nativeString("Not now"), onClick = onNotNow, modifier = it) },
    primary = { ClawPrimaryButton(text = nativeString("Open settings"), onClick = onOpenSettings, modifier = it) },
  ) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_notifications),
      nativeString("Read notifications?"),
      nativeString("Allow access in Android settings to let OpenClaw read other apps’ notifications. Choose which previews to forward in OpenClaw’s Notifications settings."),
    )
  }
}
