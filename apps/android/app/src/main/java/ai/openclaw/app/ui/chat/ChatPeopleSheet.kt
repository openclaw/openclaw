package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatAccess
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatPeople
import ai.openclaw.app.chat.ChatPeopleTarget
import ai.openclaw.app.chat.ChatPerson
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPersonMark
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.drop

private const val AUDIENCE_FACES = 2

/** Tells the Gateway which chat is on screen, and that you are typing in it. The draft itself is never sent. */
@Composable
internal fun ChatPeoplePresence(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  sessionId: String?,
  visible: Boolean,
  draft: () -> String,
) {
  LaunchedEffect(owner, sessionId, visible) {
    viewModel.showChatPeople(ChatPeopleTarget(owner.sessionKey, owner.agentId, sessionId).takeIf { sessionId != null }, visible)
  }
  DisposableEffect(owner, visible) { onDispose { viewModel.setChatTyping(false) } }
  DisposableEffect(viewModel) { onDispose { viewModel.showChatPeople(null, visible = false) } }
  val currentDraft by rememberUpdatedState(draft)
  LaunchedEffect(owner, visible) {
    // Opening a chat with a saved draft is not typing.
    if (visible) snapshotFlow { currentDraft() }.drop(1).collect { viewModel.setChatTyping(it.isNotBlank()) }
  }
}

internal fun ChatAccess.label(): String =
  when (this) {
    ChatAccess.Owner -> nativeString("Owner")
    ChatAccess.Send -> nativeString("Can send")
    ChatAccess.Suggest -> nativeString("Can suggest")
    ChatAccess.Read -> nativeString("Can read")
  }

@Composable
internal fun ChatPeopleSheet(
  people: ChatPeople,
  onDismiss: () -> Unit,
  footer: (@Composable () -> Unit)? = null,
  onOpenPerson: ((ChatPerson) -> Unit)? = null,
) {
  ClawSheet(title = nativeString("People"), onDismissRequest = onDismiss, footer = footer) {
    val here = people.people.filter { it.viewing }
    val away = people.people.filterNot { it.viewing }
    if (here.isNotEmpty()) {
      ChatPeopleLabel(nativeString("Viewing now"), first = true)
      here.forEach { ChatPersonRow(it, onOpenPerson) }
    }
    if (away.isNotEmpty()) {
      ChatPeopleLabel(nativeString("With access"), first = here.isEmpty())
      away.sortedByDescending { it.isYou }.forEach { ChatPersonRow(it, onOpenPerson) }
    }
  }
}

@Composable
private fun ChatPeopleLabel(
  text: String,
  first: Boolean,
) {
  ClawSectionLabel(text, Modifier.padding(start = 12.dp, top = if (first) 8.dp else 20.dp, end = 12.dp, bottom = 6.dp))
}

@Composable
internal fun ChatPersonRow(
  person: ChatPerson,
  onOpen: ((ChatPerson) -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
) {
  val editable = onOpen != null && !person.isYou && person.access != ChatAccess.Owner
  ClawRow(
    title = if (person.isYou) nativeString("You") else person.name,
    detail = person.access?.label(),
    horizontalPadding = 16.dp,
    leading = { ChatPersonFace(person, 36.dp) },
    trailing = trailing,
    onClick = if (editable) ({ onOpen(person) }) else null,
  )
}

@Composable
internal fun ChatPersonFace(
  person: ChatPerson,
  size: Dp,
) {
  if (person.isYou) {
    Box(Modifier.size(size).background(ClawTheme.colors.surfacePressed, CircleShape), contentAlignment = Alignment.Center) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_person), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.text)
    }
  } else {
    ClawPersonMark(person.name, size)
  }
}

/** You and whoever else has the chat open, beside the chat menu. Absent while nobody else is here. */
@Composable
internal fun ChatAudience(
  people: ChatPeople,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val others = people.viewers
  if (others.isEmpty()) return
  val description =
    if (others.size == 1) {
      nativeString("People: you and \${name} are viewing", others.single().name)
    } else {
      nativeString("People: you and \${count} others are viewing", others.size)
    }
  Row(
    modifier
      .heightIn(min = 48.dp)
      .widthIn(min = 48.dp)
      .clip(CircleShape)
      .background(ClawTheme.colors.surfaceRaised)
      .border(1.dp, ClawTheme.colors.border, CircleShape)
      .clickable(role = Role.Button, onClick = onClick)
      .clearAndSetSemantics { contentDescription = description }
      .padding(horizontal = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy((-1).dp, Alignment.CenterHorizontally),
  ) {
    val ring = ClawTheme.colors.canvas
    val you = people.people.firstOrNull { it.isYou } ?: ChatPerson(id = "", name = "", isYou = true)
    (listOf(you) + others.take(AUDIENCE_FACES)).forEach { person ->
      Box(Modifier.drawBehind { drawCircle(ring, size.minDimension / 2 + 2.dp.toPx()) }) { ChatPersonFace(person, if (person.isYou) 26.dp else 36.dp) }
    }
  }
}

/** Who is typing, never what. */
@Composable
internal fun ChatTypingLine(
  names: List<String>,
  modifier: Modifier = Modifier,
) {
  if (names.isEmpty()) return
  Row(
    modifier.fillMaxWidth().semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }.padding(start = 18.dp, top = 4.dp, end = 18.dp, bottom = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    Icon(ImageVector.vectorResource(R.drawable.ic_symbol_more_horiz), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
    Text(
      when (names.size) {
        1 -> nativeString("\${name} is typing…", names[0])
        2 -> nativeString("\${first} and \${second} are typing…", names[0], names[1])
        else -> nativeString("Several people are typing…")
      },
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
    )
  }
}
