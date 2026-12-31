package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

private const val WORKSHOP_PATH = "/skills/workshop"

/** A Gateway page below the Control UI base path, with the localized name the title bar shows. */
internal data class DashboardPage(
  val path: String,
  val title: String,
)

@Composable
internal fun DashboardPagesScreen(
  onBack: () -> Unit,
  onOpenPage: (DashboardPage) -> Unit,
  onOpenAutomations: () -> Unit,
) {
  @Composable
  fun PageRow(
    title: String,
    @DrawableRes icon: Int,
    path: String,
  ) {
    ClawRow(title = title, icon = ImageVector.vectorResource(icon), emphasized = true, onClick = { onOpenPage(DashboardPage(path, title)) })
  }

  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(modifier = Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      ClawTopBar(title = nativeString("Dashboard pages"), onNavigate = onBack, titleMaxLines = Int.MAX_VALUE)
      Column(
        modifier =
          Modifier
            .verticalScroll(rememberScrollState())
            .widthIn(max = 776.dp)
            .fillMaxWidth()
            .padding(start = 8.dp, end = 8.dp, bottom = 12.dp),
      ) {
        PageRow(nativeString("Activity"), R.drawable.ic_symbol_notifications, "/activity")
        PageRow(nativeString("Systems"), R.drawable.ic_symbol_desktop_windows, "/systems")
        PageRow(nativeString("Workboard"), R.drawable.ic_symbol_view_kanban, "/workboard")
        PageRow(nativeString("Skill Workshop"), R.drawable.ic_symbol_construction, WORKSHOP_PATH)
        PageRow(nativeString("Devices"), R.drawable.ic_symbol_devices, "/settings/devices")
        ClawSectionLabel(nativeString("Settings and reports"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
        PageRow(nativeString("Dashboard settings"), R.drawable.ic_symbol_settings, "/settings")
        PageRow(nativeString("Usage"), R.drawable.ic_symbol_bar_chart, "/usage")
        ClawRow(
          title = nativeString("Automations"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
          emphasized = true,
          onClick = onOpenAutomations,
        )
      }
    }
  }
}

/** One Gateway page without the web sidebar. Chats open in the app and a desktop opens over the page. */
@Composable
internal fun DashboardPageScreen(
  viewModel: MainViewModel,
  page: DashboardPage,
  onBack: () -> Unit,
  onOpenChat: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val methods by viewModel.gatewayMethods.collectAsState()
  val webBack = remember(page) { ControlUiBack() }
  val workshop = page.path == WORKSHOP_PATH
  var desktopSource by rememberSaveable(page) { mutableStateOf<String?>(null) }
  var route by remember(page, controlPage) { mutableStateOf(page.path) }
  var documentTitle by remember(page, controlPage) { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun openChat(
    sessionKey: String?,
    agentId: String,
  ) {
    if (sessionKey == null) viewModel.selectChatAgent(agentId) else viewModel.switchChatSession(sessionKey, agentId)
    onOpenChat()
  }

  Box(Modifier.fillMaxSize()) {
    ControlUiScreenFrame(
      title = if (route.substringBefore('?') == page.path.substringBefore('?')) page.title else dashboardPageTitle(documentTitle) ?: page.title,
      onBack = { webBack.request(onBack) },
      modifier = if (desktopSource != null) Modifier.clearAndSetSemantics {} else Modifier.imePadding(),
      fullWidthContent = true,
    ) {
      HostedPage(
        name = page.title,
        page = controlPage,
        isConnected = connection.isConnected,
        gatewayName = gatewayName,
        onBack = onBack,
        isReconnecting = connection.isConnecting,
        unavailable = !gatewayOffersDashboardPage(methods, page.path),
        unavailableDetail = nativeString("\$name doesn’t offer \$page.", gatewayName ?: nativeString("Gateway"), page.title),
        unavailableMessage = if (workshop) ({ WorkshopOff(onBack) }) else null,
      ) { hosted, onAuthRefused ->
        DisposableEffect(webBack) { onDispose { webBack.handler = null } }
        key(hosted, page) {
          ControlUiWebView(
            page = hosted,
            url = hosted.baseUrl.trimEnd('/') + page.path,
            modifier = Modifier.fillMaxSize(),
            interactive = desktopSource == null,
            embedded = true,
            back = webBack,
            onUnhandledBack = onBack,
            onLeaveRoute = { next ->
              val chat = controlUiSessionTarget(next)
              val source = desktopSourceFromRoute(next)
              when {
                chat?.sessionRef != null -> {
                  // The web page shows the chat unless the Gateway finds the one this link names.
                  route = next
                  scope.launch {
                    val sessionKey =
                      try {
                        viewModel.resolveSession(controlUiSessionLookup(chat.agentId, chat.sessionRef))
                      } catch (err: CancellationException) {
                        throw err
                      } catch (_: Exception) {
                        null
                      }
                    if (sessionKey != null && route == next) openChat(sessionKey, chat.agentId)
                  }
                  false
                }

                chat != null -> {
                  openChat(chat.sessionKey, chat.agentId)
                  true
                }

                source != null -> {
                  desktopSource = source
                  true
                }

                else -> {
                  route = next
                  false
                }
              }
            },
            onDocumentTitle = { documentTitle = it },
            pageName = page.title,
            onAuthRefused = onAuthRefused,
          )
        }
      }
    }
    desktopSource?.let { source ->
      BackHandler { desktopSource = null }
      Box(Modifier.fillMaxSize().pointerInput(Unit) {}) {
        DesktopScreen(viewModel = viewModel, source = source, onBack = { desktopSource = null })
      }
    }
  }
}

/** A plugin page exists only while its plugin runs. Unknown [methods] leave the page to report that itself. */
internal fun gatewayOffersDashboardPage(
  methods: Set<String>?,
  path: String,
): Boolean =
  when {
    methods == null -> true
    path.substringBefore('?') == "/workboard" -> methods.any { it.startsWith("workboard.") }
    path.substringBefore('?') == WORKSHOP_PATH -> "skills.workshop.list" in methods
    else -> true
  }

private val unreadCount = Regex("^\\(\\d+\\) ")

/** Drops the unread count and product name that the Control UI puts around a page name. */
internal fun dashboardPageTitle(documentTitle: String?): String? =
  documentTitle
    ?.substringBeforeLast(" — ", missingDelimiterValue = "")
    ?.replace(unreadCount, "")
    ?.ifBlank { null }

/** A null [sessionKey] is the main chat of [agentId], unless [sessionRef] holds a short link only the Gateway can match. */
internal data class ControlUiSessionTarget(
  val sessionKey: String?,
  val agentId: String,
  val sessionRef: String? = null,
)

private val shortSessionId = Regex("(?:^|-)([0-9a-fA-F]{8,32})$")

/** The `sessions.resolve` request for a short link: a title that may end in part of the chat's ID. */
internal fun controlUiSessionLookup(
  agentId: String,
  sessionRef: String,
): JsonObject =
  buildJsonObject {
    put("agentId", agentId)
    put("allowMissing", true)
    val shortId = shortSessionId.find(sessionRef)?.groupValues?.get(1)
    if (shortId != null) {
      put("shortId", shortId.lowercase())
      sessionRef
        .dropLast(shortId.length)
        .trimEnd('-')
        .ifEmpty { null }
        ?.let { put("slugHint", it) }
    } else {
      putJsonObject("reference") {
        put("key", "agent:$agentId:$sessionRef")
        put("slug", sessionRef)
      }
    }
  }

/** Reads the chat a Control UI link names. */
internal fun controlUiSessionTarget(route: String): ControlUiSessionTarget? {
  val uri = "https://gateway$route".toUri()
  val segments = uri.pathSegments
  if (segments.size < 2 || segments[0] !in setOf("chat", "dashboard")) return null
  val agentId = segments[1]
  val exactKey = uri.getQueryParameter("__openclawSessionKey")?.takeIf(String::isNotBlank)
  return when {
    exactKey != null -> ControlUiSessionTarget(exactKey, agentId)
    segments.size == 2 -> ControlUiSessionTarget(null, agentId)
    segments[2] == "~key" && segments.size > 3 -> ControlUiSessionTarget("agent:$agentId:" + segments.drop(3).joinToString(":", transform = ::decodeDashboardPathSegment), agentId)
    segments[2] != "~key" && segments.size == 3 -> ControlUiSessionTarget(null, agentId, sessionRef = segments[2])
    else -> null
  }
}

private fun decodeDashboardPathSegment(segment: String): String =
  when {
    segment == "~dot" -> "."
    segment == "~dotdot" -> ".."
    segment.startsWith("~~") -> segment.drop(1)
    else -> segment
  }

private fun desktopSourceFromRoute(route: String): String? {
  val segments = "https://gateway$route".toUri().pathSegments
  val selector = segments.indexOf("source")
  return segments.getOrNull(selector + 1)?.takeIf { segments.take(2) == listOf("focus", "desktop") && selector > 0 }
}

@Composable
private fun WorkshopOff(onBack: () -> Unit) {
  WorkspaceMessage(
    title = nativeString("Skill Workshop is off"),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_construction),
    modifier = Modifier.padding(top = 12.dp),
    detail = nativeString("An admin can turn it on in Plugins."),
    verticalAlignment = Alignment.Top,
  ) {
    ClawSecondaryButton(nativeString("Go back"), onBack)
  }
}
