package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue

@Composable
internal fun SessionsScreenHost(viewModel: MainViewModel) {
  var filter by rememberSaveable { mutableStateOf(SessionFilter.Recent) }
  val actions = rememberSessionActions(viewModel)
  SessionsScreen(
    viewModel = viewModel,
    filter = filter,
    onFilterChange = { filter = it },
    showSidebarButton = false,
    onOpenSidebar = {},
    sessionActions = actions,
    boardOpen = false,
    onBoardOpenChange = {},
    onOpenSession = {},
    onNewChat = {},
    onOpenSearch = {},
    onOpenAutomations = {},
    onOpenGateway = {},
  )
  SessionActionsHost(actions, viewModel, onOpenChat = {})
}
