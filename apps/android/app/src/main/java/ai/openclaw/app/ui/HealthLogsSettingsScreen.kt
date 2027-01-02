package ai.openclaw.app.ui

import ai.openclaw.app.GatewayHealthLogsSummary
import ai.openclaw.app.GatewayLogEntry
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.takeUtf16Safe
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private const val RECENT_LOG_LIMIT = 12
private const val LOG_TITLE_LIMIT = 120
private const val RAW_LOG_LIMIT = 4_000

/** Settings health screen for gateway/node status and recent gateway logs. */
@Composable
internal fun HealthLogsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenGateway: () -> Unit = {},
) {
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  // A log entry belongs to the Gateway it came from.
  var selectedEntry by remember(activeGatewayStableId) { mutableStateOf<GatewayLogEntry?>(null) }
  SettingsRefreshOnConnect(isConnected) { viewModel.refreshHealthLogs() }
  BackHandler(enabled = selectedEntry != null) { selectedEntry = null }

  rememberSaveableStateHolder().SaveableStateProvider(if (selectedEntry == null) "home" else "entry") {
    val entry = selectedEntry
    if (entry == null) {
      HealthLogsPage(viewModel, onLogClick = { selectedEntry = it }, onOpenGateway = onOpenGateway, onBack = onBack)
    } else {
      LogEntryPage(entry, onBack = { selectedEntry = null })
    }
  }
}

@Composable
private fun HealthLogsPage(
  viewModel: MainViewModel,
  onLogClick: (GatewayLogEntry) -> Unit,
  onOpenGateway: () -> Unit,
  onBack: () -> Unit,
) {
  val isConnected by viewModel.isConnected.collectAsState()
  val isNodeConnected by viewModel.isNodeConnected.collectAsState()
  val logsState by viewModel.healthLogsState.collectAsState()
  val gatewayName = rememberActiveGatewayName(viewModel)

  SettingsPage(
    title = nativeString("Health & logs"),
    onBack = onBack,
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        contentDescription = nativeString("Refresh"),
        onClick = viewModel::refreshHealthLogs,
        enabled = isConnected && !logsState.refreshing,
      )
    },
  ) {
    if (isConnected) {
      ReadinessGroup(viewModel, isNodeConnected)
      logsState.errorText?.let { error ->
        ClawStatusStrip(
          text = error.resolveNativeTextResource(),
          modifier = Modifier.settingsPageStrip(),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          status = ClawStatus.Danger,
          actionLabel = nativeString("Retry"),
          onAction = viewModel::refreshHealthLogs,
        )
      }
      logsState.summary?.let { RecentLogs(it, onLogClick) }
    } else {
      GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection)
      SettingsGroup(nativeString("This phone")) {
        SettingsRow(title = nativeString("Node"), value = if (isNodeConnected) nativeString("Online") else nativeString("Waiting"))
        SettingsRow(
          title = nativeString("Gateway"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
          detail = gatewayName,
          onClick = onOpenGateway,
        )
      }
    }
  }
}

@Composable
private fun ReadinessGroup(
  viewModel: MainViewModel,
  isNodeConnected: Boolean,
) {
  val chatHealthOk by viewModel.chatHealthOk.collectAsState()
  val models by viewModel.modelCatalog.collectAsState()
  val pendingRunCount by viewModel.pendingRunCount.collectAsState()
  val voiceCaptureMode by viewModel.voiceCaptureMode.collectAsState()
  val talkModeEnabled by viewModel.talkModeEnabled.collectAsState()
  val talkModeListening by viewModel.talkModeListening.collectAsState()
  val talkModeSpeaking by viewModel.talkModeSpeaking.collectAsState()
  val talkAwaitingAgent by viewModel.talkAwaitingAgent.collectAsState()
  val talkStatus by viewModel.talkModeStatusText.collectAsState()
  val voiceActive =
    voiceRuntimeReady(
      voiceCaptureMode = voiceCaptureMode,
      talkModeEnabled = talkModeEnabled,
      talkModeListening = talkModeListening,
      talkModeSpeaking = talkModeSpeaking,
      talkAwaitingAgent = talkAwaitingAgent,
    )
  SettingsGroup(nativeString("Readiness")) {
    SettingsRow(title = nativeString("Gateway"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns), value = nativeString("Online"))
    SettingsRow(
      title = nativeString("Node"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_smartphone),
      value = if (isNodeConnected) nativeString("Online") else nativeString("Waiting"),
    )
    SettingsRow(
      title = nativeString("Chat"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat),
      value = if (chatHealthOk) nativeString("Ready") else nativeString("Not ready"),
    )
    SettingsRow(title = nativeString("Models"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_view_in_ar), value = models.size.toString())
    SettingsRow(
      title = nativeString("Voice"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_mic),
      value = if (voiceActive) nativeString(talkStatus) else nativeString("Off"),
    )
    SettingsRow(title = nativeString("Active runs"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_play_arrow), value = pendingRunCount.toString())
  }
}

internal fun voiceRuntimeReady(
  voiceCaptureMode: VoiceCaptureMode,
  talkModeEnabled: Boolean,
  talkModeListening: Boolean,
  talkModeSpeaking: Boolean,
  talkAwaitingAgent: Boolean,
): Boolean =
  voiceCaptureMode != VoiceCaptureMode.Off ||
    talkModeEnabled ||
    talkModeListening ||
    talkModeSpeaking ||
    talkAwaitingAgent

@Composable
private fun RecentLogs(
  summary: GatewayHealthLogsSummary,
  onLogClick: (GatewayLogEntry) -> Unit,
) {
  if (summary.entries.isEmpty()) {
    SettingsNote(nativeString("No recent logs."))
    return
  }
  SettingsGroup(nativeString("Recent logs")) {
    summary.entries.takeLast(RECENT_LOG_LIMIT).asReversed().forEach { entry ->
      SettingsRow(
        title = logEntryTitle(entry.message),
        detail = listOfNotNull(rememberLogTime(entry.time), logLevelLabel(entry.level)).joinToString(" · "),
        onClick = { onLogClick(entry) },
        trailing = {
          Icon(
            ImageVector.vectorResource(R.drawable.ic_symbol_article),
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = ClawTheme.colors.textMuted,
          )
        },
      )
    }
  }
}

@Composable
private fun LogEntryPage(
  entry: GatewayLogEntry,
  onBack: () -> Unit,
) {
  SettingsPage(title = nativeString("Log entry"), onBack = onBack) {
    SettingsGroup {
      SettingsRow(title = entry.message, icon = ImageVector.vectorResource(R.drawable.ic_symbol_article))
      SettingsRow(title = nativeString("Time"), value = rememberLogTime(entry.time) ?: nativeString("Unknown"))
      SettingsRow(title = nativeString("Level"), value = logLevelLabel(entry.level) ?: nativeString("Unknown"))
      SettingsRow(title = nativeString("Subsystem"), value = entry.subsystem ?: nativeString("Unknown"))
    }
    SettingsDisclosure(nativeString("Raw log")) { SettingsCode(remember(entry.raw) { readableRawLog(entry.raw) }) }
  }
}

private fun logEntryTitle(message: String): String = if (message.length <= LOG_TITLE_LIMIT) message else message.takeUtf16Safe(LOG_TITLE_LIMIT).trimEnd() + "…"

private val rawLogJson = Json { prettyPrint = true }

private fun readableRawLog(raw: String): String =
  runCatching { rawLogJson.encodeToString(JsonElement.serializer(), rawLogJson.parseToJsonElement(raw)) }
    .getOrDefault(raw)
    .takeUtf16Safe(RAW_LOG_LIMIT)

@Composable
private fun rememberLogTime(value: String?): String? {
  val use24Hour = DateFormat.is24HourFormat(LocalContext.current)
  val locale = LocalConfiguration.current.locales[0]
  return remember(value, use24Hour, locale) { logTimeLabel(value, use24Hour, locale) }
}

/** Gateway timestamps are ISO strings with or without an offset; anything else is shown as sent. */
internal fun logTimeLabel(
  value: String?,
  use24Hour: Boolean,
  locale: Locale,
  zone: ZoneId = ZoneId.systemDefault(),
): String? {
  val raw = value?.trim()?.takeIf(String::isNotEmpty) ?: return null
  val instant = runCatching { OffsetDateTime.parse(raw).toInstant() }.recoverCatching { Instant.parse(raw) }.getOrNull() ?: return raw
  return instant.atZone(zone).format(DateTimeFormatter.ofPattern(if (use24Hour) "HH:mm:ss" else "h:mm:ss a", locale))
}

private fun logLevelLabel(level: String?): String? =
  when (level?.lowercase()) {
    "trace" -> nativeString("Trace")
    "debug" -> nativeString("Debug")
    "info" -> nativeString("Info")
    "warn" -> nativeString("Warning")
    "error" -> nativeString("Error")
    "fatal" -> nativeString("Fatal")
    else -> null
  }
