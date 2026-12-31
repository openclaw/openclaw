package ai.openclaw.app.ui

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import android.os.SystemClock
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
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

internal fun createSetupBarcodeScanner(): BarcodeScanner =
  BarcodeScanning.getClient(
    BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build(),
  )

/** Another code passing through the frame is ignored; one that stays there needs an explanation. */
internal class SteadyOtherCode(
  private val settleMs: Long = 1_000L,
) {
  private var since: Long? = null

  fun observe(
    otherCode: Boolean,
    nowMs: Long,
  ): Boolean {
    if (!otherCode) {
      since = null
      return false
    }
    val start = since ?: nowMs.also { since = it }
    return nowMs - start >= settleMs
  }
}

/** The live camera with a square guide. Without a [scanner] it stays closed. */
@Composable
internal fun SetupQrFinder(
  scanner: BarcodeScanner?,
  reading: Boolean,
  onResult: (GatewayScannedSetupCodeResult) -> Unit,
  onCameraError: () -> Unit,
) {
  BoxWithConstraints(SettingsMargin(top = 12.dp, bottom = 12.dp).then(Modifier.fillMaxWidth())) {
    val height = ((maxWidth + 16.dp) * 0.65f).coerceIn(190.dp, 320.dp)
    Box(
      Modifier
        .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
        .fillMaxWidth()
        .height(height)
        .clip(RoundedCornerShape(24.dp))
        .background(ClawTheme.colors.text),
      contentAlignment = Alignment.Center,
    ) {
      if (scanner != null) QrCameraPreview(scanner = scanner, paused = reading, onResult = onResult, onCameraError = onCameraError)
      Canvas(Modifier.fillMaxSize()) {
        val side = size.height * 0.76f
        val topLeft = Offset((size.width - side) / 2, (size.height - side) / 2)
        val radius = CornerRadius(24.dp.toPx())
        val guide = Path().apply { addRoundRect(RoundRect(Rect(topLeft, Size(side, side)), radius)) }
        clipPath(guide, ClipOp.Difference) { drawRect(Color.Black.copy(alpha = 0.4f)) }
        drawPath(guide, Color.Black.copy(alpha = 0.6f), style = Stroke(4.dp.toPx()))
        val inset = 1.dp.toPx()
        drawRoundRect(Color.White, topLeft + Offset(inset, inset), Size(side - 2 * inset, side - 2 * inset), CornerRadius(23.dp.toPx()), Stroke(2.dp.toPx()))
      }
      if (reading) {
        Box(Modifier.size(36.dp).background(Color.Black.copy(alpha = 0.73f), CircleShape), contentAlignment = Alignment.Center) {
          ClawSpinner(contentDescription = nativeString("Reading code"), color = Color.White)
        }
      }
    }
  }
}

@Composable
private fun QrCameraPreview(
  scanner: BarcodeScanner,
  paused: Boolean,
  onResult: (GatewayScannedSetupCodeResult) -> Unit,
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
  val otherCode = remember { SteadyOtherCode() }
  // A chosen image keeps its turn: a live frame must not answer while it is still being read.
  SideEffect { scanActive.set(!paused) }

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
            otherCode = otherCode,
            onResult = onResult,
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
  otherCode: SteadyOtherCode,
  onResult: (GatewayScannedSetupCodeResult) -> Unit,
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
      val result = resolveScannedSetupCodeResult(barcodes.asSequence().map { it.rawValue })
      val settled = otherCode.observe(result != null && result.setupCode == null, SystemClock.elapsedRealtime())
      if (result != null && (result.setupCode != null || settled) && scanActive.get() && handledScan.compareAndSet(false, true)) {
        onResult(result)
      }
    }.addOnCompleteListener {
      processingFrame.set(false)
      imageProxy.close()
    }
}
