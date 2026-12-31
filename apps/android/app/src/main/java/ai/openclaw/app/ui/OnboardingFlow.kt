package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodeApprovalActionState
import ai.openclaw.app.GatewayNodeCapabilityApproval
import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.isLocalCleartextGatewayHost
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import androidx.activity.compose.BackHandler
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
import androidx.compose.material.icons.filled.QrCode2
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
import kotlinx.coroutines.delay

internal enum class OnboardingStep(
  val mascotMood: MascotMood = MascotMood.Idle,
) {
  Welcome,
  Gateway,
  Manual,
  Recovery(MascotMood.Working),
  NodeApproval(MascotMood.Thinking),
  Permissions(MascotMood.Curious),
}

/** Whether node access follows pairing or a permission change; each returns to where it was asked. */
internal enum class OnboardingAccessStage(
  val nodeApprovalBackStep: OnboardingStep,
) {
  Pairing(OnboardingStep.Recovery),
  PermissionChange(OnboardingStep.Permissions),
}

internal enum class OnboardingGatewayInputSource(
  val recoveryBackStep: OnboardingStep,
) {
  SetupCode(OnboardingStep.Gateway),
  Manual(OnboardingStep.Manual),
}

/** Visible errors outrank step defaults; connected recovery is the only pre-handoff success surface. */
internal fun onboardingMascotMood(
  step: OnboardingStep,
  recoveryState: GatewayRecoveryUiState? = null,
): MascotMood {
  if (recoveryState == GatewayRecoveryUiState.Failed) return MascotMood.Sad
  return if (step == OnboardingStep.Recovery && recoveryState == GatewayRecoveryUiState.Connected) MascotMood.Celebrating else step.mascotMood
}

private const val NODE_APPROVAL_REFRESH_OBSERVE_TIMEOUT_MS = 750L
private const val NODE_APPROVAL_AUTO_REFRESH_MS = 2_000L
private const val NODE_ACCESS_CHECK_TIMEOUT_MS = 5_000L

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

internal fun onboardingContentPadding() =
  PaddingValues(
    start = OnboardingHorizontalPadding,
    top = OnboardingTopPadding,
    end = OnboardingHorizontalPadding,
    bottom = OnboardingBottomPadding,
  )

internal fun Modifier.onboardingActionButton() = fillMaxWidth().height(OnboardingButtonHeight)

internal fun onboardingStepAfterBack(
  step: OnboardingStep,
  lastGatewayInputSource: OnboardingGatewayInputSource = OnboardingGatewayInputSource.SetupCode,
  accessStage: OnboardingAccessStage = OnboardingAccessStage.Pairing,
): OnboardingStep? =
  when (step) {
    OnboardingStep.Welcome -> null
    OnboardingStep.Gateway -> OnboardingStep.Welcome
    OnboardingStep.Manual -> OnboardingStep.Gateway
    OnboardingStep.Recovery -> lastGatewayInputSource.recoveryBackStep
    OnboardingStep.NodeApproval -> accessStage.nodeApprovalBackStep
    OnboardingStep.Permissions -> OnboardingStep.Recovery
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
    val setupMethods = rememberSaveable(saver = GatewaySetupMethodsState.Saver) { GatewaySetupMethodsState() }
    val manualForm = rememberSaveable(saver = ManualGatewayFormState.Saver) { ManualGatewayFormState() }
    var attemptedGatewayName by rememberSaveable { mutableStateOf<String?>(null) }
    var lastGatewayInputSource by rememberSaveable { mutableStateOf(OnboardingGatewayInputSource.SetupCode) }
    var pairingChecked by rememberSaveable { mutableStateOf(false) }
    var accessStage by rememberSaveable { mutableStateOf(OnboardingAccessStage.Pairing) }
    var nodeApprovalCheckRequested by rememberSaveable { mutableStateOf(false) }
    var nodeApprovalCheckRefreshStarted by rememberSaveable { mutableStateOf(false) }
    var nodeApprovalAutoContinueEnabled by rememberSaveable { mutableStateOf(false) }
    var nativeNodeApprovalRequested by rememberSaveable { mutableStateOf(false) }
    val nodeApprovalReady =
      canFinishNodeCapabilityApproval(ready, gatewayConnectionDisplay.nodeConnected, nodeCapabilityApproval) &&
        (
          accessStage != OnboardingAccessStage.PermissionChange ||
            nodeCapabilityApproval == GatewayNodeCapabilityApproval.Unsupported || nodeApprovalAction.verified
        )

    OpenClawSystemBarAppearance(lightAppearance = !onboardingDark)

    val permissionState = rememberPermissionState(context = context, viewModel = viewModel)

    fun goBack() {
      if (step == OnboardingStep.Gateway && setupMethods.back()) return
      val previous = onboardingStepAfterBack(step, lastGatewayInputSource, accessStage) ?: return
      permissionState.cancelRequest()
      val checkingAccess = viewModel.nodeCapabilityApproval.value == GatewayNodeCapabilityApproval.Loading
      if (step == OnboardingStep.Recovery && (checkingAccess || !canFinishOnboarding(viewModel.gatewayConnectionDisplay.value, onboardingTarget))) {
        viewModel.disconnect()
      }
      step = previous
    }

    BackHandler(enabled = onboardingStepAfterBack(step, lastGatewayInputSource, accessStage) != null) { goBack() }

    LaunchedEffect(startAtGatewaySetup) {
      if (startAtGatewaySetup) {
        setupMethods.restart(SetupMethodPage.Methods)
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
      if (accessStage == OnboardingAccessStage.PermissionChange) viewModel.setOnboardingCompleted(true) else step = OnboardingStep.Recovery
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
        (step != OnboardingStep.NodeApproval && step != OnboardingStep.Recovery) ||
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
          attemptedGatewayName = pendingProxyName
          lastGatewayInputSource = pendingProxyInputSource
          onboardingTarget = null
          viewModel.saveGatewayConfigAndConnect(confirmed, launchBrowser = browser, onTargetAdmitted = { onboardingTarget = it })
          pairingChecked = false
          step = OnboardingStep.Recovery
        },
      )
    }

    fun openNodeApproval() {
      resetNodeApprovalCheck(autoContinue = true)
      accessStage = OnboardingAccessStage.Pairing
      step = OnboardingStep.NodeApproval
    }

    fun approveNodeAccess(requestId: String) {
      nodeApprovalCheckRequested = false
      nodeApprovalCheckRefreshStarted = false
      nativeNodeApprovalRequested = true
      viewModel.approveNodeCapabilities(requestId)
    }

    fun openChat() {
      if (!canFinishOnboarding(viewModel.gatewayConnectionDisplay.value, onboardingTarget)) return
      // Something that opened the app, such as a share, already chose where to land.
      if (viewModel.requestedHomeDestination.value == null) viewModel.requestHomeDestination(HomeDestination.Chat)
      viewModel.setOnboardingCompleted(true)
    }

    fun checkNodeApproval() {
      nodeApprovalCheckRequested = true
      nodeApprovalCheckRefreshStarted = false
      viewModel.refreshNodesDevices()
      viewModel.refreshGatewayConnection()
    }

    fun pairFromSetupCode(
      code: String,
      source: SetupCodeSource,
    ) {
      val plan =
        resolveGatewayConnectPlan(
          useSetupCode = true,
          setupCode = code,
          savedManualHost = savedManualHost,
          savedManualPort = savedManualPort.toString(),
          savedManualTls = savedManualTls,
          manualHostInput = "",
          manualPortInput = "",
          manualTlsInput = true,
          bootstrapTokenInput = "",
          tokenInput = "",
          passwordInput = "",
        )
      if (plan == null) {
        setupMethods.reject(setupCodeRejection(null, source))
      } else {
        connectGateway(plan = plan, inputSource = OnboardingGatewayInputSource.SetupCode)
      }
    }

    fun pairFromManualFields() {
      val plan =
        manualForm.resolve {
          resolveGatewayConnectPlan(
            useSetupCode = false,
            setupCode = "",
            savedManualHost = savedManualHost,
            savedManualPort = savedManualPort.toString(),
            savedManualTls = savedManualTls,
            manualHostInput = manualForm.address,
            manualPortInput = "",
            manualTlsInput = manualForm.secure,
            bootstrapTokenInput = "",
            tokenInput = manualForm.token,
            passwordInput = manualForm.password,
          )
        }
      if (plan != null) connectGateway(plan = plan, inputSource = OnboardingGatewayInputSource.Manual)
    }

    pendingTrust?.let { prompt ->
      GatewayTrustDialog(
        prompt = prompt,
        onAccept = { viewModel.acceptGatewayTrustPrompt(prompt, it) },
        onUseSystemTrust = { viewModel.useSystemGatewayTrustPrompt(prompt) },
        onDecline = {
          viewModel.declineGatewayTrustPrompt(prompt)
          if (step == OnboardingStep.Recovery) goBack()
        },
      )
    }

    when (step) {
      OnboardingStep.Welcome -> {
        WelcomeScreen(
          modifier = modifier,
          onContinue = { step = OnboardingStep.Gateway },
        )
      }

      OnboardingStep.Gateway -> {
        GatewaySetupMethods(
          state = setupMethods,
          modifier = modifier,
          onBack = ::goBack,
          onManual = {
            if (manualForm.address.isBlank()) {
              gateways.firstOrNull()?.let {
                val tls = nearbyGatewayManualTls(it)
                manualForm.prefill(gatewayManualAddressForEditing(it.host, it.port.toString(), tls), tls)
              }
            }
            step = OnboardingStep.Manual
          },
          onSetupCode = ::pairFromSetupCode,
          reviewing = pendingProxyReview != null,
        )
      }

      OnboardingStep.Manual -> {
        ManualGatewayScreen(
          form = manualForm,
          modifier = modifier,
          onBack = ::goBack,
          onTest = ::pairFromManualFields,
          onUseSetupCode = {
            manualForm.clearSecret()
            setupMethods.restart(SetupMethodPage.Code)
            step = OnboardingStep.Gateway
          },
        )
      }

      OnboardingStep.Recovery -> {
        fun useNewCode(page: SetupMethodPage) {
          // Never move a credential-bearing LAN code to an unconfirmed proxy destination.
          manualForm.clearSecret()
          setupMethods.restart(page)
          step = OnboardingStep.Gateway
        }
        val gatewayName = recoveryGatewayName(serverName, attemptedGatewayName)
        if (!ready && gatewayConnectionProblem?.code == "AUTH_BOOTSTRAP_TOKEN_INVALID") {
          SetupCodeRefusedScreen(
            modifier = modifier,
            gatewayName = gatewayName,
            report = gatewayRecoveryDiagnosticText(statusText, gatewayName, ready, showStatus && isNodeConnected, ready, gatewayConnectionProblem),
            onBack = ::goBack,
            onScan = { useNewCode(SetupMethodPage.Scan) },
            onEnterCode = { useNewCode(SetupMethodPage.Code) },
          )
          return@ClawDesignTheme
        }
        val recoveryState = gatewayPairingUiState(ready, statusText, gatewayConnectionProblem)
        // A Gateway that never reports node access must not hold back a working chat.
        var accessCheckExpired by remember(ready) { mutableStateOf(false) }
        LaunchedEffect(ready) {
          if (ready) {
            delay(NODE_ACCESS_CHECK_TIMEOUT_MS)
            accessCheckExpired = true
          }
        }
        when {
          ready && nodeCapabilityApprovalNeedsUserAction(nodeCapabilityApproval) -> {
            NodeAccessRequestScreen(
              gatewayName = gatewayName,
              action = nodeApprovalAction,
              onBack = ::goBack,
              onContinueToChat = ::openChat,
              onApprove = ::approveNodeAccess,
              onUseComputer = {
                viewModel.requestNodeAccess()
                openNodeApproval()
              },
              modifier = modifier,
            )
            return@ClawDesignTheme
          }

          ready && nodeCapabilityApproval == GatewayNodeCapabilityApproval.Loading && !accessCheckExpired -> {
            GatewayPairingScreen(gatewayName, reached = true, paired = true, onCancel = ::goBack, modifier = modifier)
            return@ClawDesignTheme
          }

          ready -> {
            GatewayConnectedScreen(
              gatewayName = gatewayName,
              onBack = ::goBack,
              onPermissions = { step = OnboardingStep.Permissions },
              onOpenChat = ::openChat,
              modifier = modifier,
            )
            return@ClawDesignTheme
          }

          recoveryState == GatewayRecoveryUiState.ApprovalRequired -> {
            GatewayApprovalScreen(
              gatewayName = gatewayName,
              problem = gatewayConnectionProblem,
              report = gatewayRecoveryDiagnosticText(statusText, gatewayName, ready, showStatus && isNodeConnected, ready, gatewayConnectionProblem),
              stillWaiting = pairingChecked,
              onBack = ::goBack,
              onCheckAgain = {
                pairingChecked = true
                viewModel.refreshGatewayConnection()
              },
              modifier = modifier,
            )
            return@ClawDesignTheme
          }

          recoveryState == GatewayRecoveryUiState.Pairing || recoveryState == GatewayRecoveryUiState.Finishing -> {
            val partial = gatewayStatusLooksLikePartialConnect(statusText)
            GatewayPairingScreen(
              gatewayName,
              reached = partial || recoveryState == GatewayRecoveryUiState.Pairing,
              paired = partial,
              onCancel = ::goBack,
              modifier = modifier,
            )
            return@ClawDesignTheme
          }
        }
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
          onUseAuthenticatedSetup = { useNewCode(SetupMethodPage.Code) },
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
        )
      }

      OnboardingStep.NodeApproval -> {
        NodeApprovalScreen(
          modifier = modifier,
          gatewayName = recoveryGatewayName(serverName, attemptedGatewayName),
          approval = nodeCapabilityApproval,
          action = nodeApprovalAction,
          checking =
            nodeApprovalCheckingInProgress(
              checkRequested = nodeApprovalCheckRequested,
              refreshStarted = nodeApprovalCheckRefreshStarted,
              nodesDevicesRefreshing = nodesDevicesRefreshing,
            ),
          stillWaiting = nodeApprovalCheckRequested && !nodeApprovalReady,
          onBack = ::goBack,
          onContinueToChat = (::openChat).takeIf { ready },
          onCheckAgain = ::checkNodeApproval,
          onApprove = ::approveNodeAccess,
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
              accessStage = OnboardingAccessStage.PermissionChange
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

internal fun nearbyGatewayManualTls(endpoint: GatewayEndpoint): Boolean =
  endpoint.tlsEnabled ||
    !endpoint.tlsFingerprintSha256.isNullOrBlank() ||
    !isLocalCleartextGatewayHost(endpoint.host)
