package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatThinkingLevelOption
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.design.ClawPageTitle
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import ai.openclaw.app.ui.foldAwareSheet
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private enum class ChatModelPage { Models, Search, All, Accounts }

private fun chatFastModeChangeAllowed(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
): Boolean {
  val session =
    viewModel.chatSessions.value.firstOrNull {
      isActiveSessionChoice(it.key, viewModel.chatSessionKey.value, viewModel.mainSessionKey.value)
    }
  val requestSupported = fastModeRequestSupportedForSelection(viewModel.chatSelectedModelRef.value, session?.modelProvider, viewModel.chatModelCatalog.value)
  return chatFastModeControlEnabled(
    supported = fastModeSupportedForSelection(requestSupported, hasConfiguredFastModeOverride = session?.fastMode != null),
    writeAuthorized = operatorScopesAllowWrite(viewModel.operatorScopes.value),
    connected = viewModel.gatewayConnectionDisplay.value.isConnected,
    gatewayAvailable = viewModel.chatHealthOk.value,
    loading = viewModel.chatHistoryLoading.value || viewModel.chatSessionCreating.value,
    sending = owner in viewModel.chatComposerState.sendStates.value,
    activeRun = viewModel.pendingRunCount.value > 0,
    streaming = viewModel.chatStreamingAssistant.value?.text != null,
    settingsMutationPending = viewModel.chatSessionKey.value in viewModel.chatPendingSessionSettingsKeys.value,
  )
}

@Composable
internal fun ChatModelSheet(
  viewModel: MainViewModel,
  opening: ChatModelPickerSession,
  admit: () -> Boolean,
  onDismiss: () -> Unit,
  onSignIn: (String) -> Unit,
) {
  val catalog by viewModel.chatModelCatalog.collectAsState()
  val favorites by viewModel.modelFavorites.collectAsState()
  val recents by viewModel.modelRecents.collectAsState()
  val selectedRef by viewModel.chatSelectedModelRef.collectAsState()
  val defaultRef by viewModel.chatDefaultModelRef.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val levels by viewModel.chatThinkingLevelSelection.collectAsState()
  val level by viewModel.chatThinkingLevel.collectAsState()
  val generation by viewModel.chatSelectionGeneration.collectAsState()
  val pendingKeys by viewModel.chatPendingSessionSettingsKeys.collectAsState()
  val errorText by viewModel.chatError.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val methods by viewModel.providerSignInMethods.collectAsState()
  val providersLoading by viewModel.providerModelCatalogRefreshing.collectAsState()
  val providersError by viewModel.providerModelCatalogErrorText.collectAsState()
  val isAdmin by viewModel.operatorAdminScopeAvailable.collectAsState()
  val session = sessions.firstOrNull { isActiveSessionChoice(it.key, opening.sessionKey, mainSessionKey) }
  val selectedModel = catalog.firstOrNull { it.providerQualifiedRef() == selectedRef }
  val requestSupportsFast = fastModeRequestSupportedForSelection(selectedRef, session?.modelProvider, catalog)
  val settling = opening.sessionKey in pendingKeys
  var changedModel by remember { mutableStateOf<String?>(null) }
  var changed by remember { mutableStateOf(false) }

  fun currentSession() = viewModel.chatSessions.value.firstOrNull { isActiveSessionChoice(it.key, opening.sessionKey, viewModel.mainSessionKey.value) }

  fun currentModel(ref: String) = viewModel.chatModelCatalog.value.firstOrNull { it.providerQualifiedRef() == ref }

  fun canChooseModel() = admit() && currentSession()?.modelSelectionLocked != true

  fun selectionIsCurrent() =
    admit() && viewModel.isCurrentChatSelection(opening.composerOwner, generation) &&
      viewModel.chatSelectedModelRef.value == selectedRef && viewModel.chatThinkingLevelSelection.value.options == levels.options

  ChatModelSheetContent(
    opening = opening,
    state =
      ChatModelSheetState(
        routes = chatModelRoutes(chatModelPickerChoices(catalog, emptyList(), recents)),
        favorites = favorites,
        selectedRef = selectedRef,
        canUseDefault = selectedRef != null && defaultRef != null && selectedRef != defaultRef,
        lockedModel = session?.takeIf { it.modelSelectionLocked == true }?.let { selectedModel?.name ?: selectedRef?.substringAfterLast('/') ?: nativeString("Model") },
        levels = if (chatThinkingSupported(levels, thinkingSupportedForSelection(selectedRef, catalog))) levels.options else emptyList(),
        level = level,
        levelsEnabled = !(settling && changedModel != null),
        fastSupported = fastModeSupportedForSelection(requestSupportsFast, session?.fastMode != null),
        fast = (session?.effectiveFastMode ?: session?.fastMode ?: selectedModel?.effectiveFastMode ?: ChatFastMode.Off).isEnabled,
        fastEnabled = !settling && chatFastModeChangeAllowed(viewModel, opening.composerOwner),
        errorText = errorText.takeIf { changed && !settling },
      ),
    onDismiss = onDismiss,
    onSelectModel = { ref ->
      if (canChooseModel() && (ref == null || currentModel(ref)?.let(::chatModelPickerAction) == ChatModelPickerAction.Select)) {
        changed = true
        changedModel = ref ?: defaultRef
        viewModel.setChatSessionModel(opening.sessionKey, ref)
      }
    },
    onOpenProviders = { ref ->
      val model = currentModel(ref)
      if (admit() && model?.let(::chatModelPickerAction) == ChatModelPickerAction.OpenProviders) {
        onDismiss()
        onSignIn(model.provider)
      }
    },
    accountsPage = { modifier ->
      LaunchedEffect(viewModel) { viewModel.refreshProviderModels() }
      ChatProviderAccountsPage(
        accounts = remember(providers, methods, catalog) { chatProviderAccounts(providers, methods, catalog) },
        canSignIn = isAdmin,
        loading = providersLoading,
        errorText = providersError,
        onRetry = { viewModel.refreshProviderModels(refresh = true) },
        onOpen = { provider ->
          if (admit()) {
            onDismiss()
            onSignIn(provider)
          }
        },
        modifier = modifier,
      )
    },
    onToggleFavorite = { ref -> if (canChooseModel() && currentModel(ref)?.available != false) viewModel.toggleModelFavorite(ref) },
    onSelectLevel = { next ->
      if (selectionIsCurrent()) {
        changed = true
        changedModel = null
        viewModel.setChatThinkingLevel(next)
      }
    },
    onFastChange = { enabled ->
      if (selectionIsCurrent() && chatFastModeChangeAllowed(viewModel, opening.composerOwner)) {
        changed = true
        changedModel = null
        viewModel.setChatSessionFastMode(opening.sessionKey, enabled, clearOverride = !requestSupportsFast)
      }
    },
  )
}

internal class ChatModelSheetState(
  val routes: List<ChatModelRoute>,
  val favorites: List<String>,
  val selectedRef: String?,
  val canUseDefault: Boolean,
  val lockedModel: String?,
  val levels: List<ChatThinkingLevelOption>,
  val level: String,
  val levelsEnabled: Boolean,
  val fastSupported: Boolean,
  val fast: Boolean,
  val fastEnabled: Boolean,
  val errorText: String?,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatModelSheetContent(
  opening: ChatModelPickerSession,
  state: ChatModelSheetState,
  onDismiss: () -> Unit,
  onSelectModel: (String?) -> Unit,
  onOpenProviders: (String) -> Unit,
  accountsPage: @Composable (Modifier) -> Unit,
  onToggleFavorite: (String) -> Unit,
  onSelectLevel: (String) -> Unit,
  onFastChange: (Boolean) -> Unit,
) {
  val tabs = remember(state.routes) { chatModelTabs(state.routes) }
  val favoriteRoutes = chatModelScope(state.routes, state.favorites, CHAT_MODEL_FAVORITES)
  val selectedTab = state.routes.firstOrNull { it.ref == state.selectedRef }?.tab ?: tabs.firstOrNull()?.id.orEmpty()
  var page by remember { mutableStateOf(ChatModelPage.Models) }
  var tab by remember { mutableStateOf(CHAT_MODEL_FAVORITES) }
  var searchFrom by remember { mutableStateOf(ChatModelPage.Models) }
  var query by remember { mutableStateOf("") }
  var menuOpen by remember { mutableStateOf(false) }
  var revealSelection by remember { mutableStateOf(false) }
  var headerHeight by remember { mutableIntStateOf(0) }
  val shown = if (page == ChatModelPage.Search) searchFrom else page
  val scope =
    when {
      shown == ChatModelPage.All -> CHAT_MODEL_ALL
      tab == CHAT_MODEL_FAVORITES && favoriteRoutes.isEmpty() -> selectedTab
      else -> tab
    }
  val back = {
    page = if (page == ChatModelPage.Search) searchFrom else ChatModelPage.Models
    query = ""
  }
  val scoped = remember(state.routes, state.favorites, scope) { chatModelScope(state.routes, state.favorites, scope) }
  val matches =
    remember(scoped, query, page) {
      if (page == ChatModelPage.Search) {
        val byRef = scoped.associateBy { it.ref }
        ChatModelSearch(scoped.map { it.model }).search(query).mapNotNull { byRef[it.providerQualifiedRef()] }
      } else {
        scoped
      }
    }

  AppModalBottomSheet(
    onDismissRequest = onDismiss,
    modifier = Modifier.foldAwareSheet(opening.geometry),
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
    dragHandle = { ClawSheetHandle() },
  ) {
    BackHandler(enabled = menuOpen || page != ChatModelPage.Models) { if (menuOpen) menuOpen = false else back() }
    val title =
      when (shown) {
        ChatModelPage.All -> nativeString("All models")
        ChatModelPage.Accounts -> nativeString("Provider accounts")
        else -> nativeString("Model")
      }
    Box(Modifier.weight(1f, fill = shown == ChatModelPage.All)) {
      Column(if (menuOpen) Modifier.clearAndSetSemantics {} else Modifier) {
        ChatModelSheetHeader(
          title = title,
          onBack = back.takeIf { page != ChatModelPage.Models },
          onMore = { menuOpen = true }.takeIf { state.lockedModel == null && page != ChatModelPage.Accounts },
          onClose = onDismiss,
          modifier = Modifier.onSizeChanged { headerHeight = it.height },
        )
        state.errorText?.let {
          ClawStatusStrip(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), ImageVector.vectorResource(R.drawable.ic_symbol_error), ClawStatus.Danger)
        }
        BoxWithConstraints(Modifier.weight(1f, fill = shown == ChatModelPage.All)) {
          val footerLimit = (maxHeight - 132.dp).coerceAtLeast(160.dp)
          val controlsScroll = state.lockedModel == null && maxHeight < 320.dp
          val controls: (@Composable () -> Unit)? =
            if (state.levels.isNotEmpty() || state.fastSupported) {
              { ChatModelControls(state, onSelectLevel, onFastChange, if (controlsScroll) null else footerLimit) }
            } else {
              null
            }
          Column {
            if (page == ChatModelPage.Accounts) {
              accountsPage(Modifier.weight(1f, fill = false))
            } else if (state.lockedModel != null) {
              ChatModelLocked(state.lockedModel)
            } else {
              if (page == ChatModelPage.Search) {
                ChatModelSearchField(scope, tabs, query) { query = it }
              } else {
                ChatModelTabs(
                  tabs = tabs,
                  scope = scope,
                  onSelect = {
                    tab = it
                    page = ChatModelPage.Models
                    revealSelection = false
                  },
                  onSearch = {
                    searchFrom = page
                    page = ChatModelPage.Search
                  },
                )
              }
              ChatModelList(
                routes = matches,
                scope = scope,
                searching = page == ChatModelPage.Search,
                selectedRef = state.selectedRef,
                favorites = state.favorites,
                revealSelection = revealSelection,
                onSelect = { ref ->
                  onSelectModel(ref)
                  if (page == ChatModelPage.Search) {
                    revealSelection = true
                    back()
                  }
                },
                onOpenProviders = onOpenProviders,
                onToggleFavorite = onToggleFavorite,
                footer = controls.takeIf { controlsScroll },
                modifier = Modifier.weight(1f, fill = shown == ChatModelPage.All),
              )
            }
            if (page != ChatModelPage.Accounts && !controlsScroll) controls?.invoke()
          }
        }
      }
      if (menuOpen) {
        Box(Modifier.matchParentSize().clickable(remember { MutableInteractionSource() }, indication = null) { menuOpen = false })
        ChatModelMenu(
          scope = scope,
          hasFavorites = favoriteRoutes.isNotEmpty(),
          canUseDefault = state.canUseDefault,
          modifier = Modifier.align(Alignment.TopEnd).offset { IntOffset(0, headerHeight) }.padding(end = 60.dp),
          onFavorites = {
            tab = CHAT_MODEL_FAVORITES
            page = ChatModelPage.Models
            menuOpen = false
          },
          onAll = {
            page = ChatModelPage.All
            menuOpen = false
          },
          onSignIn = {
            page = ChatModelPage.Accounts
            menuOpen = false
          },
          onUseDefault = {
            menuOpen = false
            onSelectModel(null)
          },
        )
      }
    }
  }
}

@Composable
private fun ChatModelSheetHeader(
  title: String,
  onBack: (() -> Unit)?,
  onMore: (() -> Unit)?,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Row(
    modifier = modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = if (onBack == null) 16.dp else 8.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    onBack?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_arrow_back), nativeString("Back"), it) }
    ClawPageTitle(title, ClawTheme.type.title, Modifier.weight(1f).padding(horizontal = 8.dp))
    onMore?.let { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_more_horiz), nativeString("More providers"), it) }
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_close), nativeString("Close"), onClose)
  }
}

@Composable
private fun ChatModelLocked(model: String) {
  Column(Modifier.padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Text(model, style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(nativeString("Model selection is locked for this session."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun ChatModelMenu(
  scope: String,
  hasFavorites: Boolean,
  canUseDefault: Boolean,
  modifier: Modifier,
  onFavorites: () -> Unit,
  onAll: () -> Unit,
  onSignIn: () -> Unit,
  onUseDefault: () -> Unit,
) {
  val title = nativeString("More providers")
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Surface(
    modifier = modifier.width(260.dp).dropShadow(shape, Shadow(radius = 18.dp, color = Color.Black.copy(alpha = 0.133f), offset = DpOffset(0.dp, 4.dp))).semantics { paneTitle = title },
    shape = shape,
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Column(Modifier.verticalScroll(rememberScrollState()).padding(6.dp)) {
      if (hasFavorites) ChatModelMenuRow(R.drawable.ic_symbol_star, nativeString("Favorites"), scope == CHAT_MODEL_FAVORITES, onFavorites)
      ChatModelMenuRow(R.drawable.ic_symbol_apps, nativeString("All models"), scope == CHAT_MODEL_ALL, onAll)
      ChatModelMenuRow(R.drawable.ic_symbol_manage_accounts, nativeString("Provider sign-in"), selected = false, onSignIn)
      if (canUseDefault) ChatModelMenuRow(R.drawable.ic_symbol_restart_alt, nativeString("Use default model"), selected = false, onUseDefault)
    }
  }
}

@Composable
private fun ChatModelMenuRow(
  icon: Int,
  title: String,
  selected: Boolean,
  onClick: () -> Unit,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(shape)
        .background(if (selected) ClawTheme.colors.surfacePressed else Color.Transparent)
        .clawFocusRing(interactionSource, shape)
        .selectable(selected, interactionSource, LocalIndication.current, role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    ClawRowIcon(ImageVector.vectorResource(icon))
    Text(title, Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 18.sp))
    if (selected) Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun ChatModelControls(
  state: ChatModelSheetState,
  onSelectLevel: (String) -> Unit,
  onFastChange: (Boolean) -> Unit,
  maxHeight: Dp?,
) {
  Column(Modifier.fillMaxWidth().then(if (maxHeight == null) Modifier else Modifier.heightIn(max = maxHeight))) {
    HorizontalDivider(thickness = 1.dp, color = ClawTheme.colors.border)
    Column((if (maxHeight == null) Modifier else Modifier.verticalScroll(rememberScrollState())).padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 16.dp)) {
      if (state.levels.isNotEmpty()) {
        Text(
          nativeString("Effort"),
          Modifier.padding(start = 4.dp, top = 2.dp, end = 4.dp, bottom = 8.dp),
          style = ClawTheme.type.label.copy(lineHeight = 21.sp),
          color = ClawTheme.colors.textMuted,
        )
        ChatEffortButtons(state.levels, state.level, state.levelsEnabled, onSelectLevel)
      }
      if (state.fastSupported) {
        val interactionSource = remember { MutableInteractionSource() }
        val shape = RoundedCornerShape(ClawTheme.radii.card)
        Row(
          modifier =
            Modifier
              .padding(top = 4.dp)
              .fillMaxWidth()
              .clip(shape)
              .clawFocusRing(interactionSource, shape)
              .toggleable(state.fast, interactionSource, LocalIndication.current, state.fastEnabled, Role.Switch, onFastChange)
              .heightIn(min = ClawTheme.spacing.row)
              .padding(horizontal = 4.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
          Text(nativeString("Fast"), Modifier.weight(1f), style = ClawTheme.type.body, color = ClawTheme.colors.text)
          ClawSwitch(state.fast, onCheckedChange = null, enabled = state.fastEnabled)
        }
      }
    }
  }
}

internal fun chatEffortColumns(count: Int): List<Int> =
  when (count) {
    1, 2, 3 -> listOf(count, 2, 1)
    6 -> listOf(3, 2, 1)
    else -> listOf(4, 2, 1)
  }.filter { it <= count }

@Composable
internal fun ChatEffortButtons(
  levels: List<ChatThinkingLevelOption>,
  selectedId: String,
  enabled: Boolean,
  onSelect: (String) -> Unit,
) {
  val language = currentAppLanguage().languageTag
  val labels = levels.associate { it.id to chatThinkingOptionLabel(it, language) }
  val style = ClawTheme.type.label.copy(lineHeight = 18.sp)
  val measurer = rememberTextMeasurer()
  val density = LocalDensity.current
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    val widest = labels.values.maxOf { measurer.measure(it, style, softWrap = false).size.width } + with(density) { 12.dp.roundToPx() }
    val gap = with(density) { 3.dp.roundToPx() }
    val columns = chatEffortColumns(levels.size).firstOrNull { (constraints.maxWidth - gap * (it - 1)) / it >= widest } ?: 1
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      levels.chunked(columns).forEach { row ->
        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
          row.forEachIndexed { index, option ->
            val selected = option.id == selectedId
            val interactionSource = remember { MutableInteractionSource() }
            val start = if (selected || index == 0) 28.dp else 6.dp
            val end = if (selected || index == row.lastIndex) 28.dp else 6.dp
            val shape = RoundedCornerShape(topStart = start, topEnd = end, bottomEnd = end, bottomStart = start)
            Box(
              modifier =
                Modifier
                  .weight(1f)
                  .alpha(if (enabled) 1f else 0.5f)
                  .clip(shape)
                  .background(if (selected) ClawTheme.colors.text else ClawTheme.colors.surfacePressed)
                  .clawFocusRing(interactionSource, shape, if (selected) ClawTheme.colors.canvas else ClawTheme.colors.accent)
                  .selectable(selected, interactionSource, LocalIndication.current, enabled, Role.RadioButton) { onSelect(option.id) }
                  .heightIn(min = ClawTheme.spacing.touchTarget)
                  .padding(6.dp),
              contentAlignment = Alignment.Center,
            ) {
              Text(labels.getValue(option.id), style = style, color = if (selected) ClawTheme.colors.canvas else ClawTheme.colors.text)
            }
          }
          repeat(columns - row.size) { Box(Modifier.weight(1f)) }
        }
      }
    }
  }
}

@Composable
internal fun ChatModelFailureStrip(
  modelName: String,
  enabled: Boolean,
  onChangeModel: () -> Unit,
) {
  ClawStatusStrip(
    text = nativeString("Usage limit reached · \$model", modelName),
    modifier = Modifier.padding(vertical = 4.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
    actionLabel = nativeString("Change model").takeIf { enabled },
    onAction = onChangeModel,
  )
}

@Composable
internal fun ChatModelSignInStrip(
  providerName: String,
  onSignIn: () -> Unit,
) {
  ClawStatusStrip(
    text = nativeString("Sign in to \$provider", providerName),
    modifier = Modifier.padding(vertical = 4.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_account_circle),
    actionLabel = nativeString("Sign in"),
    onAction = onSignIn,
  )
}
