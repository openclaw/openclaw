package ai.openclaw.app.ui

import ai.openclaw.app.GatewayClawHubRelease
import ai.openclaw.app.GatewayClawHubReleaseStage
import ai.openclaw.app.CLAWHUB_SKILL_GATEWAY_UNAVAILABLE
import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayClawHubInstallReview
import ai.openclaw.app.GatewayClawHubSkillSearchState
import ai.openclaw.app.GatewayClawHubSkillSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewaySkillAvailability
import ai.openclaw.app.GatewaySkillRequirements
import ai.openclaw.app.GatewaySkillSummary
import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.clawHubInstall
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.skillPlatformName
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private const val CLAWHUB_SEARCH_DELAY_MS = 300L

private enum class SkillsTab {
  Installed,
  Browse,
}

private enum class InstalledSkillFilter {
  All,
  Ready,
  Unavailable,
  Off,
  ;

  fun matches(skill: GatewaySkillSummary): Boolean =
    when (this) {
      All -> true
      Ready -> skill.availability == GatewaySkillAvailability.Ready
      Off -> skill.availability == GatewaySkillAvailability.Off
      Unavailable -> skill.availability != GatewaySkillAvailability.Ready && skill.availability != GatewaySkillAvailability.Off
    }
}

@Composable
internal fun SkillsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  navigation: ClawTopBarNavigation? = ClawTopBarNavigation.Back,
  onNavigate: () -> Unit = onBack,
  onOpenRoute: (SettingsRoute) -> Unit = {},
) {
  val skillsState by viewModel.skillsState.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val skillMutationKeys by viewModel.skillMutationKeys.collectAsState()
  val clawHubState by viewModel.clawHubSkillSearchState.collectAsState()
  val clawHubMethods by viewModel.clawHubSkillMethods.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val operatorAdminScopeAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val chatSessionKey by viewModel.chatSessionKey.collectAsState()
  val chatOwnerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val agentId by viewModel.skillsAgentId.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val hostPlatform by viewModel.gatewayHostPlatform.collectAsState()
  val openingChat by viewModel.chatSessionCreating.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val agentName = agents.firstOrNull { it.id == agentId }?.name?.takeIf(String::isNotBlank) ?: agentId ?: nativeString("this agent")
  val isConnected = connection.isConnected
  val canManageSkills = isConnected && operatorAdminScopeAvailable
  val skills = skillsState.summary.orEmpty()
  var selectedSkillKey by rememberSaveable(activeGatewayStableId) { mutableStateOf<String?>(null) }
  var selectedTabName by rememberSaveable { mutableStateOf(SkillsTab.Installed.name) }
  var installedSearch by rememberSaveable { mutableStateOf("") }
  var installedFilterName by rememberSaveable { mutableStateOf(InstalledSkillFilter.All.name) }
  var clawHubQuery by rememberSaveable { mutableStateOf("") }
  val selectedTab = SkillsTab.valueOf(selectedTabName)
  val installedFilter = InstalledSkillFilter.valueOf(installedFilterName)
  val listScroll = rememberScrollState()

  LaunchedEffect(isConnected, chatSessionKey, chatOwnerAgentId) {
    if (isConnected) viewModel.refreshSkills()
  }

  val canSearchClawHub = isConnected && "skills.search" in clawHubMethods
  LaunchedEffect(canSearchClawHub, selectedTab, clawHubQuery) {
    if (!canSearchClawHub || selectedTab != SkillsTab.Browse) return@LaunchedEffect
    val current = viewModel.clawHubSkillSearchState.value
    if (current.results != null && current.query == clawHubQuery.trim()) return@LaunchedEffect
    if (current.results != null) delay(CLAWHUB_SEARCH_DELAY_MS)
    viewModel.searchClawHubSkills(clawHubQuery)
  }

  selectedSkillKey?.let { skillKey ->
    SkillDetailScreen(
      skill = skills.firstOrNull { it.skillKey == skillKey },
      skillKey = skillKey,
      state = skillsState,
      connection = connection,
      gatewayName = gatewayName,
      agentName = agentName,
      agent = agents.firstOrNull { it.id == agentId },
      hostPlatform = hostPlatform,
      openingChat = openingChat,
      onOpenChat = viewModel::startNewChatWithDraft,
      canManageSkills = canManageSkills,
      isMutating = skillKey in skillMutationKeys,
      onSkillEnabledChange = viewModel::setSkillEnabled,
      onRefresh = viewModel::refreshSkills,
      onReconnect = viewModel::refreshGatewayConnection,
      onOpenRoute = onOpenRoute,
      onBack = { selectedSkillKey = null },
    )
    return
  }

  clawHubState.openRelease?.let { release ->
    ClawHubReleaseScreen(
      release = release,
      connection = connection,
      gatewayName = gatewayName,
      methods = clawHubMethods,
      canManageSkills = canManageSkills,
      onInstall = { viewModel.installClawHubRelease(release.reference) },
      onReload = viewModel::reloadClawHubRelease,
      onReconnect = viewModel::refreshGatewayConnection,
      onOpenConnection = { onOpenRoute(SettingsRoute.Gateway) },
      onViewSkill = {
        viewModel.closeClawHubRelease()
        val installed = skills.clawHubInstall(release.installReference, release.version)
        if (installed == null) {
          viewModel.refreshSkills()
          selectedTabName = SkillsTab.Installed.name
        } else {
          selectedSkillKey = installed.skillKey
        }
      },
      onCheckInstalled = {
        viewModel.refreshSkills()
        viewModel.closeClawHubRelease()
        selectedTabName = SkillsTab.Installed.name
      },
      onBack = viewModel::closeClawHubRelease,
    )
    return
  }

  CatalogPage(
    title = nativeString("Skills"),
    navigation = navigation,
    onNavigate = onNavigate,
    scrollState = listScroll,
    actions = {
      if (isConnected && selectedTab == SkillsTab.Installed) {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = nativeString("Refresh skills"),
          onClick = viewModel::refreshSkills,
          enabled = !skillsState.refreshing,
        )
      } else if (canSearchClawHub) {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = nativeString("Refresh ClawHub"),
          onClick = { viewModel.searchClawHubSkills(clawHubQuery) },
          enabled = !clawHubState.searching,
        )
      }
    },
  ) {
    if (!isConnected) {
      CatalogDisconnected(gatewayName, connection, viewModel::refreshGatewayConnection, { onOpenRoute(SettingsRoute.Gateway) })
      return@CatalogPage
    }
    val tabs: @Composable () -> Unit = {
      CatalogTabs(
        options = listOf(nativeString("Installed"), nativeString("Browse")),
        selectedIndex = selectedTab.ordinal,
        onSelect = { selectedTabName = SkillsTab.entries[it].name },
      )
    }
    when (selectedTab) {
      SkillsTab.Installed -> {
        when {
          skillsState.summary == null && skillsState.errorText != null -> {
            CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load skills"), nativeString("Try again"), onAction = viewModel::refreshSkills)
          }

          skillsState.summary == null -> {
            CatalogBlank(icon = null, title = nativeString("Loading skills"))
          }

          skills.isEmpty() -> {
            CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("No installed skills"), nativeString("Browse ClawHub"), onAction = { selectedTabName = SkillsTab.Browse.name })
          }

          else -> {
            tabs()
            InstalledSkills(
              skills = skills,
              query = installedSearch,
              filter = installedFilter,
              gatewayName = gatewayName,
              agentName = agentName,
              refreshFailed = skillsState.errorText != null,
              onRefresh = viewModel::refreshSkills,
              onQueryChange = { installedSearch = it },
              onFilterChange = { installedFilterName = it.name },
              onSkillClick = { selectedSkillKey = it.skillKey },
            )
          }
        }
      }

      SkillsTab.Browse -> {
        when {
          !canSearchClawHub -> {
            tabs()
            CatalogFallback(
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_update),
              title = nativeString("ClawHub unavailable"),
              detail = nativeString("Update \$gateway to browse and install skills.", gatewayName),
            ) {
              ClawSecondaryButton(nativeString("Gateway update"), onClick = { onOpenRoute(SettingsRoute.About) })
            }
          }

          clawHubState.searchFailed && clawHubState.results == null && !clawHubState.searching -> {
            CatalogFallback(icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off), title = nativeString("Couldn’t reach ClawHub")) {
              ClawSecondaryButton(nativeString("Retry"), onClick = { viewModel.searchClawHubSkills(clawHubQuery) })
              ClawTextButton(nativeString("Installed skills"), onClick = { selectedTabName = SkillsTab.Installed.name })
            }
          }

          else -> {
            tabs()
            BrowseClawHub(
              state = clawHubState,
              installedSkills = skills,
              query = clawHubQuery,
              onQueryChange = { clawHubQuery = it },
              onOpen = viewModel::openClawHubRelease,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun InstalledSkills(
  skills: List<GatewaySkillSummary>,
  query: String,
  filter: InstalledSkillFilter,
  gatewayName: String,
  agentName: String,
  refreshFailed: Boolean,
  onRefresh: () -> Unit,
  onQueryChange: (String) -> Unit,
  onFilterChange: (InstalledSkillFilter) -> Unit,
  onSkillClick: (GatewaySkillSummary) -> Unit,
) {
  CatalogFilters {
    InstalledSkillFilter.entries.forEach { option ->
      ClawPill(
        text = installedSkillFilterLabel(option, skills.count(option::matches)),
        selected = option == filter,
        onClick = { onFilterChange(option) },
      )
    }
  }
  val filtered = remember(skills, filter) { skills.filter(filter::matches) }
  if (filtered.isEmpty()) {
    CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_filter_alt_off), nativeString("No skills in this filter"), nativeString("Show all"), onAction = { onFilterChange(InstalledSkillFilter.All) })
    return
  }
  CatalogSearchField(value = query, onValueChange = onQueryChange, placeholder = nativeString("Search installed skills"))
  if (refreshFailed) {
    CatalogStatus(
      text = nativeString("Couldn’t refresh skills"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_sync_problem),
      status = ClawStatus.Danger,
      actionLabel = nativeString("Retry"),
      onAction = onRefresh,
    )
  }
  val visible = filtered.filter { it.matchesSearch(query) }
  if (visible.isEmpty()) {
    ClawEmptyState(
      title = nativeString("No skills found"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
      action = { ClawSecondaryButton(nativeString("Clear search"), onClick = { onQueryChange("") }) },
    )
  }
  visible.forEach { skill ->
    key(skill.skillKey) {
      ClawRow(
        title = skill.name,
        detail = skillRowDetail(skill, gatewayName, agentName),
        emphasized = true,
        detailSpacing = 2.dp,
        leading = { SkillIcon(skill) },
        onClick = { onSkillClick(skill) },
      )
    }
  }
}

@Composable
private fun SkillIcon(skill: GatewaySkillSummary) {
  val emoji = skill.emoji
  if (emoji == null) {
    ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_bolt))
  } else {
    SkillEmoji(emoji, width = 24.dp, size = 18.dp)
  }
}

@Composable
private fun SkillEmoji(
  emoji: String,
  width: Dp,
  size: Dp,
) {
  val fontSize = with(LocalDensity.current) { size.toSp() }
  Box(modifier = Modifier.width(width).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
    Text(text = emoji, style = ClawTheme.type.body.copy(fontSize = fontSize, lineHeight = fontSize * 1.2f), maxLines = 1, softWrap = false)
  }
}

@Composable
private fun SkillDetailScreen(
  skill: GatewaySkillSummary?,
  skillKey: String,
  state: GatewaySummaryState<List<GatewaySkillSummary>>,
  connection: GatewayConnectionDisplay,
  gatewayName: String,
  agentName: String,
  agent: GatewayAgentSummary?,
  hostPlatform: String?,
  openingChat: Boolean,
  onOpenChat: (String, () -> Unit) -> Unit,
  canManageSkills: Boolean,
  isMutating: Boolean,
  onSkillEnabledChange: (String, Boolean) -> Unit,
  onRefresh: () -> Unit,
  onReconnect: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
  onBack: () -> Unit,
) {
  BackHandler(onBack = onBack)
  var expanded by rememberSaveable(skillKey) { mutableStateOf(false) }
  var trying by rememberSaveable(skillKey) { mutableStateOf(false) }
  val canTry = connection.isConnected && skill?.availability == GatewaySkillAvailability.Ready
  if (trying && canTry) {
    TrySkillScreen(skill.name, agentName, agent, openingChat, onOpenChat, onBack = { trying = false })
    return
  }
  val footer: (@Composable () -> Unit)? =
    if (canTry) {
      { ClawPrimaryButton(nativeString("Try in chat"), { trying = true }, Modifier.catalogSoleAction(), icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat)) }
    } else {
      null
    }

  CatalogPage(title = skill?.name ?: skillKey, onNavigate = onBack, footer = footer) {
    when {
      !connection.isConnected -> {
        CatalogDisconnected(gatewayName, connection, onReconnect, { onOpenRoute(SettingsRoute.Gateway) })
      }

      skill != null -> {
        val availability = skill.availability
        val source = skillSourceLabel(skill)
        val (title, detail) = skillAvailabilityReason(skill, gatewayName, agentName, hostPlatform)
        CatalogIntro(
          title = title,
          detail = detail ?: source,
          leading = {
            when (val emoji = skill.emoji) {
              null -> Icon(ImageVector.vectorResource(R.drawable.ic_symbol_bolt), contentDescription = null, modifier = Modifier.size(32.dp), tint = ClawTheme.colors.accent)
              else -> SkillEmoji(emoji, width = 32.dp, size = 26.dp)
            }
          },
        )
        skill.description?.let { CatalogProse(it) }
        state.errorText?.let { error ->
          CatalogStatus(
            text = error.resolveNativeTextResource(),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
            status = ClawStatus.Danger,
          )
        }
        when (availability) {
          GatewaySkillAvailability.Ready, GatewaySkillAvailability.Off -> {
            CatalogPanel {
              CatalogSwitchRow(
                title = nativeString("Enable on \$gateway", gatewayName),
                detail = nativeString("Applies to all agents"),
                checked = availability == GatewaySkillAvailability.Ready,
                enabled = canManageSkills && !isMutating,
                onCheckedChange = { onSkillEnabledChange(skill.skillKey, it) },
              )
            }
            if (!canManageSkills) CatalogWarning(nativeString("Only admins can change skills on \$gateway.", gatewayName))
          }

          GatewaySkillAvailability.NeedsSetup -> {
            val requirements = skillRequirementFacts(skill.missing)
            if (requirements.isNotEmpty()) {
              CatalogSectionLabel(nativeString("Set up on the \$gateway host", gatewayName))
              CatalogFacts(requirements)
            }
            ClawTextButton(nativeString("Check again"), onRefresh, enabled = !state.refreshing, icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh))
          }

          GatewaySkillAvailability.AgentRestricted -> {
            ClawRow(
              title = nativeString("View agents"),
              detail = nativeString("Skill lists vary by agent"),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_smart_toy),
              emphasized = true,
              detailSpacing = 2.dp,
              onClick = { onOpenRoute(SettingsRoute.Agents) },
            )
          }

          GatewaySkillAvailability.WrongPlatform, GatewaySkillAvailability.GatewayRestricted -> {}
        }
        CatalogDivider()
        CatalogDisclosureRow(nativeString("Skill details"), ImageVector.vectorResource(R.drawable.ic_symbol_info), expanded, onToggle = { expanded = !expanded })
        if (expanded) {
          CatalogFacts(
            listOfNotNull(
              nativeString("Skill key") to skill.skillKey,
              nativeString("Agent") to agentName,
              (nativeString("Source") to source).takeIf { detail != null },
            ),
          )
        }
      }

      state.summary == null && state.errorText != null -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load skill details"), nativeString("Try again"), onAction = onRefresh)
      }

      state.summary == null -> {
        CatalogBlank(icon = null, title = nativeString("Loading skill details"))
      }

      else -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("Skill unavailable"), nativeString("Installed skills"), onAction = onBack)
      }
    }
  }
}

@Composable
private fun TrySkillScreen(
  skillName: String,
  agentName: String,
  agent: GatewayAgentSummary?,
  opening: Boolean,
  onOpenChat: (String, () -> Unit) -> Unit,
  onBack: () -> Unit,
) {
  BackHandler(onBack = onBack)
  var failed by remember { mutableStateOf(false) }
  val prompt = nativeString("Use the \$skill skill.", skillName)
  CatalogPage(
    title = nativeString("Try in chat"),
    onNavigate = onBack,
    footer = {
      ClawTextButton(nativeString("Cancel"), onBack)
      ClawPrimaryButton(
        nativeString("Open chat"),
        onClick = {
          failed = false
          onOpenChat(prompt) { failed = true }
        },
        enabled = !opening,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat),
        loading = opening,
      )
    },
  ) {
    CatalogIntro(
      title = agentName,
      detail = nativeString("New chat · Suggested message"),
      leading = agent?.let { { AgentPickerAvatar(it, size = 38) } },
    )
    CatalogPanel {
      Text(prompt, Modifier.padding(12.dp), style = ClawTheme.type.body.copy(lineHeight = 25.sp), color = ClawTheme.colors.text)
    }
    if (failed) {
      CatalogStatus(
        text = nativeString("Couldn’t open a new chat. Try again."),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
  }
}

@Composable
private fun ColumnScope.BrowseClawHub(
  state: GatewayClawHubSkillSearchState,
  installedSkills: List<GatewaySkillSummary>,
  query: String,
  onQueryChange: (String) -> Unit,
  onOpen: (GatewayClawHubSkillSummary) -> Unit,
) {
  CatalogSearchField(value = query, onValueChange = onQueryChange, placeholder = nativeString("Search ClawHub"))
  val results = state.results
  when {
    results == null -> {
      ClawLoadingState(nativeString("Loading ClawHub results"))
    }

    results.isEmpty() -> {
      ClawEmptyState(
        title = nativeString("No matching releases"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off),
        action =
          if (query.isBlank()) {
            null
          } else {
            { ClawSecondaryButton(nativeString("Clear search"), onClick = { onQueryChange("") }) }
          },
      )
    }

    else -> {
      results.forEach { result ->
        key(result.reference) {
          val stage = state.releases[result.reference]?.takeIf { it.version == null || result.version == null || it.version == result.version }?.stage
          ClawHubReleaseRow(
            result = result,
            installed = installedSkills.clawHubInstall(result.reference, result.version) != null,
            stage = stage,
            onClick = { onOpen(result) },
          )
        }
      }
    }
  }
}

private data class ReleaseBadge(
  val text: String,
  val icon: Int?,
  val muted: Boolean = false,
)

@Composable
private fun ClawHubReleaseRow(
  result: GatewayClawHubSkillSummary,
  installed: Boolean,
  stage: GatewayClawHubReleaseStage?,
  onClick: () -> Unit,
) {
  val badge =
    when {
      installed -> ReleaseBadge(nativeString("Installed"), R.drawable.ic_symbol_check, muted = true)
      stage is GatewayClawHubReleaseStage.Blocked -> ReleaseBadge(nativeString("Blocked"), R.drawable.ic_symbol_block)
      stage == GatewayClawHubReleaseStage.Installing -> ReleaseBadge(nativeString("Installing"), icon = null, muted = true)
      stage == GatewayClawHubReleaseStage.Unknown -> ReleaseBadge(nativeString("Installation not confirmed"), R.drawable.ic_symbol_info)
      result.isUnscannedSource -> ReleaseBadge(nativeString("Not scanned by ClawHub"), R.drawable.ic_symbol_info)
      else -> null
    }
  val reviewable = !installed && stage !is GatewayClawHubReleaseStage.Blocked && stage != GatewayClawHubReleaseStage.Installing && stage != GatewayClawHubReleaseStage.Unknown
  val large = LocalDensity.current.fontScale >= 1.6f
  val interactionSource = remember { MutableInteractionSource() }
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  val review: @Composable (Modifier) -> Unit = { modifier ->
    Text(
      text = nativeString("Review"),
      modifier = modifier.padding(vertical = 2.dp),
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold, lineHeight = 21.sp),
      color = ClawTheme.colors.text,
    )
  }
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clip(shape)
        .clawFocusRing(interactionSource, shape)
        .clickable(interactionSource, LocalIndication.current, role = Role.Button, onClick = onClick)
        .heightIn(min = ClawTheme.spacing.row)
        .padding(12.dp),
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    ClawRowIcon(ImageVector.vectorResource(R.drawable.ic_symbol_bolt), modifier = Modifier.padding(top = 1.dp))
    Column(modifier = Modifier.weight(1f)) {
      Text(text = result.displayName, style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.text)
      Text(
        text = listOfNotNull(result.publisher, result.version).joinToString(" · "),
        modifier = Modifier.padding(top = 2.dp),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
      badge?.let {
        val color = if (it.muted) ClawTheme.colors.textMuted else ClawTheme.colors.warning
        Row(modifier = Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
          if (it.icon == null) {
            ClawSpinner(contentDescription = null, size = 14.dp, strokeWidth = 2.dp)
          } else {
            Icon(ImageVector.vectorResource(it.icon), contentDescription = null, modifier = Modifier.size(18.dp), tint = color)
          }
          Text(text = it.text, style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold), color = color)
        }
      }
      if (reviewable && large) review(Modifier.padding(top = 4.dp))
    }
    if (reviewable && !large) review(Modifier)
  }
}

@Composable
private fun ClawHubReleaseScreen(
  release: GatewayClawHubRelease,
  connection: GatewayConnectionDisplay,
  gatewayName: String,
  methods: Set<String>,
  canManageSkills: Boolean,
  onInstall: () -> Unit,
  onReload: () -> Unit,
  onReconnect: () -> Unit,
  onOpenConnection: () -> Unit,
  onViewSkill: () -> Unit,
  onCheckInstalled: () -> Unit,
  onBack: () -> Unit,
) {
  BackHandler(onBack = onBack)
  val stage = release.stage
  val identity = listOfNotNull(release.publisher, release.version).joinToString(" · ")
  val installSupported = "skills.install" in methods && (release.installOnly || "skills.detail" in methods)
  val canInstall = canManageSkills && installSupported
  val installing = stage == GatewayClawHubReleaseStage.Installing
  val icon = ImageVector.vectorResource(R.drawable.ic_symbol_bolt)
  val title =
    when (stage) {
      is GatewayClawHubReleaseStage.Installed -> release.displayName
      is GatewayClawHubReleaseStage.Blocked, is GatewayClawHubReleaseStage.Unverified -> nativeString("Install blocked")
      GatewayClawHubReleaseStage.Unknown -> nativeString("Installation status")
      else -> nativeString("Review release")
    }
  val footer: (@Composable () -> Unit)? =
    when {
      !connection.isConnected -> {
        null
      }

      stage is GatewayClawHubReleaseStage.Installed -> {
        {
          ClawTextButton(nativeString("Dismiss"), onBack)
          ClawPrimaryButton(nativeString("View skill"), onViewSkill)
        }
      }

      stage is GatewayClawHubReleaseStage.Blocked || stage is GatewayClawHubReleaseStage.Unverified -> {
        { ClawSecondaryButton(nativeString("Dismiss"), onBack) }
      }

      stage == GatewayClawHubReleaseStage.Unknown -> {
        { ClawPrimaryButton(nativeString("Check installed skills"), onCheckInstalled, modifier = Modifier.catalogSoleAction()) }
      }

      canInstall && (stage == GatewayClawHubReleaseStage.Ready || installing || stage is GatewayClawHubReleaseStage.Failed) -> {
        {
          if (!installing) ClawTextButton(nativeString("Cancel"), onBack)
          ClawPrimaryButton(if (release.installOnly) nativeString("Install") else nativeString("Verify and install"), onInstall, enabled = !installing)
        }
      }

      else -> {
        null
      }
    }

  CatalogPage(title = title, onNavigate = onBack, footer = footer) {
    if (!connection.isConnected) {
      val detail =
        when (stage) {
          GatewayClawHubReleaseStage.Unknown -> nativeString("Refresh Skills after \$gateway reconnects.", gatewayName)
          GatewayClawHubReleaseStage.Installing -> nativeString("If an install was in progress, refresh Skills before retrying.")
          else -> null
        }
      CatalogDisconnected(gatewayName, connection, onReconnect, onOpenConnection, detail = detail)
      return@CatalogPage
    }
    when (stage) {
      GatewayClawHubReleaseStage.Loading -> {
        CatalogBlank(icon = null, title = nativeString("Loading release"))
      }

      GatewayClawHubReleaseStage.LoadFailed -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_error), nativeString("Couldn’t load release"), nativeString("Try again"), onAction = onReload)
      }

      GatewayClawHubReleaseStage.Unavailable -> {
        CatalogBlank(ImageVector.vectorResource(R.drawable.ic_symbol_inbox), nativeString("Release no longer available"), nativeString("Browse ClawHub"), onAction = onBack)
      }

      is GatewayClawHubReleaseStage.Installed -> {
        CatalogIntro(nativeString("Installed on \$gateway", gatewayName), identity, icon)
        stage.auditDetails?.let { CatalogWarning(it) }
      }

      is GatewayClawHubReleaseStage.Blocked -> {
        CatalogIntro(release.displayName, identity, icon)
        CatalogWarning(nativeString("ClawHub blocked this release."))
        stage.auditDetails?.let { CatalogProse(it) }
      }

      is GatewayClawHubReleaseStage.Unverified -> {
        ReleaseSummary(release, gatewayName, icon)
        CatalogWarning(nativeString("Verification unavailable. \$gateway didn’t install this release.", gatewayName))
        stage.auditDetails?.let { CatalogProse(it) }
      }

      GatewayClawHubReleaseStage.Unknown -> {
        CatalogIntro(release.displayName, identity, icon)
        CatalogWarning(nativeString("\$gateway disconnected before confirming installation.", gatewayName))
      }

      GatewayClawHubReleaseStage.Ready, GatewayClawHubReleaseStage.Installing, is GatewayClawHubReleaseStage.Failed -> {
        ReleaseSummary(release, gatewayName, icon)
        when {
          !installSupported -> {
            CatalogWarning(nativeString("Update \$gateway to review and install skills.", gatewayName))
          }

          !canManageSkills -> {
            CatalogWarning(nativeString("Only admins can install skills on \$gateway.", gatewayName))
          }

          installing -> {
            CatalogStatus(
              text = if (release.installOnly) nativeString("Installing") else nativeString("Verifying release"),
            )
          }

          stage is GatewayClawHubReleaseStage.Failed -> {
            CatalogStatus(
              text = nativeString("Installation failed"),
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
              status = ClawStatus.Danger,
              actionLabel = nativeString("Retry"),
              onAction = onInstall,
            )
            if (stage.message.isNotBlank()) CatalogProse(stage.message)
          }

          !release.installOnly -> {
            CatalogProse(nativeString("If verification fails, nothing is installed."))
          }
        }
      }
    }
  }
}

@Composable
private fun ReleaseSummary(
  release: GatewayClawHubRelease,
  gatewayName: String,
  icon: ImageVector,
) {
  CatalogIntro(release.displayName, "ClawHub", icon)
  release.summary?.let { CatalogProse(it) }
  CatalogFacts(
    listOfNotNull(
      nativeString("Publisher") to release.publisher,
      release.version?.let { nativeString("Version") to it },
      nativeString("Gateway") to gatewayName,
    ),
  )
  if (release.unscanned) CatalogWarning(nativeString("Not scanned by ClawHub"))
}

private fun GatewaySkillSummary.matchesSearch(query: String): Boolean {
  val term = query.trim()
  return listOfNotNull(name, skillKey, description, source, skillSourceLabel(this)).any { it.contains(term, ignoreCase = true) }
}

private fun installedSkillFilterLabel(
  filter: InstalledSkillFilter,
  count: Int,
): String =
  when (filter) {
    InstalledSkillFilter.All -> nativeString("All")
    InstalledSkillFilter.Ready -> nativeString("Ready \$count", count)
    InstalledSkillFilter.Unavailable -> nativeString("Unavailable \$count", count)
    InstalledSkillFilter.Off -> nativeString("Off \$count", count)
  }

private fun skillRowDetail(
  skill: GatewaySkillSummary,
  gatewayName: String,
  agentName: String,
): String =
  when (skill.availability) {
    GatewaySkillAvailability.Ready -> nativeString("\$source · Ready", skillSourceLabel(skill))
    GatewaySkillAvailability.Off -> nativeString("Off")
    GatewaySkillAvailability.NeedsSetup -> nativeString("Needs setup")
    GatewaySkillAvailability.WrongPlatform -> skillPlatformRequirement(skill)
    GatewaySkillAvailability.AgentRestricted -> nativeString("Not available to \$agent", agentName)
    GatewaySkillAvailability.GatewayRestricted -> nativeString("Blocked by \$gateway", gatewayName)
  }

private fun skillAvailabilityReason(
  skill: GatewaySkillSummary,
  gatewayName: String,
  agentName: String,
  hostPlatform: String?,
): Pair<String, String?> =
  when (skill.availability) {
    GatewaySkillAvailability.Ready -> {
      nativeString("Ready") to null
    }

    GatewaySkillAvailability.Off -> {
      nativeString("Off") to null
    }

    GatewaySkillAvailability.NeedsSetup -> {
      nativeString("Needs setup") to null
    }

    GatewaySkillAvailability.WrongPlatform -> {
      skillPlatformRequirement(skill) to hostPlatform?.takeIf { it !in skill.missing.platforms.map(::skillPlatformName) }?.let { nativeString("\$gateway runs \$platform", gatewayName, it) }
    }

    GatewaySkillAvailability.AgentRestricted -> {
      nativeString("Unavailable to \$agent", agentName) to nativeString("\$skill isn’t on \$agent’s skill list", skill.name, agentName)
    }

    GatewaySkillAvailability.GatewayRestricted -> {
      nativeString("Blocked by \$gateway", gatewayName) to
        nativeString("\$gateway only allows approved skills. \$skill isn’t on that list.", gatewayName, skill.name)
    }
  }

private fun skillPlatformRequirement(skill: GatewaySkillSummary): String {
  val platforms = skill.missing.platforms.map(::skillPlatformName)
  return if (platforms.size == 1) {
    nativeString("Requires \$platform", platforms.single())
  } else {
    nativeString("Requires \$platforms or \$lastPlatform", platforms.dropLast(1).joinToString(", "), platforms.last())
  }
}

private fun skillRequirementFacts(missing: GatewaySkillRequirements): List<Pair<String, String>> =
  listOf(
    nativeString("Program") to missing.programs,
    nativeString("Any of these programs") to missing.anyPrograms,
    nativeString("Environment variable") to missing.environment,
    nativeString("Setting") to missing.settings,
  ).filter { it.second.isNotEmpty() }
    .map { (label, names) -> label to names.joinToString("\n") }

private fun skillSourceLabel(skill: GatewaySkillSummary): String {
  if (skill.clawHubValid) {
    return listOfNotNull("ClawHub", skill.clawHubOwnerHandle?.let { "@" + it.removePrefix("@") }, skill.clawHubInstalledVersion).joinToString(" · ")
  }
  return when (skill.source) {
    "openclaw-bundled", "openclaw-custodian" -> nativeString("Built-in")
    "openclaw-workspace", "agents-skills-project" -> nativeString("Agent workspace")
    "openclaw-managed", "agents-skills-personal", "openclaw-library" -> nativeString("Skill library")
    "openclaw-workshop" -> nativeString("Skill Workshop")
    "openclaw-extra" -> nativeString("Extra folder")
    else -> nativeString("Skill")
  }
}
