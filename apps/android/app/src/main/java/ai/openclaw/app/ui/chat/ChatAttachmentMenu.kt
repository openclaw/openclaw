package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.LocationCaptureManager
import ai.openclaw.app.node.LocationDisclosure
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.foldAwareSheet
import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import java.util.Locale

/** One owner-bound opening; external results still pass through the composer's media leases. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatAddSheet(
  opening: ChatModelPickerSession,
  admit: () -> Boolean,
  onDismiss: () -> Unit,
  onOpenCamera: () -> Unit,
  onBrowseGallery: () -> Unit,
  onPickFile: () -> Unit,
  onLocation: (String) -> Unit,
  onOpenSkills: () -> Unit,
  onOpenConnectors: (() -> Unit)?,
  connectorsAllowed: Int?,
  onOpenBranches: (() -> Unit)?,
) {
  var locating by remember { mutableStateOf(false) }
  val location = if (locating) rememberLocationPreview() else null
  ClawSheet(
    title = if (locating) nativeString("Location") else nativeString("Add"),
    onDismissRequest = onDismiss,
    modifier = Modifier.foldAwareSheet(opening.geometry),
    onBack = if (locating) ({ if (admit()) locating = false }) else null,
    footer = location?.let { preview -> { LocationPreviewAction(preview) { if (admit()) onLocation(it) } } },
  ) {
    // Inside the sheet, so system Back reaches its window before the sheet closes.
    BackHandler(enabled = locating) { if (admit()) locating = false }
    if (location != null) {
      LocationPreviewRow(location)
    } else {
      AddRow(R.drawable.ic_symbol_photo_camera, nativeString("Camera")) { if (admit()) onOpenCamera() }
      AddRow(R.drawable.ic_symbol_photo_library, nativeString("Photos and videos")) { if (admit()) onBrowseGallery() }
      AddRow(R.drawable.ic_symbol_folder_open, nativeString("Files")) { if (admit()) onPickFile() }
      AddRow(R.drawable.ic_symbol_location_on, nativeString("Location")) { if (admit()) locating = true }
      HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
      AddRow(R.drawable.ic_symbol_code, nativeString("Use a skill")) { if (admit()) onOpenSkills() }
      onOpenConnectors?.let { open ->
        AddRow(R.drawable.ic_symbol_extension, nativeString("Connectors"), connectorsAllowed?.let { nativeString("\$count allowed", it) }) { if (admit()) open() }
      }
      onOpenBranches?.let { open -> AddRow(R.drawable.ic_symbol_account_tree, nativeString("Branches")) { if (admit()) open() } }
    }
  }
}

@Composable
private fun AddRow(
  @DrawableRes icon: Int,
  title: String,
  value: String? = null,
  onClick: () -> Unit,
) {
  ClawRow(title, value = value, icon = ImageVector.vectorResource(icon), horizontalPadding = 16.dp, onClick = onClick)
}

/** A position held for review. Nothing reaches the draft until the person adds it. */
internal class LocationPreview(
  private val scope: CoroutineScope,
  private val disclosure: LocationDisclosure,
  private val hasPermission: () -> Boolean,
  private val requestPermission: () -> Unit,
) {
  sealed interface State {
    data object Locating : State

    data object Failed : State

    data object Denied : State

    data class Ready(
      val link: String,
      val precise: Boolean,
    ) : State
  }

  var state by mutableStateOf<State>(State.Locating)
    private set
  private var capture: Job? = null

  fun start() {
    if (capture?.isActive == true) return
    state = State.Locating
    if (hasPermission()) locate() else requestPermission()
  }

  fun permissionResult(granted: Boolean) {
    if (granted) locate() else state = State.Denied
  }

  private fun locate() {
    capture =
      scope.launch {
        state =
          try {
            val fix = disclosure.getLocation(maxAgeMs = 60_000, timeoutMs = 15_000)
            State.Ready(
              link = String.format(Locale.ROOT, "https://www.google.com/maps?q=%.6f,%.6f", fix.location.latitude, fix.location.longitude),
              precise = fix.isPrecise,
            )
          } catch (_: TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
            State.Failed
          } catch (error: CancellationException) {
            throw error
          } catch (_: Exception) {
            State.Failed
          }
      }
  }
}

@Composable
internal fun rememberLocationPreview(): LocationPreview {
  val app = LocalContext.current.applicationContext as NodeApp
  val scope = rememberCoroutineScope()

  fun granted(permission: String) = ContextCompat.checkSelfPermission(app, permission) == PackageManager.PERMISSION_GRANTED
  var preview by remember { mutableStateOf<LocationPreview?>(null) }
  val permission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      preview?.permissionResult(result.values.any { it })
    }
  return remember(app, scope) {
    LocationPreview(
      scope = scope,
      disclosure =
        LocationDisclosure(
          preciseEnabled = { app.prefs.locationPreciseEnabled.value },
          hasFinePermission = { granted(Manifest.permission.ACCESS_FINE_LOCATION) },
          capture = LocationCaptureManager(app)::getLocation,
        ),
      hasPermission = { granted(Manifest.permission.ACCESS_COARSE_LOCATION) },
      requestPermission = { permission.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)) },
    ).also { preview = it }
  }.also { LaunchedEffect(it) { it.start() } }
}

@Composable
internal fun LocationPreviewRow(preview: LocationPreview) {
  ClawRow(
    title = nativeString("Current location"),
    modifier = Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    detail =
      when (val state = preview.state) {
        LocationPreview.State.Locating -> nativeString("Getting location…")
        LocationPreview.State.Failed -> nativeString("Could not get your location. Check device location settings and try again.")
        LocationPreview.State.Denied -> nativeString("Location permission is required. Allow it in Android settings or try again.")
        is LocationPreview.State.Ready -> if (state.precise) nativeString("Precise") else nativeString("Approximate")
      },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_location_on),
    horizontalPadding = 16.dp,
  )
}

@Composable
internal fun LocationPreviewAction(
  preview: LocationPreview,
  onAdd: (String) -> Unit,
) {
  val state = preview.state
  if (state == LocationPreview.State.Failed || state == LocationPreview.State.Denied) {
    ClawPrimaryButton(nativeString("Try again"), preview::start)
  } else {
    ClawPrimaryButton(
      text = nativeString("Add location"),
      onClick = { (state as? LocationPreview.State.Ready)?.let { onAdd(it.link) } },
      enabled = state is LocationPreview.State.Ready,
    )
  }
}
