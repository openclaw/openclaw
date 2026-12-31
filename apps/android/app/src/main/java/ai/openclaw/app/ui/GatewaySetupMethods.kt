package ai.openclaw.app.ui

import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeText
import android.Manifest
import android.content.ClipboardManager
import android.content.Intent
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.app.ActivityCompat
import androidx.core.net.toUri
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.common.InputImage

internal enum class SetupMethodPage {
  Methods,
  Guide,
  Scan,
  Image,
  Code,
}

internal enum class SetupCodeSource(
  val endpointSource: GatewayEndpointInputSource,
) {
  Scanner(GatewayEndpointInputSource.QR_SCAN),
  Image(GatewayEndpointInputSource.QR_SCAN),
  Entry(GatewayEndpointInputSource.SETUP_CODE),
}

/** Why a setup code was refused. Without a [text], [otherCode] tells another product's code from an image with none. */
internal data class SetupCodeRejection(
  val text: NativeText? = null,
  val otherCode: Boolean = false,
)

internal fun setupCodeRejection(
  error: GatewayEndpointValidationError?,
  source: SetupCodeSource,
): SetupCodeRejection =
  when (error) {
    GatewayEndpointValidationError.INSECURE_REMOTE_URL,
    GatewayEndpointValidationError.IPV6_ZONE_ID_UNSUPPORTED,
    -> SetupCodeRejection(gatewayEndpointValidationText(error, source.endpointSource))

    GatewayEndpointValidationError.INVALID_URL -> SetupCodeRejection(otherCode = true)

    null -> SetupCodeRejection()
  }

/** Where the person is among the ways to provide a setup code. The code itself is never saved. */
internal class GatewaySetupMethodsState(
  pages: List<SetupMethodPage> = listOf(SetupMethodPage.Methods),
  private var pickImage: Boolean = false,
) {
  var pages by mutableStateOf(pages)
    private set
  var code by mutableStateOf("")
    private set
  var rejection by mutableStateOf<SetupCodeRejection?>(null)
    private set
  var cameraFailed by mutableStateOf(false)
    private set

  // A result belongs to the page that asked for it; leaving that page makes it stale.
  internal var reading by mutableStateOf<Any?>(null)

  val page: SetupMethodPage get() = pages.last()

  fun open(page: SetupMethodPage) {
    retireResults()
    pages = pages.filterNot { it == page } + page
  }

  fun back(): Boolean {
    if (pages.size == 1) return false
    retireResults()
    pages = pages.dropLast(1)
    return true
  }

  /** Starts over at [page], keeping the methods list behind it and no earlier code. */
  fun restart(page: SetupMethodPage) {
    retireResults()
    code = ""
    pages = listOf(SetupMethodPage.Methods, page).distinct()
  }

  fun editCode(value: String) {
    code = value
    rejection = null
  }

  fun reject(value: SetupCodeRejection) {
    reading = null
    rejection = value
  }

  fun failCamera() {
    cameraFailed = true
  }

  fun retryScan() = retireResults()

  /** True once, for an addition that starts at the image picker. Coming back to this page must not reopen it. */
  fun takeImageRequest(): Boolean = pickImage.also { pickImage = false }

  private fun retireResults() {
    reading = null
    rejection = null
    cameraFailed = false
  }

  companion object {
    private const val PICK_IMAGE = "pick-image"
    val Saver =
      listSaver<GatewaySetupMethodsState, String>(
        save = { state -> state.pages.map { it.name } + listOfNotNull(PICK_IMAGE.takeIf { state.pickImage }) },
        restore = { saved -> GatewaySetupMethodsState((saved - PICK_IMAGE).map(SetupMethodPage::valueOf), PICK_IMAGE in saved) },
      )
  }
}

/**
 * Every way to provide a setup code, shared by first use and by adding another Gateway.
 * [onSetupCode] receives a code this phone can use; nothing is saved or connected here.
 */
@Composable
internal fun GatewaySetupMethods(
  state: GatewaySetupMethodsState,
  onBack: () -> Unit,
  onManual: () -> Unit,
  onSetupCode: (String, SetupCodeSource) -> Unit,
  modifier: Modifier = Modifier,
  reviewing: Boolean = false,
) {
  val context = LocalContext.current
  val activity = LocalActivity.current
  val scanner = remember { createSetupBarcodeScanner() }
  var active by remember { mutableStateOf(true) }
  var cameraGranted by remember { mutableStateOf(context.hasPermission(Manifest.permission.CAMERA)) }
  var cameraBlocked by remember { mutableStateOf(false) }
  var cameraRefused by remember { mutableStateOf(false) }

  fun cameraNeedsRationale() = activity != null && ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.CAMERA)

  DisposableEffect(scanner) {
    onDispose {
      active = false
      state.reading = null
      scanner.close()
    }
  }
  RefreshOnResume(LocalLifecycleOwner.current, context) {
    cameraGranted = context.hasPermission(Manifest.permission.CAMERA)
    if (cameraGranted) cameraBlocked = false
  }
  val permission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      cameraGranted = granted
      cameraBlocked = !granted && activity != null && cameraRefused && !cameraNeedsRationale()
      cameraRefused = !granted
    }

  fun accept(
    result: GatewayScannedSetupCodeResult?,
    source: SetupCodeSource,
  ) {
    val code = result?.setupCode
    if (code == null) {
      if (source == SetupCodeSource.Image) state.open(SetupMethodPage.Image)
      state.reject(setupCodeRejection(result?.error, source))
    } else {
      state.retryScan()
      onSetupCode(code, source)
    }
  }

  val gallery =
    rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
      if (!active || uri == null) return@rememberLauncherForActivityResult
      val request = Any()
      state.reading = request

      fun finish(result: GatewayScannedSetupCodeResult?) {
        if (active && state.reading === request) accept(result, SetupCodeSource.Image)
      }
      val image = runCatching { InputImage.fromFilePath(context, uri) }.getOrNull()
      if (image == null) {
        finish(null)
        return@rememberLauncherForActivityResult
      }
      scanner
        .process(image)
        .addOnSuccessListener { barcodes -> finish(resolveScannedSetupCodeResult(barcodes.asSequence().map { it.rawValue })) }
        .addOnFailureListener { finish(null) }
    }
  val pickImage = { gallery.launch("image/*") }
  LaunchedEffect(state) { if (state.takeImageRequest()) pickImage() }

  when (state.page) {
    SetupMethodPage.Methods -> {
      SetupMethodsScreen(
        reading = state.reading != null,
        onBack = onBack,
        onGuide = { state.open(SetupMethodPage.Guide) },
        onScan = { state.open(SetupMethodPage.Scan) },
        onChooseImage = pickImage,
        onEnterCode = { state.open(SetupMethodPage.Code) },
        onManual = onManual,
        modifier = modifier,
      )
    }

    SetupMethodPage.Guide -> {
      SetupGuideScreen(onBack = onBack, onScan = { state.open(SetupMethodPage.Scan) }, modifier = modifier)
    }

    SetupMethodPage.Scan -> {
      SetupScanScreen(
        cameraGranted = cameraGranted,
        cameraBlocked = cameraBlocked,
        cameraFailed = state.cameraFailed,
        rejection = state.rejection,
        reading = state.reading != null,
        scanner = scanner.takeUnless { reviewing },
        onBack = onBack,
        onAllowCamera = {
          cameraRefused = cameraRefused || cameraNeedsRationale()
          permission.launch(Manifest.permission.CAMERA)
        },
        onOpenSettings = { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:${context.packageName}".toUri())) },
        onResult = { if (active && state.page == SetupMethodPage.Scan && !reviewing) accept(it, SetupCodeSource.Scanner) },
        onCameraError = { if (active) state.failCamera() },
        onRetry = state::retryScan,
        onChooseImage = pickImage,
        onEnterCode = { state.open(SetupMethodPage.Code) },
        modifier = modifier,
      )
    }

    SetupMethodPage.Image -> {
      SetupImageScreen(
        rejection = state.rejection,
        reading = state.reading != null,
        onBack = onBack,
        onChooseImage = pickImage,
        onEnterCode = { state.open(SetupMethodPage.Code) },
        modifier = modifier,
      )
    }

    SetupMethodPage.Code -> {
      SetupCodeScreen(
        code = state.code,
        rejection = state.rejection,
        onBack = onBack,
        onCodeChange = state::editCode,
        onPaste = {
          val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip
          if (clip != null && clip.itemCount > 0) {
            state.editCode(
              clip
                .getItemAt(0)
                .coerceToText(context)
                .toString()
                .trim(),
            )
          }
        },
        onContinue = { accept(resolveScannedSetupCodeResult(state.code), SetupCodeSource.Entry) },
        onGetNewCode = { state.open(SetupMethodPage.Guide) },
        modifier = modifier,
      )
    }
  }
}

internal val setupCodeNotAccepted = nativeText("Code not accepted")
