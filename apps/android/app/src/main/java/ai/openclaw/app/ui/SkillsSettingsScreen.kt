package ai.openclaw.app.ui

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
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.isClawHubSkillInstalled
import ai.openclaw.app.isClawHubSkillOperationActive
import ai.openclaw.app.skillPlatformName
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawIconButton
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPill
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextBadge
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import ai.openclaw.app.ui.design.badgeInitials
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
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
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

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
  val clawHubMethodsAvailable by viewModel.clawHubSkillMethodsAvailable.collectAsState()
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

  CatalogPage(
    title = nativeString("Skills"),
    navigation = navigation,
    onNavigate = onNavigate,
    scrollState = listScroll,
    actions = {
      if (isConnected) {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = nativeString("Refresh skills"),
          onClick = viewModel::refreshSkills,
          enabled = !skillsState.refreshing,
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
        tabs()
        ClawHubSkillSearchPanel(
          state = clawHubState,
          installedSkills = skills,
          query = clawHubQuery,
          isConnected = isConnected,
          methodsAvailable = clawHubMethodsAvailable,
          canManageSkills = canManageSkills,
          onQueryChange = { clawHubQuery = it },
          onSearch = { viewModel.searchClawHubSkills(clawHubQuery) },
          onReviewInstall = viewModel::reviewClawHubSkillInstall,
          onClearMessage = viewModel::clearClawHubSkillMessage,
        )
      }
    }
  }
  clawHubState.installReview?.let { review ->
    ClawHubInstallReviewDialog(
      review = review,
      canInstall = canManageSkills && clawHubMethodsAvailable && review.slug !in clawHubState.installingSlugs,
      onDismiss = viewModel::dismissClawHubSkillInstallReview,
      onInstall = {
        viewModel.dismissClawHubSkillInstallReview()
        viewModel.installClawHubSkill(review.slug, version = review.version)
      },
    )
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
private fun ClawHubSkillSearchPanel(
  state: GatewayClawHubSkillSearchState,
  installedSkills: List<GatewaySkillSummary>,
  query: String,
  isConnected: Boolean,
  methodsAvailable: Boolean,
  canManageSkills: Boolean,
  onQueryChange: (String) -> Unit,
  onSearch: () -> Unit,
  onReviewInstall: (GatewayClawHubSkillSummary) -> Unit,
  onClearMessage: () -> Unit,
) {
  ClawPanel(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    Text(text = nativeString("Find on ClawHub"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Text(
      text = nativeString("Search registry metadata. The Gateway verifies trust again before any download."),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    if (isConnected && !methodsAvailable) {
      Text(
        text = nativeString(CLAWHUB_SKILL_GATEWAY_UNAVAILABLE),
        style = ClawTheme.type.body,
        color = ClawTheme.colors.warning,
      )
    }
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      ClawTextField(
        value = query,
        onValueChange = onQueryChange,
        placeholder = nativeString("Search ClawHub"),
        modifier = Modifier.weight(1f),
      )
      ClawIconButton(
        icon = Icons.Default.Search,
        contentDescription = if (state.searching) nativeString("Searching") else nativeString("Search"),
        onClick = onSearch,
        enabled = isConnected && methodsAvailable && !state.searching,
      )
    }
  }
  if (state.errorText != null || state.messageText != null) {
    ClawHubNoticeCard(
      errorText = state.errorText,
      messageText = state.messageText,
      onDismiss = onClearMessage,
    )
  }
  if (state.results.isNotEmpty()) {
    ClawListPanel(items = state.results) { skill ->
      val installed = isClawHubSkillInstalled(installedSkills, skill)
      val subtitleParts =
        listOfNotNull(
          skill.summary,
          skill.reference,
          skill.version?.let { nativeString("Version \$it", it) },
          // An install-only row never opens a review dialog, so the warning has to show here.
          nativeString("Not scanned by ClawHub").takeIf { skill.isUnscannedSource },
        )
      ClawListItem(
        title = skill.displayName,
        subtitle = subtitleParts.joinToString(" · "),
        leading = { ClawTextBadge(text = badgeInitials(skill.displayName, fallback = "S")) },
        trailing = {
          val reviewing = state.reviewingSlug == skill.reference
          val installing = isClawHubSkillOperationActive(state.installingSlugs, skill.reference)
          val canActOnResult =
            isConnected &&
              methodsAvailable &&
              !installed &&
              !reviewing &&
              !installing &&
              (skill.canReadDetails || canManageSkills)
          ClawSecondaryButton(
            text =
              when {
                installed -> nativeString("Installed")

                installing -> nativeString("Installing")

                reviewing -> nativeString("Loading")

                // The Gateway cannot answer detail for install-only sources, so no Review offer.
                skill.canReadDetails -> nativeString("Review")

                else -> nativeString("Install")
              },
            onClick = { onReviewInstall(skill) },
            // Reviewing only needs read access, but an install-only row installs on the first tap,
            // so it stays disabled without admin instead of erroring after the tap.
            enabled = canActOnResult,
          )
        },
      )
    }
  }
}

@Composable
private fun ClawHubNoticeCard(
  errorText: String?,
  messageText: String?,
  onDismiss: () -> Unit,
) {
  val isError = errorText != null
  val rawText = errorText ?: messageText.orEmpty()
  val summary = rawText.substringBefore("\n\n").trim()
  val details = rawText.substringAfter("\n\n", missingDelimiterValue = "").trim().takeIf(String::isNotBlank)
  var detailsExpanded by rememberSaveable(rawText) { mutableStateOf(false) }
  val accent = if (isError) ClawTheme.colors.danger else ClawTheme.colors.success
  val background = if (isError) ClawTheme.colors.dangerSoft else ClawTheme.colors.successSoft
  val title = if (isError) nativeString("Blocked") else nativeString("Installed")

  Surface(
    modifier = Modifier.fillMaxWidth(),
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = background,
    border = BorderStroke(1.dp, accent.copy(alpha = 0.45f)),
  ) {
    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(accent))
        Text(text = title, style = ClawTheme.type.section, color = ClawTheme.colors.text, modifier = Modifier.weight(1f))
      }
      Text(text = summary, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      if (detailsExpanded && details != null) {
        Surface(
          modifier = Modifier.fillMaxWidth(),
          shape = RoundedCornerShape(ClawTheme.radii.control),
          color = ClawTheme.colors.surface.copy(alpha = 0.72f),
        ) {
          Text(
            text = details,
            modifier = Modifier.padding(10.dp),
            style = ClawTheme.type.mono,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
      Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (details != null && !detailsExpanded) {
          ClawSecondaryButton(
            text = nativeString("Review"),
            onClick = { detailsExpanded = true },
            modifier = Modifier.weight(1f),
          )
        }
        ClawSecondaryButton(
          text = nativeString("Dismiss"),
          onClick = onDismiss,
          modifier = Modifier.weight(1f),
        )
      }
    }
  }
}

@Composable
private fun ClawHubInstallReviewDialog(
  review: GatewayClawHubInstallReview,
  canInstall: Boolean,
  onDismiss: () -> Unit,
  onInstall: () -> Unit,
) {
  AppConfirmationDialog(
    title = nativeString("Review ClawHub skill"),
    confirmLabel = nativeString("Verify and install"),
    onConfirm = onInstall,
    onDismiss = onDismiss,
    confirmEnabled = canInstall,
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(text = review.displayName, style = ClawTheme.type.section, color = ClawTheme.colors.text)
        review.summary?.let {
          Text(text = it, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
        }
        ReviewLine(label = nativeString("Version"), value = review.version)
        ReviewLine(label = nativeString("Publisher"), value = review.author)
        Text(
          text = nativeString("The Gateway verifies this exact release with ClawHub before download. Review findings appear in the install result. Blocked releases or unavailable security verification prevent installation."),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
      }
    },
  )
}

@Composable
private fun ReviewLine(
  label: String,
  value: String,
) {
  Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
    Text(text = label, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    Text(text = value, style = ClawTheme.type.body, color = ClawTheme.colors.text)
  }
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
