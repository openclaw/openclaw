package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.MainViewModel.GatewayAdditionRequest
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.i18n.nativeString
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import java.util.concurrent.atomic.AtomicBoolean

private enum class GatewayAdditionStep {
  Methods,
  Manual,
}

/** Adding never touches the current connection: input stays in memory until Connect is confirmed. */
@Composable
internal fun GatewayAdditionDialog(
  viewModel: MainViewModel,
  request: GatewayAdditionRequest,
) {
  val active = remember(request) { AtomicBoolean(true) }
  val methods =
    rememberSaveable(request, saver = GatewaySetupMethodsState.Saver) {
      val pickImage = request.start == SetupMethodPage.Image
      GatewaySetupMethodsState(listOf(if (pickImage) SetupMethodPage.Methods else request.start), pickImage)
    }
  val form = remember(request) { ManualGatewayFormState(secureByDefault = true) }
  var step by remember(request) { mutableStateOf(if (request.manual) GatewayAdditionStep.Manual else GatewayAdditionStep.Methods) }
  var reviewed by remember(request) { mutableStateOf<GatewayConnectConfig?>(null) }
  val review = reviewed?.let { rememberGatewayDestinationReview(viewModel, it) }
  val handoff by viewModel.gatewayConnectionHandoff.collectAsState()
  val proxySaveFailure by request.proxySaveFailure.collectAsState()
  val savingProxy = handoff.pending && proxySaveFailure == null
  val gateways by viewModel.pairedGateways.collectAsState()

  fun isCurrent() = active.get() && viewModel.gatewayAdditionRequest.value === request

  fun cancel() {
    if (!savingProxy) viewModel.dismissGatewayAddition(request)
  }

  fun back() {
    when {
      savingProxy || review?.back() == true -> Unit
      reviewed != null -> reviewed = null
      step == GatewayAdditionStep.Manual -> step = GatewayAdditionStep.Methods
      !methods.back() -> cancel()
    }
  }
  DisposableEffect(request) {
    onDispose {
      active.set(false)
      methods.editCode("")
      form.clearSecret()
    }
  }

  ConnectDialog(onDismissRequest = { back() }, title = nativeString("Connect Gateway"), modifier = Modifier.testTag("gateway-addition")) {
    when {
      review != null -> {
        GatewayDestinationReview(
          viewModel = viewModel,
          state = review,
          onCancel = { cancel() },
          onBack = { back() },
          enabled = !handoff.pending,
          error =
            when (proxySaveFailure) {
              GatewayProxySaveResult.ACCOUNT_LOCKED -> gatewayProxyAccountLockedMessage()
              GatewayProxySaveResult.FAILED -> nativeString("Could not save proxy login. Try again.")
              GatewayProxySaveResult.SAVED, null -> null
            },
          note = nativeString("Already saved. Your saved connection settings will be used.").takeIf { gateways.any { it.stableId == review.endpoint.stableId } },
        ) { action, browser ->
          if (isCurrent()) viewModel.saveGatewayConfigAndConnect(GatewayConnectPlan(review.config, GatewaySavedAuthAction.REPLACE_SETUP, action), request, browser)
        }
      }

      step == GatewayAdditionStep.Manual -> {
        ManualGatewayScreen(
          form = form,
          onBack = { back() },
          onTest = {
            val plan =
              form.resolve {
                resolveGatewayConnectConfig(false, "", form.address, "", form.secure, "", form.token, form.password)
                  ?.let { GatewayConnectPlan(it, GatewaySavedAuthAction.REPLACE_SETUP) }
              }
            if (plan != null && isCurrent()) reviewed = plan.config
          },
          onUseSetupCode = {
            form.clearSecret()
            methods.open(SetupMethodPage.Code)
            step = GatewayAdditionStep.Methods
          },
        )
      }

      else -> {
        GatewaySetupMethods(
          state = methods,
          onBack = { back() },
          onManual = { step = GatewayAdditionStep.Manual },
          onSetupCode = { code, source ->
            val config = resolveGatewayConnectConfig(true, code, "", "", false, "", "", "")
            when {
              !isCurrent() -> Unit
              config == null -> methods.reject(setupCodeRejection(null, source))
              else -> reviewed = config
            }
          },
        )
      }
    }
  }
}
