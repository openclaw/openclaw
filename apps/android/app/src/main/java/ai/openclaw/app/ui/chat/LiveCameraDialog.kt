package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gateway.GatewayRealtimeOfferRejected
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.node.CameraCaptureManager
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.ui.AppDialog
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.voice.AndroidAudioInputSession
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.LiveCameraSession
import ai.openclaw.app.voice.audioInputDeviceKey
import ai.openclaw.wear.shared.OperationTimeout
import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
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
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.FlipCameraAndroid
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.VideocamOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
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
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val scope = rememberCoroutineScope()
  var session by remember(target) { mutableStateOf<LiveCameraSession?>(null) }
  var browser by remember(target) { mutableStateOf<LiveCameraWebView?>(null) }
  var connected by remember(target) { mutableStateOf(false) }
  var sharing by remember(target) { mutableStateOf(false) }
  var cameraPending by remember(target) { mutableStateOf(false) }
  val muted by viewModel.talkMicrophoneMuted.collectAsState()
  val playbackEnabled by viewModel.speakerEnabled.collectAsState()
  var audioReady by remember(target) { mutableStateOf(false) }
  var error by remember(target) { mutableStateOf<String?>(null) }
  var cameraLease by remember(target) { mutableStateOf<AutoCloseable?>(null) }
  val start = {
    runCatching {
      check(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) { nativeString("Update Android System WebView to use live camera.") }
      viewModel.prepareLiveCameraSession(target)
    }.onSuccess { session = it }
      .onFailure { error = it.message ?: nativeString("Could not start live camera.") }
    Unit
  }
  val stop = {
    browser?.release()
    browser = null
    audioReady = false
    cameraLease?.close()
    cameraLease = null
    session?.let(viewModel::closeLiveCameraSession)
    session = null
    cameraPending = false
    connected = false
    sharing = false
  }
  LaunchedEffect(audioReady, browser, muted, playbackEnabled) {
    if (audioReady) browser?.setAudio(viewModel.currentTalkAudioState())
  }
  val audioPermission =
    rememberLiveCallPermissionLauncher(
      viewModel = viewModel,
      permission = Manifest.permission.RECORD_AUDIO,
      onGranted = start,
      onDenied = { error = nativeString("Microphone permission is required for live camera.") },
      onCanceled = {
        stop()
        onDismiss()
      },
    )
  session?.let { owner ->
    val stopped by owner.terminatedByGateway.collectAsState()
    LaunchedEffect(stopped) {
      if (stopped) {
        stop()
        if (owner.failedAtGateway) {
          error = nativeString("The Gateway ended live camera after an error. Check OpenAI Platform model access, then close and try again.")
        } else {
          onDismiss()
        }
      }
    }
  }
  val shareCamera = {
    if (session?.isCurrent() == true && connected && !cameraPending) {
      val lease = CameraCaptureManager.tryAcquireCamera()
      if (lease == null) {
        error = nativeString("Camera is busy. Close other camera capture and try again.")
      } else {
        cameraLease = lease
        cameraPending = true
        browser?.command("share")
      }
    }
  }
  val cameraPermission =
    rememberLiveCallPermissionLauncher(
      viewModel = viewModel,
      permission = Manifest.permission.CAMERA,
      onGranted = shareCamera,
      onDenied = { error = nativeString("Camera permission was denied. You can keep talking.") },
      onCanceled = {},
    )
  LaunchedEffect(target) {
    runCatching { viewModel.requireLiveCameraTransport(target) }
      .onSuccess {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) start() else audioPermission()
      }.onFailure { error = it.message ?: nativeString("Could not start live camera.") }
  }
  DisposableEffect(lifecycleOwner, target) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) {
          stop()
          onDismiss()
        }
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      stop()
    }
  }
  val agents by viewModel.gatewayAgents.collectAsState()
  val agentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val agent = agents.firstOrNull { it.id == (agentId ?: resolveAgentIdFromMainSessionKey(target.callKey)) }
  val agentName = agent?.name?.takeIf(String::isNotBlank) ?: agent?.id ?: nativeString("OpenClaw")
  val callStatus =
    when {
      sharing -> nativeString("Sharing camera · GPT-Live-1.2")
      connected -> nativeString("Connected · Camera off")
      session != null -> nativeString("Connecting…")
      else -> nativeString("Camera off")
    }
  val toggleCamera: () -> Unit = {
    error = null
    if (sharing) {
      cameraPending = true
      browser?.command("stopCamera")
    } else if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
      shareCamera()
    } else {
      cameraPermission()
    }
  }
  val microphoneLabel = if (muted) nativeString("Unmute microphone") else nativeString("Mute microphone")
  val cameraLabel = if (sharing) nativeString("Stop sharing") else nativeString("Share camera")
  val switchCameraLabel = nativeString("Switch camera")
  val finishCall = {
    stop()
    onDismiss()
  }
  AppDialog(
    onDismissRequest = finishCall,
    properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
  ) {
    val callView = LocalView.current
    DisposableEffect(callView) {
      val window = (callView.parent as? DialogWindowProvider)?.window
      val controller = window?.let { WindowCompat.getInsetsController(it, callView) }
      val lightStatus = controller?.isAppearanceLightStatusBars
      val lightNavigation = controller?.isAppearanceLightNavigationBars
      controller?.isAppearanceLightStatusBars = false
      controller?.isAppearanceLightNavigationBars = false
      onDispose {
        lightStatus?.let { controller.isAppearanceLightStatusBars = it }
        lightNavigation?.let { controller.isAppearanceLightNavigationBars = it }
      }
    }
    Box(
      Modifier.fillMaxSize().background(
        Brush.verticalGradient(listOf(Color(0xFF272D33), Color(0xFF101217))),
      ),
    ) {
      Column(Modifier.fillMaxSize().systemBarsPadding().padding(16.dp)) {
        Surface(color = Color.White.copy(alpha = 0.07f), shape = RoundedCornerShape(28.dp)) {
          Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
              Box(Modifier.size(40.dp).background(Color.White.copy(alpha = 0.12f), CircleShape), contentAlignment = Alignment.Center) {
                ClawAgentAvatar(source = agent?.let(::agentAvatarSource), size = 40.dp) {
                  Text(agent?.emoji ?: agentName.take(1).uppercase(), style = ClawTheme.type.title, color = Color.White)
                }
              }
              Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(agentName, style = ClawTheme.type.label, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(if (sharing) nativeString("Video conversation") else nativeString("Voice conversation"), style = ClawTheme.type.caption, color = Color.White.copy(alpha = 0.62f))
              }
              Button(
                onClick = finishCall,
                modifier = Modifier.height(48.dp).semantics { contentDescription = nativeString("End conversation") },
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFFF453A), contentColor = Color.White),
                contentPadding = PaddingValues(horizontal = 20.dp),
              ) { Text(nativeString("End"), style = ClawTheme.type.label) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally)) {
              IconButton(
                enabled = connected,
                onClick = {
                  viewModel.setTalkMicrophoneMuted(!viewModel.currentTalkAudioState().microphoneMuted)
                  if (audioReady) browser?.setAudio(viewModel.currentTalkAudioState())
                },
                modifier = Modifier.size(52.dp).background(if (muted) Color.White.copy(alpha = 0.12f) else Color.White, CircleShape).semantics { contentDescription = microphoneLabel },
              ) {
                Icon(
                  if (muted) Icons.Default.MicOff else Icons.Default.Mic,
                  contentDescription = null,
                  tint = if (muted) Color.White else Color(0xFF15171A),
                  modifier = Modifier.size(24.dp),
                )
              }
              IconButton(
                enabled = connected && !cameraPending,
                onClick = toggleCamera,
                modifier = Modifier.size(52.dp).background(if (sharing) Color.White else Color.White.copy(alpha = 0.12f), CircleShape).semantics { contentDescription = cameraLabel },
              ) {
                Icon(
                  if (sharing) Icons.Default.Videocam else Icons.Default.VideocamOff,
                  contentDescription = null,
                  tint = if (sharing) Color(0xFF15171A) else Color.White,
                  modifier = Modifier.size(24.dp),
                )
              }
            }
          }
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
          val compactHeight = maxHeight < 320.dp
          Column(
            Modifier.align(Alignment.Center).padding(bottom = if (compactHeight) 0.dp else 80.dp).fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(if (compactHeight) 8.dp else 16.dp),
          ) {
            Box(
              Modifier.size(if (compactHeight) 56.dp else 108.dp).background(Color.White.copy(alpha = 0.055f), CircleShape).border(1.dp, Color.White.copy(alpha = 0.08f), CircleShape),
              contentAlignment = Alignment.Center,
            ) {
              ClawAgentAvatar(source = agent?.let(::agentAvatarSource), size = if (compactHeight) 48.dp else 88.dp) {
                Text(agent?.emoji ?: agentName.take(1).uppercase(), style = ClawTheme.type.display.copy(fontSize = if (compactHeight) 28.sp else 42.sp), color = Color.White.copy(alpha = 0.88f))
              }
            }
            Text(agentName, style = if (compactHeight) ClawTheme.type.title else ClawTheme.type.display, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(callStatus, style = if (compactHeight) ClawTheme.type.caption else ClawTheme.type.body, color = Color.White.copy(alpha = 0.58f), textAlign = TextAlign.Center)
          }
          error?.let {
            Surface(
              modifier = Modifier.align(Alignment.TopCenter).fillMaxWidth().padding(top = 16.dp),
              color = Color(0xFF562F31),
              shape = RoundedCornerShape(16.dp),
            ) {
              Text(it, modifier = Modifier.padding(16.dp), style = ClawTheme.type.body, color = Color.White)
            }
          }
          Box(
            Modifier
              .align(Alignment.BottomEnd)
              .padding(bottom = 4.dp)
              .width(if (compactHeight) 112.dp else 144.dp)
              .height(if (compactHeight) 168.dp else 208.dp)
              .clip(RoundedCornerShape(22.dp))
              .background(Color(0xFF191C21))
              .border(1.dp, Color.White.copy(alpha = 0.16f), RoundedCornerShape(22.dp)),
            contentAlignment = Alignment.Center,
          ) {
            session?.let { owner ->
              AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { context ->
                  val preferredKey = viewModel.preferredAudioInputDevice.value
                  val audioManager = preferredKey?.let { context.getSystemService(AudioManager::class.java) }
                  LiveCameraWebView(
                    context = context,
                    preferredAudioInputLabels =
                      if (preferredKey != null && audioManager != null) {
                        preferredWebRtcAudioInputLabels(
                          preferredKey,
                          AndroidAudioInputSession.listAvailableDevices(context),
                          audioManager.availableCommunicationDevices.map { route ->
                            AudioInputDeviceOption(audioInputDeviceKey(route), route.productName.toString().trim(), route.type)
                          },
                        )
                      } else {
                        emptyList()
                      },
                    isCurrent = owner::isCurrent,
                    cameraAllowed = { cameraLease != null },
                    onMessage = cameraMessage@{ message ->
                      if (session !== owner || !owner.isCurrent()) return@cameraMessage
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
                              if (session === owner) {
                                error =
                                  when (failure) {
                                    is GatewayRealtimeOfferRejected -> {
                                      if (failure.statusCode == 401) {
                                        nativeString("Live camera authorization expired or was rejected. Close and try again; reconnect the Gateway if the problem continues.")
                                      } else {
                                        nativeString("The live camera provider could not start the call. Check OpenAI Platform model access, then close and try again shortly.")
                                      }
                                    }

                                    is GatewayRequestOutcomeUnknown -> {
                                      nativeString("Live camera stopped because the Gateway did not confirm the call. Reconnect the Gateway, then close and try again.")
                                    }

                                    is GatewayRequestRejected -> {
                                      nativeString("The Gateway could not start live camera. Check Talk settings and OpenAI Platform model access, then close and try again.")
                                    }

                                    is IOException, is GatewayRequestNotEnqueued -> {
                                      nativeString("Live camera could not connect. Check your connection, reconnect the Gateway, then close and try again.")
                                    }

                                    else -> {
                                      nativeString("Live camera could not connect. Update the app and Gateway, then close and try again.")
                                    }
                                  }
                                stop()
                              }
                            }
                          }
                        }

                        "state" -> {
                          if (message.has("connected")) connected = message.getBoolean("connected")
                          if (message.has("camera")) {
                            sharing = message.getBoolean("camera")
                            cameraPending = false
                            if (!sharing) {
                              cameraLease?.close()
                              cameraLease = null
                            }
                          }
                        }

                        "camera-error" -> {
                          error = nativeString("Could not share the camera. You can keep talking.")
                        }

                        "video-error" -> {
                          error = nativeString("Gateway did not accept live camera video. Close and try again.")
                          stop()
                        }

                        "start-error", "connection-error" -> {
                          error =
                            if (message.optString("reason") == "h264") {
                              nativeString("Update Android System WebView to use live camera.")
                            } else {
                              nativeString("Live camera disconnected. Close and try again.")
                            }
                          stop()
                        }
                      }
                    },
                  ).also { browser = it }
                },
                onRelease = LiveCameraWebView::release,
              )
            }
            if (!sharing || cameraPending) {
              if (cameraPending) {
                CircularProgressIndicator(modifier = Modifier.size(24.dp), color = Color.White, strokeWidth = 2.dp)
              } else {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                  Icon(Icons.Default.VideocamOff, contentDescription = null, tint = Color.White.copy(alpha = 0.6f), modifier = Modifier.size(24.dp))
                  Text(nativeString("Camera off"), style = ClawTheme.type.caption, color = Color.White.copy(alpha = 0.6f))
                }
              }
            }
            IconButton(
              enabled = sharing && !cameraPending,
              onClick = {
                cameraPending = true
                browser?.command("switchCamera")
              },
              modifier =
                Modifier
                  .align(Alignment.BottomEnd)
                  .padding(6.dp)
                  .size(48.dp)
                  .semantics { contentDescription = switchCameraLabel },
            ) {
              Box(Modifier.size(36.dp).background(Color.Black.copy(alpha = 0.48f), CircleShape), contentAlignment = Alignment.Center) {
                Icon(Icons.Default.FlipCameraAndroid, contentDescription = null, tint = Color.White.copy(alpha = if (sharing && !cameraPending) 1f else 0.35f), modifier = Modifier.size(22.dp))
              }
            }
          }
        }
      }
    }
  }
}

@Composable
internal fun rememberLiveCallPermissionLauncher(
  viewModel: MainViewModel,
  permission: String,
  onGranted: () -> Unit,
  onDenied: () -> Unit,
  onCanceled: () -> Unit,
): () -> Unit {
  val scope = rememberCoroutineScope()
  val launcher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      when (result[permission]) {
        true -> {
          onGranted()
        }

        false -> {
          onDenied()
          scope.launch { viewModel.showSettingsForPermanentDenials(result) }
        }

        null -> {
          onCanceled()
        }
      }
    }
  return { launcher.launch(arrayOf(permission)) }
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
    setBackgroundColor(android.graphics.Color.BLACK)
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
    if (!released && isCurrent()) evaluateJavascript("OpenClawCamera.setAudio(${state.microphoneMuted}, ${state.playbackEnabled}, ${JSONArray(preferredAudioInputLabels)}, ${OperationTimeout.LiveCameraIce.millis})", null)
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
