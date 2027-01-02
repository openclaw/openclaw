package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.isTranscriptOnlyOpenClawAssistant
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import android.text.format.DateFormat
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date

/** What one message recorded about itself, never the current state of its session. */
internal data class ChatMessageDetails(
  val timestampMs: Long?,
  val sent: Boolean = false,
  val provider: String? = null,
  val model: String? = null,
  val tokens: List<Pair<String, Long>> = emptyList(),
  val cost: Double? = null,
)

internal fun chatMessageDetails(message: ChatMessage): ChatMessageDetails {
  val base = ChatMessageDetails(message.timestampMs, sent = message.role == "user" && message.entryId != null)
  if (message.role != "assistant" || message.isSyntheticDisplay || message.isTranscriptOnlyOpenClawAssistant() || message.isForwardedBoundary()) return base
  return base.copy(
    provider = message.provider?.takeIf(String::isNotBlank),
    model = message.model?.takeIf { it.isNotBlank() && it != "gateway-injected" && it != "delivery-mirror" }?.substringAfterLast('/'),
    tokens =
      listOf(
        nativeString("Input") to message.usage?.input,
        nativeString("Output") to message.usage?.output,
        nativeString("Cache read") to message.usage?.cacheRead,
        nativeString("Cache write") to message.usage?.cacheWrite,
      ).mapNotNull { (label, count) -> count?.takeIf { it > 0 }?.let { label to it } },
    cost = message.cost?.total?.takeIf { it.isFinite() && it > 0 },
  )
}

@Composable
internal fun ChatMessageDetailRows(details: ChatMessageDetails) {
  val context = LocalContext.current
  val locale = LocalConfiguration.current.locales[0]
  details.timestampMs?.let { timestamp ->
    val thisYear = Calendar.getInstance().get(Calendar.YEAR) == Calendar.getInstance().apply { timeInMillis = timestamp }.get(Calendar.YEAR)
    val pattern = DateFormat.getBestDateTimePattern(locale, if (thisYear) "EEEEMMMMd" else "EEEEMMMMdy")
    ClawRow(
      title = SimpleDateFormat(pattern, locale).format(Date(timestamp)),
      detail = DateFormat.getTimeFormat(context).format(Date(timestamp)),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
      horizontalPadding = 16.dp,
    )
  }
  if (details.sent) ClawRow(title = nativeString("Sent"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_done), horizontalPadding = 16.dp)
  details.model?.let { model ->
    ClawRow(
      title = model,
      detail = details.provider?.let(::providerDisplayName),
      leading = details.provider?.let { provider -> { ProviderBrandIcon(provider, size = 19.dp, tint = ClawTheme.colors.text) } },
      horizontalPadding = 16.dp,
    )
  }
  if (details.tokens.isNotEmpty()) {
    ClawSectionLabel(nativeString("Tokens"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
    val numbers = NumberFormat.getIntegerInstance(locale)
    details.tokens.forEach { (label, count) -> ClawRow(title = label, value = numbers.format(count), horizontalPadding = 16.dp) }
  }
  details.cost?.let { ClawRow(title = nativeString("Est. cost"), value = formatContextEstimatedCost(it), horizontalPadding = 16.dp) }
}
