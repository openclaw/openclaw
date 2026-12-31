package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodeApprovalActionState
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.LocationMode
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.SensitiveFeatureConfig
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.isLocalCleartextGatewayHost
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.hasPermission
import ai.openclaw.app.hasPhotoReadPermission
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.locationModeAfterBackgroundSettings
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.photoReadPermissionsForRequest
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Sensors
import androidx.compose.material.icons.filled.WifiTethering
import androidx.compose.material3.Icon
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
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.common.InputImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal enum class OnboardingStep(
  val mascotMood: MascotMood = MascotMood.Idle,
) {
  Welcome,
  Gateway,
  SetupCode,
  EnterSetupCode,
  Manual,
  Recovery(MascotMood.Working),
  NodeApproval(MascotMood.Thinking),
  Permissions(MascotMood.Curious),
}

internal enum class OnboardingNodeApprovalSuccess {
  ShowPermissions,
  CompleteOnboarding,
}

/** Keeps post-pairing navigation in one closed mode so approval and permissions cannot form a cycle. */
internal enum class OnboardingAccessStage(
  val nodeApprovalBackStep: OnboardingStep,
  val permissionsBackStep: OnboardingStep,
  val nodeApprovalSuccess: OnboardingNodeApprovalSuccess,
) {
  DirectPermissions(
    nodeApprovalBackStep = OnboardingStep.Recovery,
    permissionsBackStep = OnboardingStep.Recovery,
    nodeApprovalSuccess = OnboardingNodeApprovalSuccess.ShowPermissions,
  ),
  InitialApproval(
    nodeApprovalBackStep = OnboardingStep.Recovery,
    permissionsBackStep = OnboardingStep.NodeApproval,
    nodeApprovalSuccess = OnboardingNodeApprovalSuccess.ShowPermissions,
  ),
  PermissionReapproval(
    nodeApprovalBackStep = OnboardingStep.Permissions,
    permissionsBackStep = OnboardingStep.Recovery,
    nodeApprovalSuccess = OnboardingNodeApprovalSuccess.CompleteOnboarding,
  ),
}

internal enum class OnboardingGatewayInputSource(
  val recoveryBackState: OnboardingBackState = OnboardingBackState(OnboardingStep.SetupCode),
) {
  SetupScanner(OnboardingBackState(OnboardingStep.SetupCode, inlineQrScannerActive = true)),
  SetupGallery,
  SetupEntry,
  Manual(OnboardingBackState(OnboardingStep.Manual)),
}

internal enum class OnboardingErrorCode(
  val endpointError: GatewayEndpointValidationError? = null,
  val endpointInputSource: GatewayEndpointInputSource? = null,
  val message: NativeText? = null,
) {
  None,
  SetupCodeMissing(message = nativeText("Enter the setup code from openclaw qr.")),
  SetupCodeRejected(message = nativeText("Setup code was not accepted. Generate a fresh code with openclaw qr.")),
  SetupCodeInsecureRemote(
    GatewayEndpointValidationError.INSECURE_REMOTE_URL,
    GatewayEndpointInputSource.SETUP_CODE,
  ),
  SetupCodeIpv6ZoneId(
    GatewayEndpointValidationError.IPV6_ZONE_ID_UNSUPPORTED,
    GatewayEndpointInputSource.SETUP_CODE,
  ),
  SetupCodeInvalidUrl(
    GatewayEndpointValidationError.INVALID_URL,
    GatewayEndpointInputSource.SETUP_CODE,
  ),
  InvalidSetupQr(message = nativeText("That QR code is not an OpenClaw setup QR. Generate a fresh code with openclaw qr, then try again.")),
  QrInsecureRemote(
    GatewayEndpointValidationError.INSECURE_REMOTE_URL,
    GatewayEndpointInputSource.QR_SCAN,
  ),
  QrIpv6ZoneId(
    GatewayEndpointValidationError.IPV6_ZONE_ID_UNSUPPORTED,
    GatewayEndpointInputSource.QR_SCAN,
  ),
  QrInvalidUrl(
    GatewayEndpointValidationError.INVALID_URL,
    GatewayEndpointInputSource.QR_SCAN,
  ),
  ManualTokenLooksLikeSetupCode(message = nativeText("That looks like a setup code. Go back and choose Setup Gateway, then Use setup code.")),
  ManualInsecureRemote(
    GatewayEndpointValidationError.INSECURE_REMOTE_URL,
    GatewayEndpointInputSource.MANUAL,
  ),
  ManualIpv6ZoneId(
    GatewayEndpointValidationError.IPV6_ZONE_ID_UNSUPPORTED,
    GatewayEndpointInputSource.MANUAL,
  ),
  ManualInvalidUrl(
    GatewayEndpointValidationError.INVALID_URL,
    GatewayEndpointInputSource.MANUAL,
  ),
  ImageReadFailed(message = nativeText("Could not read that image. Choose a clear screenshot or image of the QR from openclaw qr.")),
  ImageMissingQr(message = nativeText("No setup QR code was found in that image. Choose the QR generated by openclaw qr, or enter the setup code manually.")),
  ImageQrReadFailed(message = nativeText("Could not read a QR code from that image. Choose a clearer image or enter the setup code manually.")),
  CameraStartFailed(message = nativeText("Could not start the camera. Choose a QR image from gallery or enter the setup code manually.")),
}

internal val OnboardingErrorCodeSaver =
  Saver<OnboardingErrorCode, String>(
    save = { code -> code.name },
    restore = { saved -> OnboardingErrorCode.entries.firstOrNull { it.name == saved } ?: OnboardingErrorCode.None },
  )

internal fun onboardingErrorCode(
  error: GatewayEndpointValidationError,
  source: GatewayEndpointInputSource,
): OnboardingErrorCode =
  OnboardingErrorCode.entries.firstOrNull {
    it.endpointError == error && it.endpointInputSource == source
  } ?: OnboardingErrorCode.None

internal fun OnboardingErrorCode.nativeTextOrNull(): NativeText? {
  val error = endpointError
  val source = endpointInputSource
  return if (error != null && source != null) gatewayEndpointValidationText(error, source) else message
}

/** Visible errors outrank step defaults; connected recovery is the only pre-handoff success surface. */
internal fun onboardingMascotMood(
  step: OnboardingStep,
  recoveryState: GatewayRecoveryUiState? = null,
  setupErrorCode: OnboardingErrorCode = OnboardingErrorCode.None,
  setupScanErrorCode: OnboardingErrorCode = OnboardingErrorCode.None,
): MascotMood {
  if (
    setupErrorCode != OnboardingErrorCode.None ||
    setupScanErrorCode != OnboardingErrorCode.None ||
    recoveryState == GatewayRecoveryUiState.Failed
  ) {
    return MascotMood.Sad
  }
  return if (step == OnboardingStep.Recovery && recoveryState == GatewayRecoveryUiState.Connected) MascotMood.Celebrating else step.mascotMood
}

private const val NODE_APPROVAL_REFRESH_OBSERVE_TIMEOUT_MS = 750L
private const val NODE_APPROVAL_AUTO_REFRESH_MS = 2_000L

internal const val ANDROID_SETUP_GUIDE_URL = "https://docs.openclaw.ai/platforms/android"

private val OnboardingHorizontalPadding = 24.dp
private val OnboardingTopPadding = 12.dp
private val OnboardingBottomPadding = 20.dp

internal val OnboardingHeroTopOffset = 70.dp

internal val OnboardingHeroTopOffsetAfterHeader = 0.dp

internal val OnboardingHeroMarkSize = 78.dp

internal val OnboardingButtonHeight = 56.dp

internal val OnboardingActionGap = 10.dp

private val OnboardingBottomInset = 16.dp

private const val OnboardingFormStackBreakpointDp = 340f
private const val OnboardingLargeFontScale = 1.3f

internal fun onboardingContentPadding() =
  PaddingValues(
    start = OnboardingHorizontalPadding,
    top = OnboardingTopPadding,
    end = OnboardingHorizontalPadding,
    bottom = OnboardingBottomPadding,
  )

internal fun Modifier.onboardingActionButton() = fillMaxWidth().height(OnboardingButtonHeight)

internal fun onboardingFormUsesStackedLayout(
  availableWidthDp: Float,
  fontScale: Float,
): Boolean = availableWidthDp < OnboardingFormStackBreakpointDp || fontScale >= OnboardingLargeFontScale

internal data class OnboardingBackState(
  val step: OnboardingStep,
  val inlineQrScannerActive: Boolean = false,
)

internal fun onboardingBackStateAfterBack(
  step: OnboardingStep,
  lastGatewayInputSource: OnboardingGatewayInputSource = OnboardingGatewayInputSource.SetupScanner,
  setupCodeEntryOpenedFromScanner: Boolean = false,
  accessStage: OnboardingAccessStage = OnboardingAccessStage.InitialApproval,
): OnboardingBackState? =
  when (step) {
    OnboardingStep.Welcome -> null

    OnboardingStep.Gateway -> OnboardingBackState(OnboardingStep.Welcome)

    OnboardingStep.SetupCode,
    OnboardingStep.Manual,
    -> OnboardingBackState(OnboardingStep.Gateway)

    OnboardingStep.EnterSetupCode -> OnboardingBackState(OnboardingStep.SetupCode, inlineQrScannerActive = setupCodeEntryOpenedFromScanner)

    OnboardingStep.Recovery -> lastGatewayInputSource.recoveryBackState

    OnboardingStep.NodeApproval -> OnboardingBackState(accessStage.nodeApprovalBackStep)

    OnboardingStep.Permissions -> OnboardingBackState(accessStage.permissionsBackStep)
  }

/** First-run Android onboarding flow for gateway pairing and permission setup. */
@Composable
fun OnboardingFlow(
  viewModel: MainViewModel,
  modifier: Modifier = Modifier,
) {
  val appearanceThemeMode by viewModel.appearanceThemeMode.collectAsState()
  val appearanceThemeFamily by viewModel.appearanceThemeFamily.collectAsState()
  val appearanceAccentArgb by viewModel.appearanceAccentArgb.collectAsState()
  val gatewayAccentArgb by viewModel.gatewayAccentArgb.collectAsState()
  val onboardingDark = appearanceThemeMode.isDark(systemDark = isSystemInDarkTheme())
  ClawDesignTheme(dark = onboardingDark, family = appearanceThemeFamily, accentArgb = appearanceAccentArgb ?: gatewayAccentArgb) {
    val context = LocalContext.current
    val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
    val savedActiveTarget by viewModel.activeGatewayStableId.collectAsState()
    var onboardingTarget by rememberSaveable { mutableStateOf(savedActiveTarget) }
    val targetMatches = onboardingTarget != null && gatewayConnectionDisplay.targetStableId == onboardingTarget
    val showStatus = targetMatches || (gatewayConnectionDisplay.targetStableId == null && !gatewayConnectionDisplay.isConnected)
    val statusText = if (showStatus) gatewayConnectionDisplay.statusText else "Connecting…"
    val gatewayConnectionProblem = gatewayConnectionDisplay.problem.takeIf { showStatus }
    val ready = canFinishOnboarding(gatewayConnectionDisplay, onboardingTarget)
    val isNodeConnected by viewModel.isNodeConnected.collectAsState()
    val currentNodeCapabilityApproval by viewModel.nodeCapabilityApproval.collectAsState()
    val currentNodeApprovalAction by viewModel.nodeApprovalAction.collectAsState()
    val nodeCapabilityApproval = if (targetMatches) currentNodeCapabilityApproval else GatewayNodeCapabilityApproval.Loading
    val nodeApprovalAction = if (targetMatches) currentNodeApprovalAction else GatewayNodeApprovalActionState()
    val nodesDevicesRefreshing by viewModel.nodesDevicesRefreshing.collectAsState()
    val serverName by viewModel.serverName.collectAsState()
    val gateways by viewModel.gateways.collectAsState()
    val savedManualHost by viewModel.manualHost.collectAsState()
    val savedManualPort by viewModel.manualPort.collectAsState()
    val savedManualTls by viewModel.manualTls.collectAsState()
    val pendingTrust by viewModel.pendingGatewayTrust.collectAsState()
    val startAtGatewaySetup by viewModel.startOnboardingAtGatewaySetup.collectAsState()
    var step by rememberSaveable { mutableStateOf(OnboardingStep.Welcome) }
    var pendingProxyReview by remember { mutableStateOf<GatewayConnectPlan?>(null) }
    var pendingProxyInputSource by remember { mutableStateOf(OnboardingGatewayInputSource.Manual) }
    var pendingProxyName by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(savedActiveTarget, step) {
      if (onboardingTarget == null && step == OnboardingStep.Welcome) onboardingTarget = savedActiveTarget
    }
    var setupCode by rememberSaveable { mutableStateOf("") }
    var manualHost by rememberSaveable { mutableStateOf("") }
    var manualPort by rememberSaveable { mutableStateOf("18789") }
    var manualTls by rememberSaveable { mutableStateOf(false) }
    var token by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var setupErrorCode by rememberSaveable(stateSaver = OnboardingErrorCodeSaver) { mutableStateOf(OnboardingErrorCode.None) }
    var setupScanErrorCode by rememberSaveable(stateSaver = OnboardingErrorCodeSaver) { mutableStateOf(OnboardingErrorCode.None) }
    var attemptedGatewayName by rememberSaveable { mutableStateOf<String?>(null) }
    var lastGatewayInputSource by rememberSaveable { mutableStateOf(OnboardingGatewayInputSource.SetupScanner) }
    var inlineQrScannerActive by rememberSaveable { mutableStateOf(false) }
    var setupCodeEntryOpenedFromScanner by rememberSaveable { mutableStateOf(false) }
    var accessStage by rememberSaveable { mutableStateOf(OnboardingAccessStage.InitialApproval) }
    var nodeApprovalCheckRequested by rememberSaveable { mutableStateOf(false) }
    var nodeApprovalCheckRefreshStarted by rememberSaveable { mutableStateOf(false) }
    var nodeApprovalAutoContinueEnabled by rememberSaveable { mutableStateOf(false) }
    var nativeNodeApprovalRequested by rememberSaveable { mutableStateOf(false) }
    val nodeApprovalReady =
      canFinishNodeCapabilityApproval(ready, gatewayConnectionDisplay.nodeConnected, nodeCapabilityApproval) &&
        (
          accessStage != OnboardingAccessStage.PermissionReapproval ||
            nodeCapabilityApproval == GatewayNodeCapabilityApproval.Unsupported || nodeApprovalAction.verified
        )

    OpenClawSystemBarAppearance(lightAppearance = !onboardingDark)

    var cameraPermissionGranted by rememberSaveable {
      mutableStateOf(context.hasPermission(Manifest.permission.CAMERA))
    }
    val setupBarcodeScanner = remember { createSetupBarcodeScanner() }
    val cameraPermissionLauncher =
      rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        cameraPermissionGranted = granted
      }

    val permissionState = rememberPermissionState(context = context, viewModel = viewModel)

    DisposableEffect(setupBarcodeScanner) {
      onDispose { setupBarcodeScanner.close() }
    }

    fun goBack() {
      val next =
        onboardingBackStateAfterBack(
          step = step,
          lastGatewayInputSource = lastGatewayInputSource,
          setupCodeEntryOpenedFromScanner = setupCodeEntryOpenedFromScanner,
          accessStage = accessStage,
        ) ?: return
      permissionState.cancelRequest()
      inlineQrScannerActive = next.inlineQrScannerActive
      setupCodeEntryOpenedFromScanner = false
      step = next.step
    }

    BackHandler(
      enabled =
        onboardingBackStateAfterBack(
          step = step,
          lastGatewayInputSource = lastGatewayInputSource,
          accessStage = accessStage,
        ) != null,
    ) {
      goBack()
    }

    LaunchedEffect(startAtGatewaySetup) {
      if (startAtGatewaySetup) {
        step = OnboardingStep.Gateway
        viewModel.clearGatewaySetupStartRequest()
      }
    }

    DisposableEffect(viewModel, step) {
      val discovery =
        if (step == OnboardingStep.Gateway || step == OnboardingStep.Manual) {
          viewModel.startGatewayDiscovery()
        } else {
          null
        }
      onDispose { discovery?.cancel() }
    }

    fun resetNodeApprovalCheck(autoContinue: Boolean = false) {
      nativeNodeApprovalRequested = false
      nodeApprovalCheckRequested = false
      nodeApprovalCheckRefreshStarted = false
      nodeApprovalAutoContinueEnabled = autoContinue
    }

    fun advanceAfterNodeApproval() {
      resetNodeApprovalCheck()
      when (accessStage.nodeApprovalSuccess) {
        OnboardingNodeApprovalSuccess.ShowPermissions -> {
          accessStage = OnboardingAccessStage.InitialApproval
          step = OnboardingStep.Permissions
        }

        OnboardingNodeApprovalSuccess.CompleteOnboarding -> {
          viewModel.setOnboardingCompleted(true)
        }
      }
    }

    LaunchedEffect(step, nodeApprovalReady, nodeApprovalAction.verified, nativeNodeApprovalRequested) {
      if (step == OnboardingStep.NodeApproval && nativeNodeApprovalRequested && nodeApprovalAction.verified && nodeApprovalReady) {
        advanceAfterNodeApproval()
      }
    }

    LaunchedEffect(nodeApprovalCheckRequested, nodesDevicesRefreshing) {
      if (nodeApprovalCheckRequested && nodesDevicesRefreshing) {
        nodeApprovalCheckRefreshStarted = true
      }
    }

    LaunchedEffect(step, nodeApprovalCheckRequested, nodeApprovalCheckRefreshStarted, nodesDevicesRefreshing) {
      if (
        !nodeApprovalCheckShouldClearUnobservedRefresh(
          step = step,
          checkRequested = nodeApprovalCheckRequested,
          refreshStarted = nodeApprovalCheckRefreshStarted,
          nodesDevicesRefreshing = nodesDevicesRefreshing,
        )
      ) {
        return@LaunchedEffect
      }
      delay(NODE_APPROVAL_REFRESH_OBSERVE_TIMEOUT_MS)
      if (
        nodeApprovalCheckShouldClearUnobservedRefresh(
          step = step,
          checkRequested = nodeApprovalCheckRequested,
          refreshStarted = nodeApprovalCheckRefreshStarted,
          nodesDevicesRefreshing = nodesDevicesRefreshing,
        )
      ) {
        nodeApprovalCheckRequested = false
      }
    }

    LaunchedEffect(step, nodeApprovalReady, nodeApprovalCheckRequested, nodeApprovalCheckRefreshStarted, nodesDevicesRefreshing) {
      if (
        step == OnboardingStep.NodeApproval &&
        nodeApprovalCheckCanContinue(
          checkRequested = nodeApprovalCheckRequested,
          refreshStarted = nodeApprovalCheckRefreshStarted,
          nodesDevicesRefreshing = nodesDevicesRefreshing,
          ready = nodeApprovalReady,
        )
      ) {
        advanceAfterNodeApproval()
      }
    }

    LaunchedEffect(step, nodeApprovalReady, nodeCapabilityApproval, nodeApprovalAutoContinueEnabled, nativeNodeApprovalRequested) {
      if (
        nodeApprovalShouldAutoContinue(
          step = step,
          ready = nodeApprovalReady,
          nodeCapabilityApproval = nodeCapabilityApproval,
          autoContinueEnabled = nodeApprovalAutoContinueEnabled && !nativeNodeApprovalRequested,
        )
      ) {
        advanceAfterNodeApproval()
      }
    }

    LaunchedEffect(step, nodeCapabilityApproval, nodesDevicesRefreshing) {
      if (
        step != OnboardingStep.NodeApproval ||
        !nodeCapabilityApprovalNeedsUserAction(nodeCapabilityApproval) ||
        nodesDevicesRefreshing
      ) {
        return@LaunchedEffect
      }
      while (true) {
        delay(NODE_APPROVAL_AUTO_REFRESH_MS)
        viewModel.refreshNodesDevices()
      }
    }

    fun connectGateway(
      plan: GatewayConnectPlan,
      inputSource: OnboardingGatewayInputSource,
      attemptedName: String? = null,
    ) {
      inlineQrScannerActive = false
      pendingProxyReview = plan
      pendingProxyInputSource = inputSource
      pendingProxyName = attemptedName
    }

    pendingProxyReview?.let { plan ->
      GatewayProxyConnectionReview(
        viewModel = viewModel,
        plan = plan,
        onCancel = { pendingProxyReview = null },
        onConnect = { confirmed, browser ->
          pendingProxyReview = null
          setupErrorCode = OnboardingErrorCode.None
          setupScanErrorCode = OnboardingErrorCode.None
          attemptedGatewayName = pendingProxyName
          lastGatewayInputSource = pendingProxyInputSource
          onboardingTarget = null
          viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser, onTargetAdmitted = { onboardingTarget = it })
          step = OnboardingStep.Recovery
        },
      )
    }

    fun continueFromGatewayPairing() {
      if (nodeCapabilityApprovalNeedsUserAction(nodeCapabilityApproval)) {
        resetNodeApprovalCheck(autoContinue = true)
        accessStage = OnboardingAccessStage.InitialApproval
        step = OnboardingStep.NodeApproval
      } else {
        accessStage = OnboardingAccessStage.DirectPermissions
        step = OnboardingStep.Permissions
      }
    }

    fun checkNodeApproval() {
      nodeApprovalCheckRequested = true
      nodeApprovalCheckRefreshStarted = false
      viewModel.refreshNodesDevices()
      viewModel.refreshGatewayConnection()
    }

    fun showSetupScanError(errorCode: OnboardingErrorCode) {
      setupErrorCode = OnboardingErrorCode.None
      setupScanErrorCode = errorCode
      inlineQrScannerActive = false
    }

    fun pairFromSetupCode(
      code: String,
      inputSource: OnboardingGatewayInputSource,
    ) {
      val trimmed = code.trim()
      if (trimmed.isEmpty()) {
        setupErrorCode = OnboardingErrorCode.SetupCodeMissing
        return
      }
      val plan =
        resolveGatewayConnectPlan(
          useSetupCode = true,
          setupCode = trimmed,
          savedManualHost = manualHost,
          savedManualPort = manualPort,
          savedManualTls = manualTls,
          manualHostInput = manualHost,
          manualPortInput = manualPort,
          manualTlsInput = manualTls,
          bootstrapTokenInput = "",
          tokenInput = token,
          passwordInput = password,
        )
      if (plan == null) {
        val endpointError =
          decodeGatewaySetupCode(trimmed)
            ?.let { parseGatewayEndpointResult(it.url).error }
        setupErrorCode =
          endpointError?.let {
            onboardingErrorCode(it, GatewayEndpointInputSource.SETUP_CODE)
          } ?: OnboardingErrorCode.SetupCodeRejected
        return
      }
      connectGateway(plan = plan, inputSource = inputSource)
    }

    fun handleScannedSetupCode(
      scanned: GatewayScannedSetupCodeResult,
      inputSource: OnboardingGatewayInputSource,
    ) {
      if (scanned.setupCode == null) {
        val errorCode =
          when (scanned.error) {
            GatewayEndpointValidationError.INSECURE_REMOTE_URL,
            GatewayEndpointValidationError.IPV6_ZONE_ID_UNSUPPORTED,
            -> {
              onboardingErrorCode(scanned.error, GatewayEndpointInputSource.QR_SCAN)
            }

            else -> {
              OnboardingErrorCode.InvalidSetupQr
            }
          }
        showSetupScanError(errorCode)
        return
      }
      setupCode = scanned.setupCode
      setupScanErrorCode = OnboardingErrorCode.None
      pairFromSetupCode(scanned.setupCode, inputSource = inputSource)
    }

    fun pairFromManualFields() {
      if (manualTokenLooksLikeSetupCode(token)) {
        setupErrorCode = OnboardingErrorCode.ManualTokenLooksLikeSetupCode
        return
      }
      val transport =
        gatewayManualTransportPresentation(
          hostInput = manualHost,
          requestedTls = manualTls,
        )
      val plan =
        resolveGatewayConnectPlan(
          useSetupCode = false,
          setupCode = "",
          savedManualHost = savedManualHost,
          savedManualPort = savedManualPort.toString(),
          savedManualTls = savedManualTls,
          manualHostInput = manualHost,
          manualPortInput = manualPort,
          manualTlsInput = transport.effectiveTls,
          bootstrapTokenInput = "",
          tokenInput = token,
          passwordInput = password,
        )
      if (plan == null) {
        val endpointError =
          composeGatewayManualUrl(manualHost, manualPort, transport.effectiveTls)
            ?.let(::parseGatewayEndpointResult)
            ?.error
            ?: GatewayEndpointValidationError.INVALID_URL
        setupErrorCode = onboardingErrorCode(endpointError, GatewayEndpointInputSource.MANUAL)
        return
      }
      connectGateway(plan = plan, inputSource = OnboardingGatewayInputSource.Manual)
    }

    val galleryPicker =
      rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        setupErrorCode = OnboardingErrorCode.None
        val image =
          try {
            InputImage.fromFilePath(context, uri)
          } catch (_: Exception) {
            showSetupScanError(OnboardingErrorCode.ImageReadFailed)
            return@rememberLauncherForActivityResult
          }
        setupBarcodeScanner
          .process(image)
          .addOnSuccessListener { barcodes ->
            val scanned = resolveScannedSetupCodeResult(barcodes.asSequence().map { it.rawValue })
            if (scanned == null) {
              showSetupScanError(OnboardingErrorCode.ImageMissingQr)
              return@addOnSuccessListener
            }
            handleScannedSetupCode(scanned, inputSource = OnboardingGatewayInputSource.SetupGallery)
          }.addOnFailureListener {
            showSetupScanError(OnboardingErrorCode.ImageQrReadFailed)
          }
      }

    setupScanErrorCode.nativeTextOrNull()?.let { message ->
      SetupScanErrorDialog(
        message = message.resolveNativeTextResource(),
        mascotMood =
          onboardingMascotMood(
            step = step,
            setupScanErrorCode = setupScanErrorCode,
          ),
        onDismiss = { setupScanErrorCode = OnboardingErrorCode.None },
        onChooseAnotherImage = {
          setupScanErrorCode = OnboardingErrorCode.None
          galleryPicker.launch("image/*")
        },
        onEnterSetupCode = {
          setupScanErrorCode = OnboardingErrorCode.None
          setupErrorCode = OnboardingErrorCode.None
          inlineQrScannerActive = false
          setupCodeEntryOpenedFromScanner = false
          step = OnboardingStep.EnterSetupCode
        },
      )
    }

    pendingTrust?.let { prompt ->
      GatewayTrustDialog(
        prompt = prompt,
        confirmLabel = nativeString("Trust"),
        cancelLabel = nativeString("Cancel"),
        onAccept = { viewModel.acceptGatewayTrustPrompt(prompt, it) },
        onUseSystemTrust = { viewModel.useSystemGatewayTrustPrompt(prompt) },
        onDecline = { viewModel.declineGatewayTrustPrompt(prompt) },
      )
    }

    when (step) {
      OnboardingStep.Welcome -> {
        WelcomeScreen(
          modifier = modifier,
          mascotMood = onboardingMascotMood(step = step),
          onConnect = { step = OnboardingStep.Gateway },
        )
      }

      OnboardingStep.Gateway -> {
        GatewaySetupScreen(
          modifier = modifier,
          onBack = ::goBack,
          onSetupCode = {
            setupErrorCode = OnboardingErrorCode.None
            setupScanErrorCode = OnboardingErrorCode.None
            inlineQrScannerActive = false
            step = OnboardingStep.SetupCode
          },
          onManualSetup = {
            setupErrorCode = OnboardingErrorCode.None
            setupScanErrorCode = OnboardingErrorCode.None
            val nearbyGateway = gateways.firstOrNull()
            if (nearbyGateway == null) {
              attemptedGatewayName = null
            } else {
              manualPort = nearbyGatewayManualPort(nearbyGateway)
              manualTls = nearbyGatewayManualTls(nearbyGateway)
              manualHost = gatewayManualAddressForEditing(nearbyGateway.host, manualPort, manualTls)
              attemptedGatewayName = nearbyGateway.name
            }
            step = OnboardingStep.Manual
          },
        )
      }

      OnboardingStep.SetupCode -> {
        SetupCodeInstructionsScreen(
          modifier = modifier,
          scannerActive = inlineQrScannerActive,
          cameraPermissionGranted = cameraPermissionGranted,
          scanner = setupBarcodeScanner,
          onBack = ::goBack,
          onScan = {
            setupErrorCode = OnboardingErrorCode.None
            setupScanErrorCode = OnboardingErrorCode.None
            inlineQrScannerActive = true
            if (!cameraPermissionGranted) {
              cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            }
          },
          onRequestCameraPermission = { cameraPermissionLauncher.launch(Manifest.permission.CAMERA) },
          onCodeScanned = { rawValue -> handleScannedSetupCode(resolveScannedSetupCodeResult(rawValue), inputSource = OnboardingGatewayInputSource.SetupScanner) },
          onCameraError = {
            showSetupScanError(OnboardingErrorCode.CameraStartFailed)
          },
          onCloseScanner = { inlineQrScannerActive = false },
          onChooseFromGallery = {
            inlineQrScannerActive = false
            galleryPicker.launch("image/*")
          },
          onEnterSetupCode = {
            setupErrorCode = OnboardingErrorCode.None
            setupScanErrorCode = OnboardingErrorCode.None
            setupCodeEntryOpenedFromScanner = inlineQrScannerActive
            inlineQrScannerActive = false
            step = OnboardingStep.EnterSetupCode
          },
        )
      }

      OnboardingStep.EnterSetupCode -> {
        SetupCodeEntryScreen(
          modifier = modifier,
          setupCode = setupCode,
          error = setupErrorCode.nativeTextOrNull()?.resolveNativeTextResource(),
          mascotMood = onboardingMascotMood(step = step, setupErrorCode = setupErrorCode),
          onBack = ::goBack,
          onSetupCodeChange = {
            setupCode = it
            setupErrorCode = OnboardingErrorCode.None
          },
          onUseSetupCode = { pairFromSetupCode(setupCode, inputSource = OnboardingGatewayInputSource.SetupEntry) },
        )
      }

      OnboardingStep.Manual -> {
        ManualGatewaySetupScreen(
          modifier = modifier,
          manualHost = manualHost,
          manualTls = manualTls,
          token = token,
          password = password,
          error = setupErrorCode.nativeTextOrNull()?.resolveNativeTextResource(),
          mascotMood = onboardingMascotMood(step = step, setupErrorCode = setupErrorCode),
          onBack = ::goBack,
          onManualHostChange = {
            manualHost = it
            setupErrorCode = OnboardingErrorCode.None
          },
          onManualTlsChange = { manualTls = it },
          onTokenChange = {
            token = it
            setupErrorCode = OnboardingErrorCode.None
          },
          onPasswordChange = {
            password = it
            setupErrorCode = OnboardingErrorCode.None
          },
          onPair = ::pairFromManualFields,
        )
      }

      OnboardingStep.Recovery -> {
        GatewayRecoveryScreen(
          modifier = modifier,
          statusText = statusText,
          serverName = serverName,
          attemptedGatewayName = attemptedGatewayName,
          operatorConnected = ready,
          nodeConnected = showStatus && isNodeConnected,
          gatewayConnectionProblem = gatewayConnectionProblem,
          onBack = ::goBack,
          onRetry = viewModel::refreshGatewayConnection,
          onUseAuthenticatedSetup = {
            // Never move a credential-bearing LAN code to an unconfirmed proxy destination.
            setupCode = ""
            token = ""
            password = ""
            setupErrorCode = OnboardingErrorCode.None
            setupScanErrorCode = OnboardingErrorCode.None
            inlineQrScannerActive = false
            setupCodeEntryOpenedFromScanner = false
            step = OnboardingStep.EnterSetupCode
          },
          onConfigureProxy = {
            // Connection admission persists the target before connecting. Read its non-secret
            // endpoint after recreation rather than retaining the credential-bearing setup plan.
            val target = viewModel.pairedGateways.value.firstOrNull { it.stableId == viewModel.activeGatewayStableId.value }
            val host = target?.host
            val port = target?.port
            if (target == null || host == null || port == null) {
              step = OnboardingStep.Gateway
            } else {
              connectGateway(
                plan =
                  GatewayConnectPlan(
                    config =
                      GatewayConnectConfig(
                        host = host,
                        port = port,
                        tls = target.tls,
                        contextPath = target.contextPath,
                        bootstrapToken = "",
                        token = "",
                        password = "",
                      ),
                    savedAuthAction = GatewaySavedAuthAction.PRESERVE,
                  ),
                inputSource = lastGatewayInputSource,
                attemptedName = attemptedGatewayName,
              )
            }
          },
          onEnterFingerprint = viewModel::enterGatewayFingerprintManually,
          onContinue = ::continueFromGatewayPairing,
        )
      }

      OnboardingStep.NodeApproval -> {
        NodeApprovalScreen(
          modifier = modifier,
          approval = nodeCapabilityApproval,
          action = nodeApprovalAction,
          checkingApproval =
            nodeApprovalCheckingInProgress(
              checkRequested = nodeApprovalCheckRequested,
              refreshStarted = nodeApprovalCheckRefreshStarted,
              nodesDevicesRefreshing = nodesDevicesRefreshing,
            ),
          checkRequested = nodeApprovalCheckRequested,
          ready = nodeApprovalReady,
          canContinueToChat = ready,
          onBack = ::goBack,
          onContinueToChat = { if (canFinishOnboarding(viewModel.gatewayConnectionDisplay.value, onboardingTarget)) viewModel.setOnboardingCompleted(true) },
          onCopyCommand = { command -> context.copyTextWithConfirmation("OpenClaw pairing approval command", command, nativeText("Approval command copied").resolveNativeText()) },
          onCheckApproval = ::checkNodeApproval,
          onApprove = { requestId ->
            nodeApprovalCheckRequested = false
            nodeApprovalCheckRefreshStarted = false
            nativeNodeApprovalRequested = true
            viewModel.approveNodeCapabilities(requestId)
          },
        )
      }

      OnboardingStep.Permissions -> {
        PermissionSetupScreen(
          modifier = modifier,
          permissionState = permissionState,
          onBack = ::goBack,
          onContinue = {
            val requiresNodeSurfaceRefresh = permissionState.requiresNodeApprovalAfterApply
            permissionState.applyToViewModel()
            if (
              permissionContinueNeedsNodeApproval(
                ready = nodeApprovalReady,
                requiresNodeApprovalAfterApply = requiresNodeSurfaceRefresh,
                nodeCapabilityApproval = nodeCapabilityApproval,
              )
            ) {
              accessStage = OnboardingAccessStage.PermissionReapproval
              resetNodeApprovalCheck()
              viewModel.refreshNodesDevices()
              viewModel.refreshGatewayConnection()
              step = OnboardingStep.NodeApproval
            } else {
              if (requiresNodeSurfaceRefresh) {
                viewModel.refreshGatewayConnection()
              }
              viewModel.setOnboardingCompleted(true)
            }
          },
        )
      }
    }
  }
}

@Composable
internal fun OnboardingActions(content: @Composable ColumnScope.() -> Unit) {
  Column(modifier = Modifier.fillMaxWidth()) {
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OnboardingActionGap), content = content)
    Spacer(modifier = Modifier.height(OnboardingBottomInset))
  }
}

@Composable
internal fun InlineError(
  title: String,
  body: String,
) {
  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(5.dp)) {
    Text(text = title, style = ClawTheme.type.section, color = ClawTheme.colors.warning)
    Text(text = body, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}

@Composable
internal fun OnboardingHeader(
  title: NativeText,
  onBack: () -> Unit,
) {
  Surface(modifier = Modifier.fillMaxWidth(), color = ClawTheme.colors.canvas, contentColor = ClawTheme.colors.text) {
    Box(modifier = Modifier.fillMaxWidth().height(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) {
      Surface(
        onClick = onBack,
        modifier =
          Modifier
            .align(Alignment.CenterStart)
            .size(ClawTheme.spacing.touchTarget),
        color = Color.Transparent,
        contentColor = ClawTheme.colors.text,
      ) {
        Box(contentAlignment = Alignment.CenterStart) {
          Icon(imageVector = Icons.AutoMirrored.Filled.ArrowBack, contentDescription = nativeString("Back"), modifier = Modifier.size(23.dp))
        }
      }
      Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 56.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        val resolvedTitle = title.resolveNativeTextResource()
        if (resolvedTitle.isNotBlank()) {
          Text(text = resolvedTitle, style = ClawTheme.type.title, color = ClawTheme.colors.text, textAlign = TextAlign.Center)
        }
      }
    }
  }
}

internal enum class GatewayRecoveryUiState(
  val title: NativeText,
  val message: NativeText,
) {
  Connected(
    title = nativeText("Connected"),
    message = nativeText("Your Gateway is ready."),
  ),
  ApprovalRequired(
    title = nativeText("Pairing Gateway"),
    message = nativeText("Approve this phone on the gateway.\nThen retry the connection."),
  ),
  Pairing(
    title = nativeText("Pairing Gateway"),
    message = nativeText("Approval is in progress.\nOpenClaw will reconnect automatically."),
  ),
  Finishing(
    title = nativeText("Connecting Gateway"),
    message = nativeText("OpenClaw is checking gateway and node access."),
  ),
  Failed(
    title = nativeText("Connection issue"),
    message = nativeText("Check the Gateway connection and try again."),
  ),
}

internal enum class GatewayRecoveryPrimaryAction(
  val text: NativeText,
  val icon: ImageVector? = null,
) {
  Finish(text = nativeText("Continue")),
  Retry(text = nativeText("Retry connection"), icon = Icons.Default.WifiTethering),
  Back(text = nativeText("Go back"), icon = Icons.AutoMirrored.Filled.ArrowBack),
  UseAuthenticatedSetup(text = nativeText("Use authenticated setup code"), icon = Icons.Default.QrCode2),
}

internal enum class GatewayRecoveryProgressStatus {
  Complete,
  Current,
  Pending,
}

internal data class GatewayRecoveryProgressItem(
  val label: NativeText,
  val status: GatewayRecoveryProgressStatus,
)

internal fun gatewayRecoveryPrimaryAction(
  state: GatewayRecoveryUiState,
  problem: GatewayConnectionProblem? = null,
): GatewayRecoveryPrimaryAction? =
  when (state) {
    GatewayRecoveryUiState.Connected -> {
      GatewayRecoveryPrimaryAction.Finish
    }

    GatewayRecoveryUiState.Failed -> {
      when {
        problem?.requiresVerifiedSignIn == true -> GatewayRecoveryPrimaryAction.UseAuthenticatedSetup
        problem?.isNetworkFailure == true -> GatewayRecoveryPrimaryAction.Retry
        else -> GatewayRecoveryPrimaryAction.Back
      }
    }

    GatewayRecoveryUiState.ApprovalRequired -> {
      GatewayRecoveryPrimaryAction.Retry
    }

    GatewayRecoveryUiState.Pairing,
    GatewayRecoveryUiState.Finishing,
    -> {
      null
    }
  }

internal fun gatewayRecoveryShowsDiagnosticAction(
  state: GatewayRecoveryUiState,
  gatewayConnectionProblem: GatewayConnectionProblem?,
): Boolean =
  state == GatewayRecoveryUiState.Failed ||
    gatewayConnectionProblem != null

internal fun gatewayRecoveryDiagnosticText(
  statusText: String,
  gatewayName: String,
  operatorConnected: Boolean,
  nodeConnected: Boolean,
  gatewayPairingCanContinue: Boolean,
  gatewayConnectionProblem: GatewayConnectionProblem?,
  localizeLabel: (String) -> String = { label -> nativeString(label) },
): String =
  // Diagnostic labels are UI copy; values stay verbatim so copied evidence matches gateway state.
  listOf(
    localizeLabel("OpenClaw Android gateway diagnostic"),
    "${localizeLabel("Gateway")}: $gatewayName",
    "${localizeLabel("Status")}: $statusText",
    "${localizeLabel("Chat/operator connected")}: $operatorConnected",
    "${localizeLabel("Node connected")}: $nodeConnected",
    "${localizeLabel("Ready to continue")}: $gatewayPairingCanContinue",
    "${localizeLabel("Error code")}: ${gatewayConnectionProblem?.code ?: "n/a"}",
    "${localizeLabel("Reason")}: ${gatewayConnectionProblem?.reason ?: "n/a"}",
    "${localizeLabel("Request ID")}: ${gatewayConnectionProblem?.requestId ?: "n/a"}",
    "${localizeLabel("Next step")}: ${gatewayConnectionProblem?.recommendedNextStep ?: "n/a"}",
    "${localizeLabel("Retryable")}: ${gatewayConnectionProblem?.retryable ?: false}",
  ).joinToString("\n")

internal fun gatewayPairingUiState(
  gatewayPairingCanContinue: Boolean,
  statusText: String,
  gatewayConnectionProblem: GatewayConnectionProblem? = null,
): GatewayRecoveryUiState =
  when {
    gatewayPairingCanContinue -> GatewayRecoveryUiState.Connected

    gatewayConnectionProblem?.isPairingRequired == true &&
      !gatewayConnectionProblem.canAutoRetry -> GatewayRecoveryUiState.ApprovalRequired

    gatewayConnectionProblem?.isPairingRequired == true -> GatewayRecoveryUiState.Pairing

    gatewayConnectionProblem?.isNetworkFailure == true -> GatewayRecoveryUiState.Failed

    gatewayConnectionProblem?.pauseReconnect == true -> GatewayRecoveryUiState.Failed

    gatewayStatusLooksLikePairing(statusText) -> GatewayRecoveryUiState.Pairing

    gatewayStatusLooksLikeFailure(statusText) -> GatewayRecoveryUiState.Failed

    else -> GatewayRecoveryUiState.Finishing
  }

internal fun gatewayRecoveryProgressItems(
  state: GatewayRecoveryUiState,
  statusText: String = "",
): List<GatewayRecoveryProgressItem> =
  when (state) {
    GatewayRecoveryUiState.Finishing -> {
      finishingGatewayProgressItems(
        statusText = statusText,
      )
    }

    GatewayRecoveryUiState.Pairing -> {
      listOf(
        GatewayRecoveryProgressItem(nativeText("Gateway received this phone"), GatewayRecoveryProgressStatus.Complete),
        GatewayRecoveryProgressItem(nativeText("Waiting for device approval"), GatewayRecoveryProgressStatus.Current),
        GatewayRecoveryProgressItem(nativeText("Retrying automatically"), GatewayRecoveryProgressStatus.Pending),
      )
    }

    GatewayRecoveryUiState.ApprovalRequired -> {
      listOf(
        GatewayRecoveryProgressItem(nativeText("Gateway needs device approval"), GatewayRecoveryProgressStatus.Current),
        GatewayRecoveryProgressItem(nativeText("Run the approval command on the Gateway"), GatewayRecoveryProgressStatus.Pending),
      )
    }

    GatewayRecoveryUiState.Connected,
    GatewayRecoveryUiState.Failed,
    -> {
      emptyList()
    }
  }

private fun finishingGatewayProgressItems(statusText: String): List<GatewayRecoveryProgressItem> {
  val gatewayAccessComplete = gatewayStatusLooksLikePartialConnect(statusText)
  return listOf(
    GatewayRecoveryProgressItem(
      label = nativeText("Opening Gateway connection"),
      status = if (gatewayAccessComplete) GatewayRecoveryProgressStatus.Complete else GatewayRecoveryProgressStatus.Current,
    ),
    GatewayRecoveryProgressItem(
      label = nativeText("Checking pairing access"),
      status = if (gatewayAccessComplete) GatewayRecoveryProgressStatus.Complete else GatewayRecoveryProgressStatus.Pending,
    ),
    GatewayRecoveryProgressItem(
      label = nativeText("Checking node access"),
      status = if (gatewayAccessComplete) GatewayRecoveryProgressStatus.Current else GatewayRecoveryProgressStatus.Pending,
    ),
  )
}

/** Detects gateway-approved states where the Android node is still coming online. */
internal fun gatewayStatusLooksLikePartialConnect(statusText: String): Boolean {
  val lower = statusText.trim().lowercase()
  return lower.contains("operator offline") || lower.contains("node offline")
}

/** Detects explicit endpoint/auth failures surfaced as status text without structured details. */
internal fun gatewayStatusLooksLikeFailure(statusText: String): Boolean {
  val lower = statusText.trim().lowercase()
  return lower.startsWith("failed:") || lower.startsWith("error:") || lower.startsWith("gateway error:")
}

internal fun recoveryGatewayName(
  serverName: String?,
  attemptedGatewayName: String?,
): String =
  serverName
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?: attemptedGatewayName
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
    ?: "Home Gateway"

internal fun recoveryGatewayAuthDetail(gatewayConnectionProblem: GatewayConnectionProblem): String {
  if (gatewayConnectionProblem.requiresVerifiedSignIn) {
    return nativeString("For browser-only SSO, choose Browser sign-in when confirming the HTTPS Gateway. A node connection or setup code alone is not a user login. Ask for a setup code generated with openclaw qr --url and the proxy's wss:// address. The proxy must forward identity on WebSocket upgrades.")
  }
  return when (gatewayConnectionProblem.code) {
    "NETWORK_UNREACHABLE" -> {
      if (gatewayConnectionProblem.isTailscaleRoute && gatewayConnectionProblem.reason != "transport-cleanup") {
        nativeString("This address may use Tailscale. Open Tailscale and connect to the Gateway's tailnet, then retry. Check that the Gateway computer is online and OpenClaw is running.")
      } else {
        gatewayConnectionStatusForDisplay(gatewayConnectionProblem.message)
      }
    }

    "PROTOCOL_MISMATCH" -> {
      recoveryGatewayProtocolMismatchDetail(gatewayConnectionProblem)
    }

    "AUTH_BOOTSTRAP_TOKEN_INVALID" -> {
      nativeString("The code may have expired or been generated for another Gateway.")
    }

    "AUTH_DEVICE_TOKEN_MISMATCH",
    "AUTH_TOKEN_MISMATCH",
    -> {
      nativeString("Saved authentication is invalid. Re-authenticate or reset this gateway connection.")
    }

    "AUTH_PASSWORD_MISSING" -> {
      nativeString("Gateway password is required. Enter it again or edit this connection.")
    }

    "AUTH_PASSWORD_MISMATCH" -> {
      nativeString("Gateway password is invalid. Re-enter it or reset this gateway connection.")
    }

    "AUTH_TOKEN_MISSING" -> {
      nativeString("Gateway token is required. Enter it again or edit this connection.")
    }

    "CONTROL_UI_DEVICE_IDENTITY_REQUIRED",
    "DEVICE_IDENTITY_REQUIRED",
    -> {
      nativeString("Gateway requires this device identity. Re-authenticate or reset this gateway connection.")
    }

    else -> {
      when (gatewayConnectionProblem.recommendedNextStep) {
        "update_auth_credentials" -> nativeString("Saved authentication is invalid. Re-authenticate or reset this gateway connection.")
        "update_auth_configuration" -> nativeString("Gateway authentication is not configured. Edit this connection and try again.")
        "review_auth_configuration" -> nativeString("Gateway authentication needs review. Check gateway settings, then retry.")
        else -> gatewayConnectionProblem.message.takeIf { it.isNotBlank() } ?: nativeString("Gateway authentication needs attention.")
      }
    }
  }
}

internal fun gatewayNetworkRecoveryHelpUrl(problem: GatewayConnectionProblem?): String? =
  "https://tailscale.com/docs/install/android".takeIf {
    problem?.isNetworkFailure == true && problem.isTailscaleRoute && problem.reason != "transport-cleanup"
  }

private fun recoveryGatewayProtocolMismatchDetail(gatewayConnectionProblem: GatewayConnectionProblem): String {
  val clientMin = gatewayConnectionProblem.clientMinProtocol
  val clientMax = gatewayConnectionProblem.clientMaxProtocol
  val expected = gatewayConnectionProblem.expectedProtocol
  val summary =
    when {
      clientMax != null && expected != null && clientMax < expected -> nativeString("This app is older than the Gateway. Update OpenClaw on this device, then retry.")
      clientMin != null && expected != null && clientMin > expected -> nativeString("The Gateway is older than this app. Update OpenClaw on the Gateway host, then retry.")
      else -> nativeString("The app and Gateway use incompatible protocol versions. Update OpenClaw on both, then retry.")
    }
  return protocolMismatchVersions(clientMin, clientMax, expected)?.let { nativeString("\$summary \$details", summary, it) } ?: summary
}

internal fun recoveryGatewayProtocolMismatchCommand(
  gatewayConnectionProblem: GatewayConnectionProblem?,
): String? {
  if (gatewayConnectionProblem?.code != "PROTOCOL_MISMATCH") return null
  val clientMin = gatewayConnectionProblem.clientMinProtocol ?: return null
  val expected = gatewayConnectionProblem.expectedProtocol ?: return null
  return "openclaw update".takeIf { clientMin > expected }
}

private fun protocolMismatchVersions(
  clientMin: Int?,
  clientMax: Int?,
  expected: Int?,
): String? {
  val clientRange =
    when {
      clientMin == null && clientMax == null -> null
      clientMin != null && clientMin == clientMax -> "app protocol v$clientMin"
      clientMin != null && clientMax != null -> "app protocols v$clientMin-v$clientMax"
      clientMin != null -> "app protocol min v$clientMin"
      else -> "app protocol max v$clientMax"
    }
  val gatewayVersion = expected?.let { "gateway protocol v$it" }
  return listOfNotNull(clientRange, gatewayVersion)
    .takeIf { it.isNotEmpty() }
    ?.joinToString(prefix = "(", postfix = ").")
}

internal fun recoveryGatewayApprovalCommand(gatewayConnectionProblem: GatewayConnectionProblem?): String? {
  if (gatewayConnectionProblem?.isPairingRequired != true || gatewayConnectionProblem.canAutoRetry) return null
  val requestId = gatewayConnectionProblem.requestId?.trim()?.takeIf { it.isNotEmpty() }
  return if (requestId != null) {
    "openclaw devices approve $requestId"
  } else {
    "openclaw devices list"
  }
}

internal fun recoveryNodeApprovalCommand(pendingRequestId: String?): String {
  val requestId = pendingRequestId?.trim()?.takeIf { it.isNotEmpty() }
  return if (requestId != null) "openclaw nodes approve $requestId" else "openclaw nodes pending"
}

internal fun approvalRequestId(approval: GatewayNodeCapabilityApproval): String? =
  when (approval) {
    is GatewayNodeCapabilityApproval.PendingApproval -> approval.requestId
    is GatewayNodeCapabilityApproval.PendingReapproval -> approval.requestId
    else -> null
  }

internal fun nodeCapabilityApprovalNeedsUserAction(approval: GatewayNodeCapabilityApproval): Boolean =
  approval is GatewayNodeCapabilityApproval.PendingApproval ||
    approval is GatewayNodeCapabilityApproval.PendingReapproval ||
    approval == GatewayNodeCapabilityApproval.Unapproved

internal fun nodeApprovalCheckingInProgress(
  checkRequested: Boolean,
  refreshStarted: Boolean,
  nodesDevicesRefreshing: Boolean,
): Boolean = checkRequested && (!refreshStarted || nodesDevicesRefreshing)

internal fun nodeApprovalCheckShouldClearUnobservedRefresh(
  step: OnboardingStep,
  checkRequested: Boolean,
  refreshStarted: Boolean,
  nodesDevicesRefreshing: Boolean,
): Boolean =
  step == OnboardingStep.NodeApproval &&
    checkRequested &&
    !refreshStarted &&
    !nodesDevicesRefreshing

internal fun nodeApprovalCheckCanContinue(
  checkRequested: Boolean,
  refreshStarted: Boolean,
  nodesDevicesRefreshing: Boolean,
  ready: Boolean,
): Boolean =
  checkRequested &&
    refreshStarted &&
    !nodesDevicesRefreshing &&
    ready

internal fun nodeApprovalShouldAutoContinue(
  step: OnboardingStep,
  ready: Boolean,
  nodeCapabilityApproval: GatewayNodeCapabilityApproval,
  autoContinueEnabled: Boolean,
): Boolean =
  step == OnboardingStep.NodeApproval &&
    autoContinueEnabled &&
    ready &&
    !nodeCapabilityApprovalNeedsUserAction(nodeCapabilityApproval)

internal fun permissionContinueNeedsNodeApproval(
  ready: Boolean,
  requiresNodeApprovalAfterApply: Boolean,
  nodeCapabilityApproval: GatewayNodeCapabilityApproval,
): Boolean =
  (
    requiresNodeApprovalAfterApply &&
      nodeCapabilityApproval != GatewayNodeCapabilityApproval.Unsupported
  ) ||
    (
      !ready &&
        nodeCapabilityApprovalNeedsUserAction(nodeCapabilityApproval)
    )

/** One permission row plus launcher callback for onboarding's final setup step. */
internal enum class PermissionRowId(
  val title: NativeText,
  val subtitle: NativeText,
  val icon: ImageVector,
  private val permissions: List<String> = emptyList(),
) {
  Voice(nativeText("Microphone"), nativeText("Transcribe voice prompts"), Icons.Default.Mic, listOf(Manifest.permission.RECORD_AUDIO)),
  Camera(nativeText("Camera"), nativeText("Capture photos and clips from this phone"), Icons.Default.CameraAlt, listOf(Manifest.permission.CAMERA)),
  Location(nativeText("Location"), nativeText("Read this phone's location"), Icons.Default.LocationOn, listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)),
  Photos(nativeText("Photos"), nativeText("Read recent photos and media"), Icons.Default.Image),
  Contacts(nativeText("Contacts"), nativeText("Find people and contact details"), Icons.Default.Person, requiredContactPermissions),
  Calendar(nativeText("Calendar"), nativeText("Read and update events"), Icons.Default.CalendarMonth, requiredCalendarPermissions),
  Notifications(nativeText("Notifications"), nativeText("Show OpenClaw alerts"), Icons.Default.Notifications),
  NotificationListener(nativeText("Notification listener"), nativeText("Read selected app notifications"), Icons.Default.Sensors),
  Motion(nativeText("Motion"), nativeText("Share steps and activity"), Icons.Default.Sensors, listOf(Manifest.permission.ACTIVITY_RECOGNITION)),
  Sms(nativeText("SMS"), nativeText("Device access; Gateway opt-in still required"), Icons.Default.Notifications, listOf(Manifest.permission.SEND_SMS, Manifest.permission.READ_SMS)),
  CallLog(nativeText("Call Log"), nativeText("Show recent call history"), Icons.Default.Person, listOf(Manifest.permission.READ_CALL_LOG)),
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
  val statusText: NativeText = permissionRowStatusText(granted),
  val subtitle: NativeText = id.subtitle,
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

internal fun canFinishOnboarding(
  connection: ai.openclaw.app.GatewayConnectionDisplay,
  targetStableId: String?,
): Boolean = targetStableId != null && connection.targetStableId == targetStableId && connection.isConnected

internal fun canFinishNodeCapabilityApproval(
  isOperatorConnected: Boolean,
  isNodeConnected: Boolean,
  approval: GatewayNodeCapabilityApproval,
): Boolean =
  isOperatorConnected && isNodeConnected &&
    (approval == GatewayNodeCapabilityApproval.Approved || approval == GatewayNodeCapabilityApproval.Unsupported)

private val requiredContactPermissions = listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
private val requiredCalendarPermissions = listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

internal fun initialDeviceCapabilityEnabled(
  savedCapabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): Boolean = savedCapabilityEnabled && androidPermissionGranted

internal fun deviceCapabilityRowStatusText(
  capabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): NativeText =
  when {
    capabilityEnabled -> nativeText("Enabled")
    androidPermissionGranted -> nativeText("Off")
    else -> nativeText("Allow")
  }

internal fun deviceCapabilityAfterRowTap(
  currentCapabilityEnabled: Boolean,
  androidPermissionGranted: Boolean,
): Boolean? = if (androidPermissionGranted) !currentCapabilityEnabled else null

private fun permissionRowStatusText(granted: Boolean): NativeText = if (granted) nativeText("Allowed") else nativeText("Allow")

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
private fun rememberPermissionState(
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
        deviceCapabilityRowStatusText(
          capabilityEnabled = cameraGranted,
          androidPermissionGranted = cameraPermissionGranted,
        ),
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
        deviceCapabilityRowStatusText(locationGranted, locationPermissionGranted),
      ) {
        val nextCapabilityEnabled = deviceCapabilityAfterRowTap(locationGranted, hasLocationPermission(context))
        if (nextCapabilityEnabled != null) {
          locationGranted = nextCapabilityEnabled
        } else {
          request(PermissionRowId.Location.runtimePermissions)
        }
      },
      if (photosAvailable) PermissionRowModel(PermissionRowId.Photos, photosGranted) else null,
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
          statusText = if (smsReadGranted != smsSendGranted) nativeText("Partial") else permissionRowStatusText(smsGranted),
          subtitle =
            when {
              smsReadGranted && !smsSendGranted -> nativeText("Read allowed; send not granted. Gateway opt-in still required.")
              smsSendGranted && !smsReadGranted -> nativeText("Send allowed; read not granted. Gateway opt-in still required.")
              else -> PermissionRowId.Sms.subtitle
            },
        )
      } else {
        null
      },
      if (callLogAvailable) PermissionRowModel(PermissionRowId.CallLog, callLogGranted) else null,
    )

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

internal fun nearbyGatewayManualPort(endpoint: GatewayEndpoint): String = endpoint.port.toString()

internal fun nearbyGatewayManualTls(endpoint: GatewayEndpoint): Boolean =
  endpoint.tlsEnabled ||
    !endpoint.tlsFingerprintSha256.isNullOrBlank() ||
    !isLocalCleartextGatewayHost(endpoint.host)

/** Returns true when Android exposes any motion sensor that can back node motion commands. */
private fun hasMotionCapabilities(context: Context): Boolean {
  val sensorManager = context.getSystemService(SensorManager::class.java) ?: return false
  return sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) != null ||
    sensorManager.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) != null ||
    sensorManager.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR) != null
}
