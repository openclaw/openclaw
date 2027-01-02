package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import com.google.mlkit.vision.barcode.BarcodeScanner

@Composable
internal fun SetupScanScreen(
  cameraGranted: Boolean,
  cameraBlocked: Boolean,
  cameraFailed: Boolean,
  rejection: SetupCodeRejection?,
  reading: Boolean,
  scanner: BarcodeScanner?,
  onBack: () -> Unit,
  onAllowCamera: () -> Unit,
  onOpenSettings: () -> Unit,
  onResult: (GatewayScannedSetupCodeResult) -> Unit,
  onCameraError: () -> Unit,
  onRetry: () -> Unit,
  onChooseImage: () -> Unit,
  onEnterCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val live = cameraGranted && !cameraFailed && rejection == null
  ConnectPage(
    title = nativeString("Scan QR code"),
    onBack = onBack,
    modifier = modifier,
    primary =
      if (live) {
        null
      } else {
        { fill ->
          when {
            !cameraGranted && cameraBlocked -> ClawPrimaryButton(nativeString("Open settings"), onOpenSettings, fill)
            !cameraGranted -> ClawPrimaryButton(nativeString("Allow camera"), onAllowCamera, fill)
            rejection != null -> ClawPrimaryButton(nativeString("Scan again"), onRetry, fill)
            else -> ClawPrimaryButton(nativeString("Try again"), onRetry, fill)
          }
        }
      },
  ) {
    when {
      !cameraGranted && cameraBlocked -> {
        ConnectHeading(
          ImageVector.vectorResource(R.drawable.ic_symbol_no_photography),
          nativeString("Camera access blocked"),
          nativeString("Allow camera access for OpenClaw in Android settings."),
        )
      }

      !cameraGranted -> {
        ConnectHeading(
          ImageVector.vectorResource(R.drawable.ic_symbol_photo_camera),
          nativeString("Use the camera?"),
          nativeString("OpenClaw needs the camera to scan the code on your computer."),
        )
      }

      rejection != null -> {
        ConnectHeading(
          ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner),
          if (rejection.text == null) nativeString("Not an OpenClaw code") else setupCodeNotAccepted.resolveNativeText(),
          rejection.text?.resolveNativeText() ?: nativeString("Run openclaw qr on the Gateway computer and scan the code it shows."),
        )
      }

      cameraFailed -> {
        ConnectHeading(
          ImageVector.vectorResource(R.drawable.ic_symbol_no_photography),
          nativeString("Camera unavailable"),
          nativeString("Choose an image or enter the setup code."),
        )
      }

      else -> {
        SetupQrFinder(scanner = scanner, reading = reading, onResult = onResult, onCameraError = onCameraError)
        ConnectNote(nativeString("Point the camera at the code on your computer."))
      }
    }
    SetupCodeAlternatives(onChooseImage, onEnterCode)
  }
}

@Composable
internal fun SetupImageScreen(
  rejection: SetupCodeRejection?,
  reading: Boolean,
  onBack: () -> Unit,
  onChooseImage: () -> Unit,
  onEnterCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Setup image"),
    onBack = onBack,
    modifier = modifier,
    primary = { fill ->
      ClawPrimaryButton(
        text = nativeString("Choose another image"),
        onClick = onChooseImage,
        modifier = fill,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library),
        loading = reading,
        enabled = !reading,
      )
    },
  ) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_image_not_supported),
      when {
        rejection?.text != null -> setupCodeNotAccepted.resolveNativeText()
        rejection?.otherCode == true -> nativeString("Not an OpenClaw code")
        else -> nativeString("No setup code found")
      },
      when {
        rejection?.text != null -> rejection.text.resolveNativeText()
        rejection?.otherCode == true -> nativeString("Run openclaw qr on the Gateway computer and choose an image of the code it shows.")
        else -> nativeString("Choose a clear image that shows the entire QR code.")
      },
    )
    EnterSetupCodeRow(onEnterCode)
  }
}

@Composable
internal fun SetupCodeAlternatives(
  onChooseImage: () -> Unit,
  onEnterCode: () -> Unit,
) {
  ClawRow(nativeString("Choose an image"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_photo_library), onClick = onChooseImage)
  EnterSetupCodeRow(onEnterCode)
}

@Composable
internal fun EnterSetupCodeRow(onEnterCode: () -> Unit) {
  ClawRow(nativeString("Enter setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard), onClick = onEnterCode)
}
