package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.hasPermission
import ai.openclaw.app.node.CameraCaptureManager
import ai.openclaw.app.ui.VoiceWindow
import ai.openclaw.app.ui.voiceAgentName
import ai.openclaw.app.ui.voiceGatewayName
import ai.openclaw.app.voice.AndroidAudioInputSession
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.LiveCallOfferExpired
import ai.openclaw.app.voice.LiveCameraSession
import ai.openclaw.app.voice.audioInputDeviceKey
import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException

private const val LIVE_CAMERA_ORIGIN = "https://appassets.androidplatform.net"
private const val LIVE_CAMERA_URL = "$LIVE_CAMERA_ORIGIN/assets/live-camera/index.html"

@Composable
internal fun LiveCameraDialog(
  viewModel: MainViewModel,
  target: SelectedTalkTarget,
  onOpenConnection: () -> Unit = {},
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val scope = rememberCoroutineScope()
  var session by remember(target) { mutableStateOf<LiveCameraSession?>(null) }
  var browser by remember(target) { mutableStateOf<LiveCameraWebView?>(null) }
  var call by remember(target) { mutableStateOf(LiveCallState()) }
  var end by remember(target) { mutableStateOf<LiveCallEnd?>(null) }
  var closing by remember(target) { mutableStateOf<Job?>(null) }
  var audioReady by remember(target) { mutableStateOf(false) }
  var cameraLease by remember(target) { mutableStateOf<AutoCloseable?>(null) }
  val muted by viewModel.talkMicrophoneMuted.collectAsState()
  val playbackEnabled by viewModel.speakerEnabled.collectAsState()
  val start: () -> Unit = {
    end = null
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      end = LiveCallEnd.WebViewOutdated
    } else {
      runCatching { viewModel.prepareLiveCameraSession(target) }
        .onSuccess { session = it }
        .onFailure { end = if (viewModel.gatewayConnectionDisplay.value.isConnected) LiveCallEnd.StartFailed else LiveCallEnd.Disconnected }
    }
  }
  val stop = {
    browser?.release()
    browser = null
    audioReady = false
    cameraLease?.close()
    cameraLease = null
    session?.let { closing = viewModel.closeLiveCameraSession(it) }
    session = null
    call = LiveCallState()
  }
  val finish = { reason: LiveCallEnd ->
    stop()
    end = reason
  }
  val dismiss = {
    stop()
    onDismiss()
  }
  // The earlier call must be gone, or its end known to be uncertain, before another one starts.
  val newCall: () -> Unit = {
    scope.launch {
      closing?.join()
      if (viewModel.liveCallEndUnconfirmed.value) onDismiss() else start()
    }
  }
  LaunchedEffect(audioReady, browser, muted, playbackEnabled) {
    if (audioReady) browser?.setAudio(viewModel.currentTalkAudioState())
  }
  session?.let { owner ->
    val stopped by owner.terminatedByGateway.collectAsState()
    LaunchedEffect(stopped) {
      if (stopped) {
        if (owner.failedAtGateway) finish(if (call.connected) LiveCallEnd.ProviderStopped else LiveCallEnd.StartFailed) else dismiss()
      }
    }
  }
  val shareCamera = {
    if (session?.isCurrent() == true && call.connected && !call.cameraPending) {
      val lease = CameraCaptureManager.tryAcquireCamera()
      if (lease == null) {
        call = call.copy(cameraIssue = LiveCameraIssue.Busy)
      } else {
        cameraLease = lease
        call = call.copy(cameraPending = true, cameraIssue = null)
        browser?.command("share")
      }
    }
  }
  val cameraPermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      val granted = result[Manifest.permission.CAMERA]
      if (granted == true) {
        shareCamera()
      } else if (granted == false) {
        call = call.copy(cameraIssue = LiveCameraIssue.Denied)
      }
    }
  LaunchedEffect(target) { start() }
  DisposableEffect(lifecycleOwner, target) {
    val observer =
      LifecycleEventObserver { _, event ->
        // A finished call has nothing left to protect, so its explanation survives a trip to Settings.
        if (event == Lifecycle.Event.ON_STOP && end == null) dismiss()
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      stop()
    }
  }

  fun onMessage(
    owner: LiveCameraSession,
    message: JSONObject,
  ) {
    if (session !== owner || !owner.isCurrent()) return
    when (message.optString("type")) {
      "ready" -> {
        audioReady = true
      }

      "offer" -> {
        scope.launch {
          try {
            val answer = owner.connect(message.getString("sdp"))
            if (owner.isCurrent()) browser?.answer(answer)
          } catch (failure: CancellationException) {
            viewModel.closeLiveCameraSession(owner)
            throw failure
          } catch (failure: Exception) {
            if (session === owner) finish(liveCallEndFor(failure))
          }
        }
      }

      "state" -> {
        if (message.has("connected")) call = call.copy(connected = message.getBoolean("connected"))
        if (message.has("camera")) {
          val sharing = message.getBoolean("camera")
          call = call.copy(sharing = sharing, frontCamera = message.optBoolean("front", call.frontCamera), cameraPending = false)
          if (!sharing) {
            cameraLease?.close()
            cameraLease = null
          }
        }
      }

      "camera-error" -> {
        val issue =
          when (message.optString("reason")) {
            "NotAllowedError" -> LiveCameraIssue.Denied
            "NotReadableError" -> LiveCameraIssue.Busy
            else -> LiveCameraIssue.Failed
          }
        call = call.copy(cameraPending = false, cameraIssue = issue)
      }

      "video-error" -> {
        finish(LiveCallEnd.VideoDeclined)
      }

      "start-error" -> {
        finish(if (message.optString("reason") == "h264") LiveCallEnd.WebViewOutdated else LiveCallEnd.StartFailed)
      }

      "connection-error" -> {
        finish(LiveCallEnd.Disconnected)
      }
    }
  }

  VoiceWindow(onDismissRequest = dismiss) {
    val reason = end
    if (reason != null) {
      LiveCallEndPage(
        end = reason,
        gatewayName = voiceGatewayName(viewModel),
        onNewCall = newCall,
        onOpenConnection = {
          dismiss()
          onOpenConnection()
        },
        onClose = dismiss,
      )
    } else {
      LiveCallScreen(
        viewModel = viewModel,
        agentName = voiceAgentName(viewModel),
        call = call,
        onEnd = dismiss,
        onShareCamera = {
          if (context.hasPermission(Manifest.permission.CAMERA)) shareCamera() else cameraPermission.launch(arrayOf(Manifest.permission.CAMERA))
        },
        onStopCamera = {
          call = call.copy(cameraPending = true)
          browser?.command("stopCamera")
        },
        onSwitchCamera = {
          call = call.copy(cameraPending = true)
          browser?.command("switchCamera")
        },
        onOpenCameraSettings = {
          context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
        },
      ) { modifier ->
        session?.let { owner ->
          AndroidView(
            modifier = modifier,
            factory = { viewContext ->
              LiveCameraWebView(
                context = viewContext,
                preferredAudioInputLabels = preferredCallInputLabels(viewContext, viewModel.preferredAudioInputDevice.value),
                isCurrent = owner::isCurrent,
                cameraAllowed = { cameraLease != null },
                onMessage = { message -> onMessage(owner, message) },
              ).also { browser = it }
            },
            onRelease = LiveCameraWebView::release,
          )
        }
      }
    }
  }
}

/** Only evidence from the offer itself names an expired call; every other refusal stays a failed start. */
internal fun liveCallEndFor(failure: Exception): LiveCallEnd =
  when (failure) {
    is LiveCallOfferExpired -> LiveCallEnd.Expired
    is GatewayRequestOutcomeUnknown -> LiveCallEnd.Unconfirmed
    is IOException, is GatewayRequestNotEnqueued -> LiveCallEnd.Disconnected
    else -> LiveCallEnd.StartFailed
  }

private fun preferredCallInputLabels(
  context: Context,
  preferredKey: String?,
): List<String> {
  val audioManager = preferredKey?.let { context.getSystemService(AudioManager::class.java) } ?: return emptyList()
  return preferredWebRtcAudioInputLabels(
    preferredKey,
    AndroidAudioInputSession.listAvailableDevices(context),
    audioManager.availableCommunicationDevices.map { route ->
      AudioInputDeviceOption(audioInputDeviceKey(route), route.productName.toString().trim(), route.type)
    },
  )
}

internal fun preferredWebRtcAudioInputLabels(
  preferredKey: String?,
  available: List<AudioInputDeviceOption>,
  communicationRoutes: List<AudioInputDeviceOption>,
): List<String> {
  val selected = available.singleOrNull { it.key == preferredKey } ?: return emptyList()

  fun communicationLabel(type: Int): String? =
    when (type) {
      AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Wired headset"
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER -> "Bluetooth headset"
      AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> "USB audio"
      else -> null
    }

  fun labels(device: AudioInputDeviceOption): List<String> {
    // Chromium's Speakerphone selects playback too, so it is never a microphone hint.
    val productName = device.productName.trim().takeIf { it.isNotBlank() && it != Build.MODEL && !it.equals("Speakerphone", ignoreCase = true) }
    val communicationLabel =
      communicationLabel(device.type)?.takeIf { label ->
        communicationRoutes.filter { communicationLabel(it.type) == label }.singleOrNull()?.key == device.key
      }
    val builtInFallback = "Internal microphone".takeIf { productName == null && device.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
    return listOfNotNull(productName, communicationLabel, builtInFallback).distinct()
  }
  // WebView exposes labels, not Android's stable device keys. Do not guess between
  // devices that Chromium can expose under the same product or communication label.
  return labels(selected).filter { label ->
    available.none { other -> other.key != selected.key && labels(other).any { it.equals(label, ignoreCase = true) } }
  }
}

// Compose supplies call authority and permission callbacks; this view is never inflated from XML.
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
private class LiveCameraWebView(
  context: Context,
  private val preferredAudioInputLabels: List<String>,
  private val isCurrent: () -> Boolean,
  private val cameraAllowed: () -> Boolean,
  onMessage: (JSONObject) -> Unit,
) : WebView(context) {
  private var released = false

  init {
    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    settings.apply {
      javaScriptEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      mediaPlaybackRequiresUserGesture = false
    }
    setBackgroundColor(android.graphics.Color.TRANSPARENT)
    val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build()
    webViewClient =
      object : WebViewClient() {
        override fun shouldOverrideUrlLoading(
          view: WebView,
          request: WebResourceRequest,
        ): Boolean = true

        override fun onRenderProcessGone(
          view: WebView,
          detail: RenderProcessGoneDetail,
        ): Boolean {
          onMessage(JSONObject().put("type", "connection-error"))
          return true
        }

        override fun shouldInterceptRequest(
          view: WebView,
          request: WebResourceRequest,
        ): WebResourceResponse = assets.shouldInterceptRequest(request.url) ?: WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(byteArrayOf()))
      }
    webChromeClient =
      object : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
          val allowed =
            !released && isCurrent() && request.origin.toString().trimEnd('/') == LIVE_CAMERA_ORIGIN &&
              request.resources.isNotEmpty() &&
              request.resources.all { resource ->
                when (resource) {
                  PermissionRequest.RESOURCE_AUDIO_CAPTURE -> ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                  PermissionRequest.RESOURCE_VIDEO_CAPTURE -> cameraAllowed() && ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                  else -> false
                }
              }
          if (allowed) request.grant(request.resources) else request.deny()
        }
      }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.addWebMessageListener(this, "OpenClawLiveCamera", setOf(LIVE_CAMERA_ORIGIN)) { _, message, origin, mainFrame, _ ->
        if (!released && isCurrent() && mainFrame && origin.toString().trimEnd('/') == LIVE_CAMERA_ORIGIN && url == LIVE_CAMERA_URL) {
          message.data?.takeIf { it.length <= 256 * 1024 }?.let { payload -> runCatching { JSONObject(payload) }.getOrNull()?.let(onMessage) }
        }
      }
    } else {
      error("Update Android System WebView to use live camera.")
    }
    loadUrl(LIVE_CAMERA_URL)
  }

  fun answer(sdp: String) {
    if (!released && isCurrent()) evaluateJavascript("OpenClawCamera.answer(${JSONObject.quote(sdp)})", null)
  }

  fun command(name: String) {
    if (!released && isCurrent() && name in setOf("share", "switchCamera", "stopCamera")) evaluateJavascript("OpenClawCamera.$name()", null)
  }

  fun setAudio(state: MainViewModel.TalkAudioState) {
    if (!released && isCurrent()) evaluateJavascript("OpenClawCamera.setAudio(${state.microphoneMuted}, ${state.playbackEnabled}, ${JSONArray(preferredAudioInputLabels)})", null)
  }

  fun release() {
    if (released) return
    released = true
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.removeWebMessageListener(this, "OpenClawLiveCamera")
    }
    stopLoading()
    destroy()
  }
}
