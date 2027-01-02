package ai.openclaw.app.ui

import ai.openclaw.app.AUTH_TAB_DONE_SCHEME
import ai.openclaw.app.GatewayProviderSignInKind
import ai.openclaw.app.GatewayProviderSignInMethod
import ai.openclaw.app.ProviderAuthController
import ai.openclaw.app.ProviderAuthState
import ai.openclaw.app.ProviderLoopbackRedirect
import ai.openclaw.app.R
import ai.openclaw.app.authTabBrowser
import ai.openclaw.app.awaitLoopbackRedirect
import ai.openclaw.app.bindLoopbackRedirect
import ai.openclaw.app.canReportBrowserClose
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.parseGatewayModelProviders
import ai.openclaw.app.parseProviderSignInMethods
import ai.openclaw.app.providerLoopbackRedirect
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.auth.AuthTabIntent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

@Composable
internal fun ProviderSignInDialog(
  controller: ProviderAuthController,
  gatewayName: String = nativeString("Gateway"),
  connected: Boolean = true,
  initialProvider: String? = null,
  onRenew: () -> ProviderAuthController? = { null },
  onDone: (String) -> Unit = {},
  onDismiss: () -> Unit,
) {
  val state by controller.state.collectAsState()
  var chosen by remember { mutableStateOf<ProviderMethodRow?>(null) }
  var routed by remember { mutableStateOf(initialProvider == null) }
  LaunchedEffect(state.authStatus) {
    if (routed || state.authStatus == null) return@LaunchedEffect
    routed = true
    chosen = providerSignInRows(state).filter { it.provider.equals(initialProvider, ignoreCase = true) }.singleOrNull()
  }
  LaunchedEffect(controller) { controller.refresh() }
  DisposableEffect(controller) { onDispose { controller.close() } }
  AppDialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
    val row = chosen
    val method = row?.method
    if (method == null) {
      ProviderSignInMethodsPage(state, gatewayName, initialProvider, onDismiss, onRefresh = { controller.refresh(refresh = true) }, onChoose = { chosen = it })
    } else {
      ProviderSignInPage(
        controller = controller.takeIf { connected && it.usable },
        method = method,
        providerName = row.name,
        gatewayName = gatewayName,
        onLeave = onDismiss,
        onRestart = { method.choiceId?.let { (controller.takeIf(ProviderAuthController::usable) ?: onRenew())?.start(it) } },
        onOtherProviders = { chosen = null },
        onOpenModels = null,
        onDone = { onDone(method.provider) },
      )
    }
  }
}

private fun providerSignInRows(state: ProviderAuthState): List<ProviderMethodRow> {
  val providers = parseGatewayModelProviders(state.authStatus?.get("providers") as? JsonArray)
  val methods = parseProviderSignInMethods(state.authStatus?.get("providerCapabilities") as? JsonArray)
  return providerMethodRows(providers, methods).filter { it.method != null }
}

@Composable
private fun ProviderSignInMethodsPage(
  state: ProviderAuthState,
  gatewayName: String,
  initialProvider: String?,
  onDismiss: () -> Unit,
  onRefresh: () -> Unit,
  onChoose: (ProviderMethodRow) -> Unit,
) {
  val rows = remember(state.authStatus) { providerSignInRows(state) }
  val initial = rows.firstOrNull { it.provider.equals(initialProvider, ignoreCase = true) }
  CatalogPage(
    title = nativeString("Provider accounts"),
    onNavigate = onDismiss,
    actions = { CatalogRefreshButton(nativeString("Refresh sign-in methods"), enabled = !state.busy, onClick = onRefresh) },
  ) {
    when {
      rows.isNotEmpty() -> {
        ProviderMethodsContent(rows, initialQuery = initial?.name.orEmpty(), onOpenAccounts = {}, onSignIn = { method -> onChoose(rows.first { it.method == method }) })
      }

      state.busy || (state.authStatus == null && state.errorText == null) -> {
        CatalogBlank(icon = null, title = nativeString("Loading providers"))
      }

      state.errorText != null -> {
        CatalogFallback(
          ImageVector.vectorResource(R.drawable.ic_symbol_lock),
          title = nativeString("Sign-in unavailable"),
          detail = nativeString("Check your access to \$gateway.", gatewayName),
        )
      }

      else -> {
        CatalogBlank(
          ImageVector.vectorResource(R.drawable.ic_symbol_inbox),
          nativeString("No sign-in methods available"),
          nativeString("Refresh"),
          onAction = onRefresh,
        )
      }
    }
  }
}

@Composable
internal fun ProviderSignInPage(
  controller: ProviderAuthController?,
  method: GatewayProviderSignInMethod,
  providerName: String,
  gatewayName: String,
  onLeave: () -> Unit,
  onRestart: () -> Unit,
  onOtherProviders: () -> Unit,
  onOpenModels: (() -> Unit)?,
  onDone: () -> Unit,
) {
  val state = controller?.state?.collectAsState()?.value ?: ProviderAuthState(expired = true)
  val step = state.wizard?.get("step") as? JsonObject
  val savedRevision = remember(controller, method) { state.apiKeySaveRevision }
  val savedKey = method.kind == GatewayProviderSignInKind.ApiKey && state.apiKeySaveRevision > savedRevision
  var openWhenReady by remember(controller) { mutableStateOf(false) }
  val intro: @Composable (Dp) -> Unit = { markSize ->
    CatalogIntro(providerName, gatewayName, leading = { ProviderBrandIcon(method.provider, size = markSize) })
  }
  val error = state.errorText?.resolveNativeText()

  when {
    savedKey || state.signInComplete -> {
      BackHandler(onBack = onDone)
      CatalogPage(
        title = if (savedKey) nativeString("API key") else nativeString("Sign in"),
        onNavigate = onDone,
        footer = { ClawPrimaryButton(nativeString("Done"), onDone, Modifier.catalogSoleAction()) },
      ) {
        intro(if (savedKey) 32.dp else 34.dp)
        ProviderStatus(state.noticeText?.resolveNativeText()?.takeIf { savedKey } ?: nativeString("Sign-in complete"), R.drawable.ic_symbol_check_circle, status = ClawStatus.Success)
        error?.let { ProviderStatus(it, R.drawable.ic_symbol_sync_problem) }
        onOpenModels?.let {
          ClawRow(
            title = nativeString("All configured models"),
            detail = gatewayName,
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_view_list),
            emphasized = true,
            detailSpacing = 2.dp,
            onClick = it,
          )
        }
      }
    }

    state.expired && method.kind != GatewayProviderSignInKind.ApiKey -> {
      BackHandler(onBack = onLeave)
      CatalogPage(
        title = nativeString("Sign in"),
        onNavigate = onLeave,
        footer = {
          ClawTextButton(nativeString("Other providers"), onOtherProviders)
          ClawPrimaryButton(
            nativeString("Try again"),
            onClick = {
              openWhenReady = method.kind == GatewayProviderSignInKind.Browser
              onRestart()
            },
          )
        },
      ) {
        intro(32.dp)
        CatalogWarning(nativeString("This sign-in attempt expired."))
      }
    }

    method.kind == GatewayProviderSignInKind.ApiKey -> {
      ProviderApiKeyPage(state.busy, error, intro, gatewayName, onLeave, onSave = { controller?.setApiKey(method.provider, it) })
    }

    step == null || controller == null -> {
      val browser = method.kind == GatewayProviderSignInKind.Browser
      BackHandler(onBack = onLeave)
      CatalogPage(
        title = nativeString("Sign in"),
        onNavigate = onLeave,
        footer = {
          ClawTextButton(nativeString("Cancel"), onLeave)
          ClawPrimaryButton(
            text = if (browser) nativeString("Continue in browser") else nativeString("Continue"),
            onClick = {
              openWhenReady = browser
              onRestart()
            },
            enabled = !state.busy && !state.cancelling,
            loading = state.busy,
            icon = if (browser) ImageVector.vectorResource(R.drawable.ic_symbol_open_in_browser) else null,
          )
        },
      ) {
        intro(34.dp)
        error?.let { ProviderStatus(it, R.drawable.ic_symbol_error) }
        CatalogProse(if (browser) nativeString("Return to OpenClaw after signing in.") else nativeString("\$gateway will guide you through this sign-in.", gatewayName))
      }
    }

    else -> {
      key(controller, step.text("id")) {
        ProviderSignInStepPage(controller, state, step, intro, error, openWhenReady, onOpened = { openWhenReady = false }, onLeave)
      }
    }
  }
}

@Composable
private fun ProviderSignInStepPage(
  controller: ProviderAuthController,
  state: ProviderAuthState,
  step: JsonObject,
  intro: @Composable (Dp) -> Unit,
  error: String?,
  openNow: Boolean,
  onOpened: () -> Unit,
  onLeave: () -> Unit,
) {
  val type = step.text("type")
  val url = step.text("externalUrl")
  val loopback = remember(step) { providerLoopbackRedirect(state.activeAuthChoice, step) }
  val gatewayWorks = step.text("executor") == "gateway"
  val browser = rememberProviderBrowser(controller, url, loopback)
  var opened by rememberSaveable(step.text("id")) { mutableStateOf(false) }
  var typing by rememberSaveable(step.text("id")) { mutableStateOf(url == null) }
  val enabled = !state.busy && !state.cancelling
  val open = {
    opened = true
    browser.open()
  }
  LaunchedEffect(openNow, url) {
    if (openNow && url != null && step["deviceCode"] == null) {
      onOpened()
      open()
    }
  }

  if (typing && type !in setOf("note", "action", "progress")) {
    ProviderAnswerPage(step, enabled, state.busy, intro, error, onOpenBrowser = url?.let { { browser.openPlain() } }, onBack = { if (url == null) onLeave() else typing = false }, onAnswer = controller::answer)
    return
  }
  val waiting = gatewayWorks || browser.attempting || (opened && loopback == null)
  BackHandler(onBack = onLeave)
  CatalogPage(
    title = nativeString("Sign in"),
    onNavigate = onLeave,
    footer = {
      ClawTextButton(nativeString("Cancel"), onLeave)
      when {
        url != null && (!opened || (gatewayWorks && step["deviceCode"] != null) || (loopback != null && !browser.attempting)) -> {
          ClawPrimaryButton(nativeString("Continue in browser"), open, enabled = !browser.attempting, icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_browser))
        }

        gatewayWorks || browser.attempting -> {}

        type == "text" -> {
          ClawPrimaryButton(nativeString("Check sign-in"), onClick = { typing = true }, enabled = enabled)
        }

        else -> {
          ClawPrimaryButton(
            if (url == null) nativeString("Continue") else nativeString("Check sign-in"),
            onClick = { controller.answer(null) },
            enabled = enabled,
            loading = state.busy,
          )
        }
      }
    },
  ) {
    intro(34.dp)
    error?.let { ProviderStatus(it, R.drawable.ic_symbol_error) }
    val code = (step["deviceCode"] as? JsonObject)?.text("code")
    if (waiting) ProviderStatus(if (url == null) nativeString("Working on \$provider", step.text("title") ?: nativeString("your sign-in")) else nativeString("Waiting for the browser"), icon = null)
    if (code != null || url == null) {
      step.text("title")?.let { Text(it, Modifier.padding(horizontal = 12.dp, vertical = 4.dp), style = ClawTheme.type.section, color = ClawTheme.colors.text) }
      step.text("message")?.let { CatalogProse(it) }
    }
    code?.let {
      SelectionContainer(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
        Text(it, style = ClawTheme.type.mono.copy(fontSize = 21.sp, lineHeight = 28.sp), color = ClawTheme.colors.text)
      }
    }
    if (url != null && code == null) {
      CatalogProse(
        if (opened && loopback == null && !gatewayWorks) {
          nativeString("After signing in, return here and tap Check sign-in.")
        } else {
          nativeString("Return to OpenClaw after signing in.")
        },
      )
    }
    if (url != null && type == "text") {
      ClawRow(
        title = nativeString("Use a return address instead"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_link),
        emphasized = true,
        onClick = { typing = true },
      )
    }
  }
}

private class ProviderBrowser(
  val attempting: Boolean,
  val open: () -> Unit,
  val openPlain: () -> Unit,
)

@Composable
private fun rememberProviderBrowser(
  controller: ProviderAuthController,
  url: String?,
  loopback: ProviderLoopbackRedirect?,
): ProviderBrowser {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  val scope = rememberCoroutineScope()
  var attempt by remember { mutableStateOf<Job?>(null) }
  var closeOnResume by remember { mutableStateOf(false) }
  LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
    if (closeOnResume) attempt?.cancel()
  }
  val ordinaryBrowser =
    rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { attempt?.cancel() }
  val authTab =
    rememberLauncherForActivityResult(AuthTabIntent.AuthenticateUserResultContract()) { result ->
      if (result.resultCode != AuthTabIntent.RESULT_OK) attempt?.cancel()
    }
  val openPlain = { url?.let { uriHandler.openUri(it) } ?: Unit }
  val open = {
    if (loopback == null || url == null) {
      openPlain()
    } else if (attempt == null) {
      val next =
        scope.launch(start = CoroutineStart.LAZY) {
          try {
            val browser = authTabBrowser(context)
            val socket = bindLoopbackRedirect(loopback.port)
            if (socket == null) {
              openPlain()
              return@launch
            }
            socket.use {
              if (browser != null) {
                val tab = AuthTabIntent.Builder().build()
                tab.intent.setPackage(browser)
                tab.launch(authTab, url.toUri(), AUTH_TAB_DONE_SCHEME)
              } else {
                val intent = Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
                if (intent.canReportBrowserClose(context)) {
                  ordinaryBrowser.launch(intent)
                } else {
                  // A separate-task browser has no finish result. Returning to OpenClaw ends this attempt.
                  closeOnResume = true
                  openPlain()
                }
              }
              socket.awaitLoopbackRedirect(loopback, closeAuthTab = browser != null)?.let { redirect ->
                controller.answerAppRedirect(loopback.stepId, redirect)
              }
            }
          } finally {
            closeOnResume = false
            attempt = null
          }
        }
      attempt = next
      next.start()
    }
  }
  return ProviderBrowser(attempt != null, open, openPlain)
}

@Composable
private fun ProviderApiKeyPage(
  busy: Boolean,
  error: String?,
  intro: @Composable (Dp) -> Unit,
  gatewayName: String,
  onCancel: () -> Unit,
  onSave: (String) -> Unit,
) {
  var apiKey by remember { mutableStateOf("") }
  BackHandler(onBack = onCancel)
  CatalogPage(
    title = nativeString("API key"),
    onNavigate = onCancel,
    footer = {
      ClawTextButton(nativeString("Cancel"), onCancel)
      ClawPrimaryButton(nativeString("Save API key"), onClick = { onSave(apiKey) }, enabled = apiKey.isNotBlank() && !busy, loading = busy)
    },
  ) {
    intro(32.dp)
    error?.let { ProviderStatus(it, R.drawable.ic_symbol_error) }
    ProviderField(nativeString("API key"), apiKey, { apiKey = it }, enabled = !busy, sensitive = true)
    CatalogProse(nativeString("Keys are stored on \$gateway.", gatewayName))
  }
}

@Composable
private fun ProviderAnswerPage(
  step: JsonObject,
  enabled: Boolean,
  busy: Boolean,
  intro: @Composable (Dp) -> Unit,
  error: String?,
  onOpenBrowser: (() -> Unit)?,
  onBack: () -> Unit,
  onAnswer: (JsonElement?) -> Unit,
) {
  val type = step.text("type")
  var text by remember { mutableStateOf(if (type == "text") step.text("initialValue").orEmpty() else "") }
  var selected by remember { mutableStateOf((step["initialValue"] as? JsonArray)?.toSet().orEmpty()) }
  val address = onOpenBrowser != null
  BackHandler(onBack = onBack)
  CatalogPage(
    title = if (address) nativeString("Return address") else nativeString("Sign in"),
    onNavigate = onBack,
    footer = {
      if (type == "confirm") {
        ClawTextButton(nativeString("No"), onClick = { onAnswer(JsonPrimitive(false)) }, enabled = enabled)
        ClawPrimaryButton(nativeString("Yes"), onClick = { onAnswer(JsonPrimitive(true)) }, enabled = enabled, loading = busy)
      } else {
        ClawTextButton(nativeString("Cancel"), onBack)
        if (type != "select") {
          ClawPrimaryButton(
            nativeString("Continue"),
            onClick = { onAnswer(if (type == "multiselect") JsonArray(selected.toList()) else JsonPrimitive(text)) },
            enabled = enabled && (!address || text.isNotBlank()),
            loading = busy,
          )
        }
      }
    },
  ) {
    intro(32.dp)
    error?.let { ProviderStatus(it, R.drawable.ic_symbol_error) }
    if (!address) {
      step.text("title")?.let { Text(it, Modifier.padding(horizontal = 12.dp, vertical = 4.dp), style = ClawTheme.type.section, color = ClawTheme.colors.text) }
      step.text("message")?.let { CatalogProse(it) }
    }
    when (type) {
      "text" -> {
        ProviderField(
          label = if (address) nativeString("Return address") else step.text("placeholder") ?: nativeString("Your answer"),
          value = text,
          onValueChange = { text = it },
          enabled = enabled,
          sensitive = (step["sensitive"] as? JsonPrimitive)?.booleanOrNull == true,
        )
      }

      "select", "multiselect" -> {
        ProviderOptions(step, type == "multiselect", selected, enabled, onToggle = { selected = if (it in selected) selected - it else selected + it }, onSelect = onAnswer)
      }
    }
    onOpenBrowser?.let {
      CatalogProse(nativeString("If sign-in doesn’t finish, paste the address from your browser."))
      ClawRow(
        title = nativeString("Open sign-in page"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_open_in_browser),
        emphasized = true,
        onClick = it,
      )
    }
  }
}

@Composable
private fun ColumnScope.ProviderOptions(
  step: JsonObject,
  multiple: Boolean,
  selected: Set<JsonElement>,
  enabled: Boolean,
  onToggle: (JsonElement) -> Unit,
  onSelect: (JsonElement) -> Unit,
) {
  (step["options"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { option ->
    val value = option["value"] ?: JsonNull
    val checked = value in selected
    ClawRow(
      title = option.text("label").orEmpty(),
      modifier =
        if (multiple) {
          Modifier.toggleable(checked, enabled = enabled, role = Role.Checkbox) { onToggle(value) }
        } else {
          Modifier.selectable(checked, enabled = enabled, role = Role.Button) { onSelect(value) }
        },
      detail = option.text("hint"),
      icon =
        ImageVector
          .vectorResource(if (checked) R.drawable.ic_symbol_check else R.drawable.ic_symbol_radio_button_unchecked)
          .takeIf { multiple },
      emphasized = true,
      detailSpacing = 2.dp,
    )
  }
}

@Composable
private fun ProviderField(
  label: String,
  value: String,
  onValueChange: (String) -> Unit,
  enabled: Boolean,
  sensitive: Boolean,
) {
  val shape = RoundedCornerShape(8.dp)
  val style = ClawTheme.type.label.copy(lineHeight = 21.sp)
  Column(Modifier.padding(start = 12.dp, top = 14.dp, end = 12.dp, bottom = 6.dp)) {
    Text(label, style = style, color = ClawTheme.colors.textMuted)
    // The String editor retains its initial password semantics, just like ClawTextField.
    // Recreate only the editor when sensitivity changes; the step still owns its answer.
    key(sensitive) {
      BasicTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = Modifier.padding(top = 6.dp).fillMaxWidth().semantics { contentDescription = label },
        enabled = enabled,
        textStyle = style.copy(color = ClawTheme.colors.text),
        cursorBrush = SolidColor(ClawTheme.colors.accent),
        singleLine = sensitive,
        keyboardOptions =
          if (sensitive) {
            KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false)
          } else {
            KeyboardOptions(autoCorrectEnabled = false)
          },
        visualTransformation = if (sensitive) PasswordVisualTransformation() else VisualTransformation.None,
        decorationBox = { editor ->
          Box(
            Modifier
              .fillMaxWidth()
              .heightIn(min = 56.dp)
              .background(ClawTheme.colors.surface, shape)
              .border(1.dp, ClawTheme.colors.border, shape)
              .padding(12.dp),
            contentAlignment = Alignment.CenterStart,
          ) { editor() }
        },
      )
    }
  }
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotEmpty)
