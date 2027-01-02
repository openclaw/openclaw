package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.ControlUiWebView
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri

private val previewShape = RoundedCornerShape(18.dp)

/** Tabs this chat's own agent reported, latest first. The browser's full list may include other chats, so it is never read. */
internal fun chatBrowserTabs(messages: List<ChatMessage>): List<ChatBrowserTab> =
  messages
    .asReversed()
    .asSequence()
    .flatMap { message -> message.content.asReversed().mapNotNull { it.toolActivity?.browserTab } }
    .distinctBy { it.identity }
    .toList()

/** The last tab of each turn, keyed by the reply it belongs under. */
internal fun chatTurnBrowserTabs(messages: List<ChatMessage>): Map<String, ChatBrowserTab> = chatTurnResults(messages) { it.toolActivity?.browserTab }.mapValues { it.value.last() }

private val ChatBrowserTab.identity: List<String?> get() = listOf(target, node, profile, targetId)

private val ChatBrowserTab.host: String? get() = url?.toUri()?.host?.takeIf(String::isNotBlank)

private fun ChatBrowserTab.label(): String = title?.takeIf(String::isNotBlank) ?: host ?: nativeString("Browser tab")

/** The page the agent opened, after the turn that opened it. */
@Composable
internal fun ChatBrowserRow(
  tab: ChatBrowserTab,
  onOpen: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ClawRow(
    title = tab.label(),
    modifier = modifier,
    detail = tab.host.takeIf { it != tab.label() },
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_language),
    trailing = {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_open_in_full), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    },
    onClick = onOpen,
  )
}

/** Previews the agent's tab. It takes no input until you ask to control it. */
@Composable
internal fun ChatBrowserSheet(
  tabs: List<ChatBrowserTab>,
  initialTab: ChatBrowserTab,
  sessionKey: String,
  page: GatewayControlPage?,
  connected: Boolean,
  canControl: Boolean,
  onReconnect: () -> Unit,
  onDismiss: () -> Unit,
) {
  var selected by remember { mutableStateOf(initialTab.identity) }
  val tab = tabs.firstOrNull { it.identity == selected } ?: tabs.firstOrNull()
  var controlling by remember(tab?.identity, page) { mutableStateOf(false) }
  var visit by remember(tab?.identity, page) { mutableIntStateOf(0) }
  LaunchedEffect(connected, canControl) { if (!connected || !canControl) controlling = false }
  val ready = connected && page != null && canControl && page.browserFocusAvailable
  ClawSheet(
    title = nativeString("Browser"),
    onDismissRequest = onDismiss,
    onBack = onDismiss,
    footer =
      if (tab != null && ready) {
        {
          if (controlling) {
            // The page may hold the browser, which pauses the agent until its connection closes.
            ClawSecondaryButton(
              nativeString("Done"),
              {
                controlling = false
                visit++
              },
            )
          } else {
            ClawSecondaryButton(nativeString("Control browser"), { controlling = true }, icon = ImageVector.vectorResource(R.drawable.ic_symbol_touch_app))
          }
        }
      } else {
        null
      },
  ) {
    when {
      tab == null -> {
        ClawEmptyState(title = nativeString("No open tabs"))
      }

      !connected || page == null -> {
        ClawStatusStrip(
          text = nativeString("Browser disconnected"),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          actionLabel = nativeString("Reconnect"),
          onAction = onReconnect,
        )
      }

      !ready -> {
        ClawStatusStrip(
          text =
            if (canControl) {
              nativeString("Update the Gateway to view the browser here.")
            } else {
              nativeString("Your access to this Gateway doesn’t include the browser.")
            },
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_info),
        )
      }

      else -> {
        if (tabs.size > 1) {
          ChatDetailTabs(tabs.map { it.identity }, tab.identity, { selected = it }) { identity -> tabs.first { it.identity == identity }.label() }
        }
        key(visit) { ChatBrowserPreview(tab, sessionKey, page, controlling) }
        ClawRow(
          title = tab.label(),
          detail = tab.host.takeIf { it != tab.label() },
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_language),
          horizontalPadding = 16.dp,
        )
      }
    }
  }
}

@Composable
private fun ChatBrowserPreview(
  tab: ChatBrowserTab,
  sessionKey: String,
  page: GatewayControlPage,
  controlling: Boolean,
) {
  val uriHandler = LocalUriHandler.current
  val url = remember(page, tab.identity) { chatBrowserUrl(page.baseUrl, sessionKey, tab) }
  val height = (LocalWindowInfo.current.containerDpSize.height * 0.45f).coerceIn(160.dp, 420.dp)
  val label = tab.label()
  Box(
    Modifier
      .fillMaxWidth()
      .padding(12.dp)
      .height(height)
      .clip(previewShape)
      .background(ClawTheme.colors.canvas),
  ) {
    key(page, url) {
      ControlUiWebView(
        page = page,
        url = url,
        modifier = Modifier.matchParentSize(),
        interactive = controlling,
        onExternalLink = { uriHandler.openUri(it) },
      )
    }
    if (!controlling) {
      // Touches on the preview stop here instead of reaching the agent's page.
      Box(
        Modifier
          .matchParentSize()
          .semantics { contentDescription = label }
          .clickable(remember { MutableInteractionSource() }, indication = null) {},
      )
    }
  }
}

internal fun chatBrowserUrl(
  baseUrl: String,
  sessionKey: String,
  tab: ChatBrowserTab,
): String =
  baseUrl
    .trimEnd('/')
    .toUri()
    .buildUpon()
    .clearQuery()
    .fragment(null)
    .appendPath("focus")
    .appendPath("browser")
    .appendQueryParameter("sessionKey", sessionKey)
    .appendQueryParameter("target", tab.target)
    .appendQueryParameter("profile", tab.profile)
    .appendQueryParameter("targetId", tab.targetId)
    .apply { tab.node?.let { appendQueryParameter("node", it) } }
    .build()
    .toString()
