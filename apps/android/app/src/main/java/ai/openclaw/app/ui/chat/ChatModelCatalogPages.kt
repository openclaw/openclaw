package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.clawFocusRing
import ai.openclaw.app.ui.design.providerIconSlug
import ai.openclaw.app.ui.providerPriority
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal const val CHAT_MODEL_FAVORITES = "favorites"
internal const val CHAT_MODEL_ALL = "all"

internal class ChatModelRoute(
  val model: GatewayModelSummary,
  val tab: String,
  val source: String,
) {
  val ref = model.providerQualifiedRef()
}

internal class ChatModelTab(
  val id: String,
  val provider: String,
)

internal fun chatModelRoutes(models: List<GatewayModelSummary>): List<ChatModelRoute> {
  fun tab(model: GatewayModelSummary) = providerIconSlug(model.provider) ?: model.provider.lowercase()

  fun commandLine(model: GatewayModelSummary) = model.runtimeName?.takeUnless { it == "OpenClaw" }
  val tabsWithCommandLine = models.filter { commandLine(it) != null }.map(::tab).toSet()
  return models.map { model ->
    val provider = providerDisplayName(model.provider)
    val source = commandLine(model) ?: if (tab(model) in tabsWithCommandLine) nativeString("\$provider API", provider) else provider
    ChatModelRoute(model, tab(model), source)
  }
}

internal fun chatModelTabs(routes: List<ChatModelRoute>): List<ChatModelTab> =
  routes
    .groupBy { it.tab }
    .map { (id, items) -> ChatModelTab(id, items.minBy { providerPriority(it.model.provider) }.model.provider) }
    .sortedWith(compareBy({ providerPriority(it.provider) }, { providerDisplayName(it.provider).lowercase() }))

internal fun chatModelScope(
  routes: List<ChatModelRoute>,
  favorites: List<String>,
  scope: String,
): List<ChatModelRoute> =
  when (scope) {
    CHAT_MODEL_ALL -> routes
    CHAT_MODEL_FAVORITES -> favorites.mapNotNull { ref -> routes.firstOrNull { it.ref == ref } }
    else -> routes.filter { it.tab == scope }
  }

@Composable
internal fun ChatModelTabs(
  tabs: List<ChatModelTab>,
  scope: String,
  onSelect: (String) -> Unit,
  onSearch: () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier = Modifier.weight(1f).horizontalScroll(rememberScrollState()).selectableGroup(),
      horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
      tabs.forEach { tab ->
        val interactionSource = remember { MutableInteractionSource() }
        val name = providerDisplayName(tab.provider)
        Box(
          modifier =
            Modifier
              .size(ClawTheme.spacing.touchTarget)
              .clip(CircleShape)
              .background(if (scope == tab.id) ClawTheme.colors.accentSoft else Color.Transparent)
              .clawFocusRing(interactionSource, CircleShape)
              .selectable(scope == tab.id, interactionSource, LocalIndication.current, role = Role.Tab) { onSelect(tab.id) }
              .semantics { contentDescription = name },
          contentAlignment = Alignment.Center,
        ) {
          ProviderBrandIcon(tab.provider, size = 19.dp)
        }
      }
    }
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_search), nativeString("Search models"), onSearch)
  }
}

@Composable
internal fun ChatModelSearchField(
  scope: String,
  tabs: List<ChatModelTab>,
  query: String,
  onQueryChange: (String) -> Unit,
) {
  val placeholder =
    when (scope) {
      CHAT_MODEL_FAVORITES -> nativeString("Search favorites")
      CHAT_MODEL_ALL -> nativeString("Search models")
      else -> nativeString("Search \$provider", tabs.firstOrNull { it.id == scope }?.let { providerDisplayName(it.provider) }.orEmpty())
    }
  ClawSearchField(query, onQueryChange, placeholder, Modifier.padding(horizontal = 16.dp, vertical = 8.dp), containerColor = ClawTheme.colors.surfacePressed)
}

@Composable
internal fun ChatModelList(
  routes: List<ChatModelRoute>,
  scope: String,
  searching: Boolean,
  selectedRef: String?,
  favorites: List<String>,
  revealSelection: Boolean,
  onSelect: (String) -> Unit,
  onOpenProviders: (String) -> Unit,
  onToggleFavorite: (String) -> Unit,
  footer: (@Composable () -> Unit)?,
  modifier: Modifier = Modifier,
) {
  val state = rememberLazyListState()
  val sources = routes.map { it.source }.distinct()
  val grouped = !searching && scope != CHAT_MODEL_ALL && scope != CHAT_MODEL_FAVORITES && sources.size > 1
  val showSource = scope == CHAT_MODEL_ALL || scope == CHAT_MODEL_FAVORITES || (searching && sources.size > 1)
  val ordered = if (grouped) routes.sortedBy { sources.indexOf(it.source) } else routes
  LaunchedEffect(scope, searching) {
    val index = if (revealSelection && !searching) ordered.indexOfFirst { it.ref == selectedRef } else 0
    state.scrollToItem(index.coerceAtLeast(0))
  }
  LazyColumn(modifier = modifier.fillMaxWidth(), state = state, contentPadding = PaddingValues(bottom = if (footer == null) 12.dp else 0.dp)) {
    if (scope == CHAT_MODEL_FAVORITES && !searching && ordered.isNotEmpty()) {
      item(key = "favorites") { ChatModelSectionLabel(nativeString("Favorites")) }
    }
    if (grouped) {
      sources.forEach { source ->
        item(key = "source:$source") { ChatModelSectionLabel(source) }
        items(ordered.filter { it.source == source }, key = { it.ref }) { route ->
          ChatModelRow(route, false, route.ref == selectedRef, route.ref in favorites, onSelect, onOpenProviders, onToggleFavorite)
        }
      }
    } else {
      items(ordered, key = { it.ref }) { route ->
        ChatModelRow(route, showSource, route.ref == selectedRef, route.ref in favorites, onSelect, onOpenProviders, onToggleFavorite)
      }
    }
    if (ordered.isEmpty()) {
      item(key = "empty") { ClawEmptyState(nativeString("No models found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off)) }
    }
    footer?.let { item(key = "controls") { Box(Modifier.padding(top = 12.dp)) { it() } } }
  }
}

@Composable
private fun ChatModelSectionLabel(text: String) {
  ClawSectionLabel(text, Modifier.padding(start = 20.dp, top = 20.dp, end = 20.dp, bottom = 6.dp))
}

@Composable
private fun ChatModelRow(
  route: ChatModelRoute,
  showSource: Boolean,
  selected: Boolean,
  favorite: Boolean,
  onSelect: (String) -> Unit,
  onOpenProviders: (String) -> Unit,
  onToggleFavorite: (String) -> Unit,
) {
  val model = route.model
  val action = chatModelPickerAction(model)
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  val interactionSource = remember { MutableInteractionSource() }
  val status = chatModelRowStatus(model)
  val spoken = listOfNotNull(model.name, route.source, status).joinToString(", ")
  Row(
    modifier = Modifier.padding(horizontal = 12.dp).fillMaxWidth().background(if (selected) ClawTheme.colors.surfacePressed else Color.Transparent, shape),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Row(
      modifier =
        Modifier
          .weight(1f)
          .clip(shape)
          .clawFocusRing(interactionSource, shape)
          .selectable(selected, interactionSource, LocalIndication.current, enabled = action != ChatModelPickerAction.Disabled, role = Role.RadioButton) {
            if (action == ChatModelPickerAction.OpenProviders) onOpenProviders(route.ref) else onSelect(route.ref)
          }.semantics { contentDescription = spoken }
          .heightIn(min = ClawTheme.spacing.row)
          .padding(horizontal = 8.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      ProviderBrandIcon(model.provider, size = 18.dp)
      Column(Modifier.weight(1f).clearAndSetSemantics {}, verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(
          text = model.name,
          style = ClawTheme.type.body.copy(fontSize = 15.sp, lineHeight = 22.5.sp, fontWeight = FontWeight.SemiBold),
          color = if (model.available == false) ClawTheme.colors.textMuted else ClawTheme.colors.text,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        listOfNotNull(route.source.takeIf { showSource }, status).takeIf { it.isNotEmpty() }?.let {
          Text(it.joinToString(" · "), style = ClawTheme.type.captionSmall, color = ClawTheme.colors.textMuted)
        }
      }
      if (selected) {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
      }
    }
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(if (favorite) R.drawable.ic_model_star_filled else R.drawable.ic_model_star),
      contentDescription =
        if (favorite) {
          nativeString("Remove from favorites: \$model, \$source", model.name, route.source)
        } else {
          nativeString("Add to favorites: \$model, \$source", model.name, route.source)
        },
      onClick = { onToggleFavorite(route.ref) },
      enabled = model.available != false,
      iconSize = 21.dp,
      tint = if (favorite) ClawTheme.colors.text else ClawTheme.colors.textMuted,
    )
  }
}

private fun chatModelRowStatus(model: GatewayModelSummary): String? =
  when {
    model.available == false -> {
      when (model.unavailableReason) {
        GatewayModelUnavailableReason.MissingAuth, GatewayModelUnavailableReason.AuthFailed -> nativeString("Sign-in needed")
        GatewayModelUnavailableReason.Cooldown, null -> nativeString("Unavailable")
      }
    }

    model.supportsTools == false -> {
      nativeString("Can’t use tools")
    }

    else -> {
      null
    }
  }
