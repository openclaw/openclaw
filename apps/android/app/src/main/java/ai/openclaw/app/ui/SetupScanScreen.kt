package ai.openclaw.app.ui

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal val OnboardingScannerMaxWidth = 360.dp

@Composable
internal fun SetupScanErrorDialog(
  message: String,
  mascotMood: MascotMood,
  onDismiss: () -> Unit,
  onChooseAnotherImage: () -> Unit,
  onEnterSetupCode: () -> Unit,
) {
  FoldAwareDialog(
    onDismissRequest = onDismiss,
    title = nativeString("QR code not accepted"),
  ) {
    Surface(
      modifier = Modifier.fillMaxWidth(),
      shape = RoundedCornerShape(ClawTheme.radii.sheet),
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
    ) {
      Column(
        modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
      ) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          Surface(
            modifier = Modifier.size(38.dp),
            shape = CircleShape,
            color = ClawTheme.colors.warningSoft,
            contentColor = ClawTheme.colors.warning,
          ) {
            Box(contentAlignment = Alignment.Center) {
              Icon(imageVector = Icons.Default.ErrorOutline, contentDescription = null, modifier = Modifier.size(22.dp))
            }
          }
          Text(
            text = nativeString("QR code not accepted"),
            style = ClawTheme.type.title,
            color = ClawTheme.colors.text,
            modifier = Modifier.weight(1f),
          )
        }

        Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
          WelcomeLogo(mood = mascotMood)
        }

        Text(
          text = message,
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )

        Column(verticalArrangement = Arrangement.spacedBy(OnboardingActionGap), modifier = Modifier.fillMaxWidth()) {
          ClawPrimaryButton(
            text = nativeString("Choose another image"),
            icon = Icons.Default.Image,
            onClick = onChooseAnotherImage,
            modifier = Modifier.fillMaxWidth().heightIn(min = OnboardingButtonHeight),
          )
          ClawSecondaryButton(
            text = nativeString("Enter setup code"),
            icon = Icons.Default.QrCode2,
            onClick = onEnterSetupCode,
            modifier = Modifier.fillMaxWidth().heightIn(min = OnboardingButtonHeight),
          )
        }
      }
    }
  }
}

internal fun createSetupBarcodeScanner(): BarcodeScanner =
  BarcodeScanning.getClient(
    BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build(),
  )

@Composable
internal fun SetupQrScanner(
  scannerActive: Boolean,
  cameraPermissionGranted: Boolean,
  scanner: BarcodeScanner,
  onClick: () -> Unit,
  onClose: () -> Unit,
  onRequestCameraPermission: () -> Unit,
  onCodeScanned: (String) -> Unit,
  onCameraError: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val tileShape = RoundedCornerShape(12.dp)

  if (!scannerActive) {
    Surface(
      onClick = onClick,
      modifier = modifier.fillMaxWidth().aspectRatio(1f),
      shape = tileShape,
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
    ) {
      Box(modifier = Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
          Surface(
            modifier = Modifier.size(56.dp),
            shape = CircleShape,
            color = ClawTheme.colors.surfacePressed,
            contentColor = ClawTheme.colors.text,
            border = BorderStroke(1.dp, ClawTheme.colors.border),
          ) {
            Box(contentAlignment = Alignment.Center) {
              Icon(imageVector = Icons.Default.CameraAlt, contentDescription = null, modifier = Modifier.size(28.dp))
            }
          }
          Text(text = nativeString("Scan QR code"), style = ClawTheme.type.title.copy(lineHeight = 25.sp), color = ClawTheme.colors.text, textAlign = TextAlign.Center)
          Text(
            text = nativeString("Open the camera and frame the code from openclaw qr."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
            textAlign = TextAlign.Center,
          )
        }
      }
    }
    return
  }

  Surface(
    modifier = modifier.fillMaxWidth().aspectRatio(1f),
    shape = tileShape,
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
  ) {
    if (cameraPermissionGranted) {
      Box(modifier = Modifier.fillMaxSize()) {
        QrCameraPreview(scanner = scanner, onCodeScanned = onCodeScanned, onCameraError = onCameraError)
        ScannerCloseButton(onClick = onClose, modifier = Modifier.align(Alignment.TopEnd).padding(12.dp))
        Box(
          modifier = Modifier.fillMaxSize().padding(42.dp),
          contentAlignment = Alignment.Center,
        ) {
          Box(
            modifier =
              Modifier
                .fillMaxSize()
                .border(2.dp, ClawTheme.colors.primary, RoundedCornerShape(24.dp)),
          )
        }
        Text(
          text = nativeString("Align the QR code inside the square."),
          style = ClawTheme.type.caption,
          color = Color.White,
          modifier =
            Modifier
              .align(Alignment.BottomCenter)
              .fillMaxWidth()
              .background(Color.Black.copy(alpha = 0.62f))
              .padding(horizontal = 14.dp, vertical = 12.dp),
          textAlign = TextAlign.Center,
        )
      }
    } else {
      Box(modifier = Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        ScannerCloseButton(onClick = onClose, modifier = Modifier.align(Alignment.TopEnd))
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Icon(imageVector = Icons.Default.CameraAlt, contentDescription = null, modifier = Modifier.size(36.dp), tint = ClawTheme.colors.text)
          Text(
            text = nativeString("Camera access is needed to scan the setup QR."),
            style = ClawTheme.type.body,
            color = ClawTheme.colors.textMuted,
            textAlign = TextAlign.Center,
          )
          ClawPrimaryButton(text = nativeString("Allow camera"), icon = Icons.Default.CameraAlt, onClick = onRequestCameraPermission, modifier = Modifier.onboardingActionButton())
        }
      }
    }
  }
}

@Composable
private fun ScannerCloseButton(
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Surface(
    onClick = onClick,
    modifier = modifier.size(40.dp),
    shape = CircleShape,
    color = Color.Black.copy(alpha = 0.68f),
    contentColor = Color.White,
    border = BorderStroke(1.dp, Color.White.copy(alpha = 0.26f)),
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(imageVector = Icons.Default.Close, contentDescription = nativeString("Close scanner"), modifier = Modifier.size(20.dp))
    }
  }
}

@Composable
private fun QrCameraPreview(
  scanner: BarcodeScanner,
  onCodeScanned: (String) -> Unit,
  onCameraError: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val previewView =
    remember {
      PreviewView(context).apply {
        scaleType = PreviewView.ScaleType.FILL_CENTER
      }
    }
  val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
  val processingFrame = remember { AtomicBoolean(false) }
  val handledScan = remember { AtomicBoolean(false) }
  val scanActive = remember { AtomicBoolean(true) }

  DisposableEffect(context, lifecycleOwner, scanner, previewView) {
    scanActive.set(true)
    val cameraProviderFuture = ProcessCameraProvider.getInstance(context)
    var cameraProvider: ProcessCameraProvider? = null
    var preview: Preview? = null
    var analysis: ImageAnalysis? = null
    var disposed = false
    val listener =
      Runnable {
        val provider =
          try {
            cameraProviderFuture.get()
          } catch (_: Exception) {
            if (!disposed) onCameraError()
            return@Runnable
          }
        if (disposed) return@Runnable
        val previewUseCase =
          Preview
            .Builder()
            .build()
            .also { it.surfaceProvider = previewView.surfaceProvider }
        val analysisUseCase =
          ImageAnalysis
            .Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .build()

        analysisUseCase.setAnalyzer(analysisExecutor) { imageProxy ->
          analyzeSetupQrFrame(
            imageProxy = imageProxy,
            scanner = scanner,
            processingFrame = processingFrame,
            handledScan = handledScan,
            scanActive = scanActive,
            onCodeScanned = onCodeScanned,
          )
        }

        try {
          val selector =
            setupQrCameraSelector(provider) ?: run {
              analysisUseCase.clearAnalyzer()
              if (!disposed) onCameraError()
              return@Runnable
            }
          if (disposed) {
            analysisUseCase.clearAnalyzer()
            return@Runnable
          }
          provider.bindToLifecycle(lifecycleOwner, selector, previewUseCase, analysisUseCase)
          if (disposed) {
            analysisUseCase.clearAnalyzer()
            provider.unbind(previewUseCase, analysisUseCase)
            return@Runnable
          }
          cameraProvider = provider
          preview = previewUseCase
          analysis = analysisUseCase
        } catch (_: Exception) {
          analysisUseCase.clearAnalyzer()
          if (!disposed) onCameraError()
        }
      }
    cameraProviderFuture.addListener(listener, ContextCompat.getMainExecutor(context))

    onDispose {
      disposed = true
      scanActive.set(false)
      analysis?.clearAnalyzer()
      val boundUseCases = listOfNotNull<UseCase>(preview, analysis)
      if (boundUseCases.isNotEmpty()) {
        cameraProvider?.unbind(*boundUseCases.toTypedArray())
      }
    }
  }

  DisposableEffect(Unit) {
    onDispose { analysisExecutor.shutdown() }
  }

  AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
}

private fun setupQrCameraSelector(provider: ProcessCameraProvider): CameraSelector? =
  when {
    provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) -> CameraSelector.DEFAULT_BACK_CAMERA
    provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) -> CameraSelector.DEFAULT_FRONT_CAMERA
    else -> null
  }

@androidx.annotation.OptIn(ExperimentalGetImage::class)
private fun analyzeSetupQrFrame(
  imageProxy: ImageProxy,
  scanner: BarcodeScanner,
  processingFrame: AtomicBoolean,
  handledScan: AtomicBoolean,
  scanActive: AtomicBoolean,
  onCodeScanned: (String) -> Unit,
) {
  if (!scanActive.get() || handledScan.get() || !processingFrame.compareAndSet(false, true)) {
    imageProxy.close()
    return
  }
  val mediaImage = imageProxy.image
  if (mediaImage == null) {
    processingFrame.set(false)
    imageProxy.close()
    return
  }

  val inputImage = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
  scanner
    .process(inputImage)
    .addOnSuccessListener { barcodes ->
      val rawValue = resolveScannedSetupCodeResult(barcodes.asSequence().map { it.rawValue })?.setupCode
      if (rawValue != null && scanActive.get() && handledScan.compareAndSet(false, true)) {
        onCodeScanned(rawValue)
      }
    }.addOnCompleteListener {
      processingFrame.set(false)
      imageProxy.close()
    }
}
