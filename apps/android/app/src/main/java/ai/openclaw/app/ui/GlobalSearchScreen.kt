package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessageHit
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowValue
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

private const val RECENT_SESSION_COUNT = 6

internal sealed interface SearchPage {
  val title: String

  data class Settings(
    val route: SettingsRoute,
  ) : SearchPage {
    override val title: String get() = route.title.resolveNativeText()
  }

  data class Destination(
    val destination: SidebarDestination,
  ) : SearchPage {
    override val title: String get() = destination.localizedLabel()
  }
}

internal fun searchPages(
  query: String,
  desktopObserveAvailable: Boolean,
): List<SearchPage> {
  if (query.isEmpty()) return emptyList()
  val destinations = SidebarDestination.entries.filter { it.tab != null && it != SidebarDestination.Home }.map(SearchPage::Destination)
  val routes = SettingsRoute.entries.filter { it != SettingsRoute.SignOut && it.isAvailable(desktopObserveAvailable) }
  return destinations.filter { it.title.contains(query, ignoreCase = true) } +
    routes
      .filter { route ->
        listOfNotNull(route.title, route.category?.title).any { it.resolveNativeText().contains(query, ignoreCase = true) }
      }.map(SearchPage::Settings)
}

private data class MessageSearchState(
  val hits: List<ChatMessageHit> = emptyList(),
  val loading: Boolean = false,
  val failed: Boolean = false,
)

@Composable
private fun rememberMessageSearch(
  viewModel: MainViewModel,
  query: String,
  retries: Int,
): MessageSearchState {
  val connected by viewModel.isConnected.collectAsState()
  val requesterConnection by viewModel.gatewayCatalogRevision.collectAsState()
  if (query.isEmpty() || !connected) return MessageSearchState()
  return key(requesterConnection, query, retries) {
    var state by remember { mutableStateOf(MessageSearchState(loading = true)) }
    LaunchedEffect(Unit) {
      delay(250)
      val hits = viewModel.searchChatMessages(query)
      state = MessageSearchState(hits = hits.orEmpty(), failed = hits == null)
    }
    state
  }
}

@Composable
internal fun GlobalSearchScreen(
  viewModel: MainViewModel,
  onDismiss: () -> Unit,
  onOpenPage: (SearchPage) -> Unit,
  onOpenSession: (ChatSessionEntry) -> Unit,
  onOpenMessage: (ChatMessageHit) -> Unit,
) {
  val connected by viewModel.isConnected.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val desktopObserveAvailable by viewModel.desktopObserveAvailable.collectAsState()
  val requests = rememberSessionRequests(viewModel)
  var input by rememberSaveable { mutableStateOf("") }
  var messageRetries by rememberSaveable { mutableIntStateOf(0) }
  val focus = remember { FocusRequester() }
  val keyboard = LocalSoftwareKeyboardController.current
  LaunchedEffect(focus) {
    focus.requestFocus()
    keyboard?.show()
  }
  val query = input.trim()
  val found = rememberSessionBrowserSearchState(viewModel, sessions, query = query, archived = false)
  val archived = if (query.isEmpty() || !connected) null else rememberSessionBrowserSearchState(viewModel, sessions, query = query, archived = true)
  val messages = rememberMessageSearch(viewModel, query, messageRetries)
  val nowMs = remember(sessions, query) { System.currentTimeMillis() }
  val sessionRows =
    if (query.isEmpty()) {
      overviewRecentSessions(sessions, nowMs, limit = RECENT_SESSION_COUNT)
    } else {
      val titled = sessions.filter { sessionPresentationTitle(it) { nativeString("Main chat") }.contains(query, ignoreCase = true) }
      (titled + found.entries + archived?.entries.orEmpty()).distinctBy { it.ownerAgentId to it.key }
    }
  val pages = searchPages(query, desktopObserveAvailable)
  val loading = query.isNotEmpty() && (found.loading || archived?.loading == true || messages.loading)

  Column(
    Modifier
      .fillMaxSize()
      .background(ClawTheme.colors.canvas)
      .safeDrawingPadding(),
  ) {
    Row(
      modifier = Modifier.padding(top = 16.dp, end = 8.dp, bottom = 16.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Close search"), onDismiss)
      ClawSearchField(
        value = input,
        onValueChange = { input = it },
        placeholder = nativeString("Search OpenClaw"),
        modifier = Modifier.weight(1f).focusRequester(focus),
        onSearch = { keyboard?.hide() },
      )
    }
    LazyColumn(
      modifier = Modifier.weight(1f).testTag("search-results"),
      contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
    ) {
      if (!connected) {
        item(key = "saved") {
          ClawStatusStrip(
            text = nativeString("Saved sessions only"),
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          )
        }
      }
      if (sessionRows.isNotEmpty()) {
        item(key = "sessions") { SearchSectionLabel(nativeString(if (query.isEmpty()) "Recent" else "Sessions")) }
        items(sessionRows, key = { "session:${it.ownerAgentId}:${it.key}" }) { session ->
          val request = requests.of(session)
          val signal = session.signal(request != null || session.declaresAttention(nowMs))
          ClawRow(
            title = sessionPresentationTitle(session) { nativeString("Main chat") },
            modifier = Modifier.semantics { (request?.status ?: signal?.let(::sessionSignalLabel))?.let { stateDescription = it } },
            trailing =
              when {
                session.archived == true -> ({ ClawRowValue(nativeString("Archived")) })
                signal != null -> ({ SessionSignalMark(signal, request, decisionTint = ClawTheme.colors.textMuted) })
                else -> null
              },
            onClick = { onOpenSession(session) },
          )
        }
      }
      if (pages.isNotEmpty()) {
        item(key = "pages") { SearchSectionLabel(nativeString("Pages")) }
        items(pages, key = { "page:$it" }) { page ->
          val icon =
            when (page) {
              is SearchPage.Settings -> page.route.icon
              is SearchPage.Destination -> page.destination.icon()
            }
          ClawRow(title = page.title, icon = icon, onClick = { onOpenPage(page) })
        }
      }
      if (messages.failed || messages.hits.isNotEmpty()) {
        item(key = "messages") { SearchSectionLabel(nativeString("Messages")) }
      }
      if (messages.failed) {
        item(key = "messages-failed") {
          ClawStatusStrip(
            text = nativeString("Couldn’t search messages"),
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
            actionLabel = nativeString("Retry"),
            onAction = { messageRetries++ },
          )
        }
      }
      items(messages.hits, key = { "message:${it.sessionKey}:${it.messageId}" }) { hit ->
        val chat = hit.session?.let { entry -> sessionPresentationTitle(entry) { nativeString("Main chat") } }
        ClawRow(
          title = hit.snippet,
          detail = listOfNotNull(chat, nativeString("Archived").takeIf { hit.session?.archived == true }).joinToString(" · ").takeIf(String::isNotEmpty),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_subject),
          onClick = { onOpenMessage(hit) },
        )
      }
      if (sessionRows.isEmpty() && pages.isEmpty() && messages.hits.isEmpty() && !messages.failed) {
        item(key = "empty") {
          if (loading) {
            ClawLoadingState(nativeString("Searching"))
          } else {
            ClawEmptyState(nativeString(if (query.isEmpty()) "No sessions yet" else "No results"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off))
          }
        }
      }
    }
  }
}

@Composable
private fun SearchSectionLabel(title: String) {
  ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
}
