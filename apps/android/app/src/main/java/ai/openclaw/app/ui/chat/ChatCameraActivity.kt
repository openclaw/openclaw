package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.R
import ai.openclaw.app.chat.OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.CameraCaptureManager
import ai.openclaw.app.ui.OpenClawAppTheme
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.os.Bundle
import android.view.Surface
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

/** A single user-owned capture; the originating composer owns admission and directory cleanup. */
class ChatCameraActivity : ComponentActivity() {
  companion object {
    const val EXTRA_CAPTURE_ID = "captureId"

    /** The person stepped back to Add instead of closing it. */
    const val RESULT_BACK = RESULT_FIRST_USER
  }

  private enum class Mode { Photo, Video }

  private lateinit var directory: File
  private val preview = Preview.Builder().build()
  private val imageCapture = ImageCapture.Builder().build()
  private val videoCapture =
    VideoCapture.withOutput(
      Recorder
        .Builder()
        .setQualitySelector(QualitySelector.from(Quality.HD, FallbackStrategy.lowerQualityOrHigherThan(Quality.HD)))
        .build(),
    )
  private var provider: ProcessCameraProvider? = null
  private var cameraLease: AutoCloseable? = null
  private var recording by mutableStateOf<Recording?>(null)
  private var retired = false
  private var capturePending = false
  private var mode by mutableStateOf(Mode.Photo)
  private var frontFacing by mutableStateOf(false)
  private var canSwitchCamera by mutableStateOf(false)
  private var ready by mutableStateOf(false)
  private var busy by mutableStateOf(false)
  private var stoppingVideo by mutableStateOf(false)
  private var error by mutableStateOf<String?>(null)
  private var recordedSeconds by mutableLongStateOf(0L)
  private var captured by mutableStateOf<File?>(null)

  private val audioPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      busy = false
      if (!isCurrent()) return@registerForActivityResult
      if (granted) startVideo() else error = nativeString("Microphone permission is required.")
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setResult(RESULT_CANCELED)
    val captureId = intent.getStringExtra(EXTRA_CAPTURE_ID)
    val validId = captureId != null && runCatching { UUID.fromString(captureId).toString() == captureId }.getOrDefault(false)
    val root = File(cacheDir, "chat-camera")
    val requestedDirectory = captureId?.let { File(root, it) }
    if (
      savedInstanceState != null || !validId || requestedDirectory == null || !requestedDirectory.isDirectory ||
      requestedDirectory.canonicalFile.parentFile != root.canonicalFile
    ) {
      retired = true
      finish()
      return
    }
    directory = requestedDirectory
    enableEdgeToEdge()
    setContent {
      val app = application as NodeApp
      OpenClawAppTheme(app.prefs) {
        CameraSheet()
      }
    }
    val future = ProcessCameraProvider.getInstance(this)
    future.addListener(
      {
        if (!retired) {
          try {
            provider = future.get()
            bindCamera()
          } catch (_: Exception) {
            error = nativeString("Could not start the camera.")
          }
        }
      },
      ContextCompat.getMainExecutor(this),
    )
  }

  override fun onStart() {
    super.onStart()
    bindCamera()
  }

  override fun onStop() {
    cancelCapture()
    super.onStop()
  }

  override fun onDestroy() {
    retire()
    super.onDestroy()
  }

  private fun isCurrent(): Boolean = !retired && !isFinishing && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)

  private fun bindCamera() {
    val cameraProvider = provider ?: return
    if (!isCurrent() || busy || captured != null) return
    ready = false
    error = null
    if (cameraLease == null) cameraLease = CameraCaptureManager.tryAcquireCamera()
    if (cameraLease == null) {
      error = nativeString("Camera is busy. Close other camera capture and try again.")
      return
    }
    try {
      var selector = if (frontFacing) CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
      if (!cameraProvider.hasCamera(selector)) {
        selector = if (frontFacing) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
        check(cameraProvider.hasCamera(selector))
        frontFacing = !frontFacing
      }
      canSwitchCamera = cameraProvider.hasCamera(if (frontFacing) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA)
      cameraProvider.unbind(preview, imageCapture, videoCapture)
      val rotation = display?.rotation ?: Surface.ROTATION_0
      preview.targetRotation = rotation
      imageCapture.targetRotation = rotation
      videoCapture.targetRotation = rotation
      cameraProvider.bindToLifecycle(this, selector, preview, if (mode == Mode.Photo) imageCapture else videoCapture)
      ready = true
    } catch (_: Exception) {
      cameraProvider.unbind(preview, imageCapture, videoCapture)
      releaseCamera()
      canSwitchCamera = false
      error = nativeString("Could not start the camera.")
    }
  }

  private fun takePhoto() {
    if (!isCurrent() || !ready || busy) return
    val file = createOutput("photo-", ".jpg") ?: return
    busy = true
    capturePending = true
    error = null
    try {
      imageCapture.targetRotation = display?.rotation ?: Surface.ROTATION_0
      imageCapture.takePicture(
        ImageCapture.OutputFileOptions.Builder(file).build(),
        ContextCompat.getMainExecutor(this),
        object : ImageCapture.OnImageSavedCallback {
          override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
            completeCapture(file, success = true)
          }

          override fun onError(exception: ImageCaptureException) {
            completeCapture(file, success = false)
          }
        },
      )
    } catch (_: Exception) {
      completeCapture(file, success = false)
    }
  }

  private fun requestVideo() {
    if (!isCurrent() || !ready || busy) return
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
      startVideo()
    } else {
      busy = true
      try {
        audioPermission.launch(Manifest.permission.RECORD_AUDIO)
      } catch (_: Exception) {
        busy = false
        error = nativeString("Microphone permission is required.")
      }
    }
  }

  @SuppressLint("MissingPermission")
  private fun startVideo() {
    if (!isCurrent() || !ready || busy || mode != Mode.Video) return
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      error = nativeString("Microphone permission is required.")
      return
    }
    val file = createOutput("video-", ".mp4") ?: return
    busy = true
    capturePending = true
    stoppingVideo = false
    recordedSeconds = 0L
    error = null
    try {
      videoCapture.targetRotation = display?.rotation ?: Surface.ROTATION_0
      val output = FileOutputOptions.Builder(file).setFileSizeLimit(OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES).build()
      recording =
        videoCapture.output
          .prepareRecording(this, output)
          .withAudioEnabled()
          .start(ContextCompat.getMainExecutor(this)) { event ->
            recordedSeconds = TimeUnit.NANOSECONDS.toSeconds(event.recordingStats.recordedDurationNanos)
            if (event is VideoRecordEvent.Finalize) {
              recording = null
              stoppingVideo = false
              val usable = !event.hasError() || event.error == VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED
              completeCapture(file, usable && file.length() <= OUTBOX_MAX_VIDEO_COMMAND_ATTACHMENT_BYTES)
            }
          }
    } catch (_: Exception) {
      recording = null
      completeCapture(file, success = false)
    }
  }

  private fun createOutput(
    prefix: String,
    suffix: String,
  ): File? =
    try {
      File.createTempFile(prefix, suffix, directory)
    } catch (_: Exception) {
      error = nativeString("Could not capture media. Try again.")
      null
    }

  private fun completeCapture(
    file: File,
    success: Boolean,
  ) {
    capturePending = false
    busy = false
    if (!isCurrent() || !success || file.length() == 0L) {
      file.delete()
      if (retired) releaseCamera() else error = nativeString("Could not capture media. Try again.")
      return
    }
    provider?.unbind(preview, imageCapture, videoCapture)
    releaseCamera()
    ready = false
    captured = file
  }

  private fun retake() {
    captured?.delete()
    captured = null
    bindCamera()
  }

  private fun useCapture() {
    val file = captured?.takeIf { isCurrent() } ?: return
    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
    setResult(RESULT_OK, Intent().setData(uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
    retire()
    finish()
  }

  private fun goBack() {
    if (retired) return
    setResult(RESULT_BACK)
    cancelCapture()
  }

  private fun cancelCapture() {
    if (retired) return
    retire()
    finish()
  }

  private fun retire() {
    if (retired) return
    retired = true
    ready = false
    recording?.stop()
    provider?.unbind(preview, imageCapture, videoCapture)
    // Capture callbacks own their files until CameraX finishes writing, even after Activity stop.
    if (!capturePending) releaseCamera()
  }

  private fun releaseCamera() {
    cameraLease?.close()
    cameraLease = null
  }

  @OptIn(ExperimentalMaterial3Api::class)
  @Composable
  private fun CameraSheet() {
    val file = captured
    val failure = error
    ClawSheet(
      title = nativeString("Camera"),
      onDismissRequest = ::cancelCapture,
      onBack = ::goBack,
      footer =
        when {
          file != null -> {
            {
              ClawTextButton(nativeString("Retake"), ::retake)
              ClawPrimaryButton(if (mode == Mode.Video) nativeString("Use video") else nativeString("Use photo"), ::useCapture)
            }
          }

          ready -> {
            { CameraControls() }
          }

          else -> {
            null
          }
        },
    ) {
      when {
        file != null -> {
          CameraFrame { CapturedMedia(file, video = mode == Mode.Video) }
        }

        ready -> {
          CameraFrame {
            AndroidView(
              factory = { context ->
                PreviewView(context).apply {
                  implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                  preview.setSurfaceProvider(surfaceProvider)
                }
              },
              modifier = Modifier.fillMaxSize(),
            )
            if (recording != null) CameraClock(recordedSeconds)
          }
          if (recording == null) CameraModes()
          failure?.let { Text(it, Modifier.fillMaxWidth().padding(horizontal = 12.dp), color = ClawTheme.colors.warning, style = ClawTheme.type.label, textAlign = TextAlign.Center) }
        }

        failure != null -> {
          ClawEmptyState(
            title = failure,
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_videocam_off),
            action = { ClawSecondaryButton(nativeString("Retry"), ::bindCamera) },
          )
        }

        else -> {
          ClawLoadingState(nativeString("Starting camera…"))
        }
      }
    }
  }

  @Composable
  private fun CameraFrame(content: @Composable BoxScope.() -> Unit) {
    Box(
      Modifier
        .fillMaxWidth()
        .padding(start = 8.dp, top = 4.dp, end = 8.dp, bottom = 10.dp)
        .heightIn(max = 400.dp)
        .aspectRatio(1f)
        .clip(RoundedCornerShape(20.dp))
        .background(ClawTheme.colors.block),
      content = content,
    )
  }

  @Composable
  private fun BoxScope.CameraClock(seconds: Long) {
    // Fixed colors: this sits on a photo, not on a themed surface.
    Text(
      text = formatVoiceNoteDuration(TimeUnit.SECONDS.toMillis(seconds)),
      modifier =
        Modifier
          .align(Alignment.BottomEnd)
          .padding(6.dp)
          .background(Color(0xC9111318), RoundedCornerShape(8.dp))
          .padding(horizontal = 6.dp, vertical = 2.dp),
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
      color = Color.White,
    )
  }

  @Composable
  private fun BoxScope.CapturedMedia(
    file: File,
    video: Boolean,
  ) {
    val image by
      produceState<ImageBitmap?>(null, file) {
        value = withContext(Dispatchers.IO) { if (video) videoFrame(file) else loadCapturedPhoto(file) }?.asImageBitmap()
      }
    image?.let {
      Image(
        bitmap = it,
        contentDescription = if (video) nativeString("Recorded video") else nativeString("Captured photo"),
        modifier = Modifier.fillMaxSize(),
        contentScale = ContentScale.Fit,
      )
    }
    if (video) CameraClock(recordedSeconds)
  }

  @Composable
  private fun CameraModes() {
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
      for (option in Mode.entries) {
        ClawPill(
          text = if (option == Mode.Photo) nativeString("Photo") else nativeString("Video"),
          selected = mode == option,
          onClick = {
            if (!busy && mode != option) {
              mode = option
              bindCamera()
            }
          },
        )
      }
    }
  }

  @Composable
  private fun CameraControls() {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Spacer(Modifier.weight(1f))
      ShutterButton()
      Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
        if (recording == null && canSwitchCamera) {
          ClawPlainIconButton(
            ImageVector.vectorResource(R.drawable.ic_symbol_flip_camera_android),
            nativeString("Switch camera"),
            enabled = !busy,
            onClick = {
              frontFacing = !frontFacing
              bindCamera()
            },
          )
        }
      }
    }
  }

  @Composable
  private fun ShutterButton() {
    val stopping = recording != null
    val fill = if (stopping) ClawTheme.colors.primary else ClawTheme.colors.text
    val (icon, label) =
      when {
        stopping -> R.drawable.ic_symbol_stop to nativeString("Stop recording")
        mode == Mode.Photo -> R.drawable.ic_symbol_photo_camera to nativeString("Take photo")
        else -> R.drawable.ic_symbol_videocam to nativeString("Record video")
      }
    Box(
      Modifier
        .padding(horizontal = 3.dp)
        .drawBehind {
          val gap = 3.dp.toPx()
          drawRoundRect(fill, Offset(-gap, -gap), Size(size.width + gap * 2, size.height + gap * 2), CornerRadius(27.dp.toPx()), Stroke(2.dp.toPx()))
        }.size(58.dp)
        .clip(RoundedCornerShape(24.dp))
        .background(fill)
        .clickable(enabled = !busy || (stopping && !stoppingVideo), role = Role.Button) {
          if (stopping) {
            stoppingVideo = true
            recording?.stop()
          } else if (mode == Mode.Photo) {
            takePhoto()
          } else {
            requestVideo()
          }
        },
      contentAlignment = Alignment.Center,
    ) {
      Icon(ImageVector.vectorResource(icon), label, tint = if (stopping) ClawTheme.colors.primaryText else ClawTheme.colors.canvas)
    }
  }
}

private const val CAPTURE_PREVIEW_EDGE = 1_600

private fun loadCapturedPhoto(file: File): Bitmap? =
  runCatching {
    ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
      decoder.setTargetSampleSize(maxOf(1, maxOf(info.size.width, info.size.height) / CAPTURE_PREVIEW_EDGE))
    }
  }.getOrNull()

private fun videoFrame(file: File): Bitmap? =
  MediaMetadataRetriever().run {
    try {
      setDataSource(file.path)
      getFrameAtTime(0)
    } catch (_: Exception) {
      null
    } finally {
      release()
    }
  }
