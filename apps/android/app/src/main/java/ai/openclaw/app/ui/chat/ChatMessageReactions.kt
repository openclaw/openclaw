package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.isReactionEmoji
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val quickReactions = listOf("👍", "❤️", "😂", "🎉", "👀")

/** Who reacted to one saved message. [onReact] is null when this person can only look. */
internal data class ChatMessageReactionState(
  val summaries: List<ChatReactionSummary>,
  val viewerId: String?,
  val onReact: ((emoji: String, remove: Boolean) -> Unit)?,
) {
  val people: List<ChatReactor>
    get() = summaries.flatMap { summary -> summary.identities.map { ChatReactor(summary.emoji, it.label ?: it.id, own = it.id == viewerId) } }
}

internal data class ChatReactor(
  val emoji: String,
  val name: String,
  val own: Boolean,
)

/** One small mark for all of a message's reactions. Tapping it shows who reacted. */
@Composable
internal fun ChatReactionMark(
  reactions: ChatMessageReactionState,
  onUserMessage: Boolean,
  onClick: () -> Unit,
) {
  val colors = ClawTheme.colors
  val you = nativeString("You")
  val people = reactions.people.joinToString(", ") { "${if (it.own) you else it.name} ${it.emoji}" }
  val description = nativeString("Reactions: \$people", people)
  val count = reactions.summaries.sumOf { it.count }
  val scale = LocalDensity.current.fontScale
  Box(
    modifier =
      Modifier
        .sizeIn(minWidth = ClawTheme.spacing.touchTarget, minHeight = ClawTheme.spacing.touchTarget)
        .clickable(interactionSource = null, indication = null, role = Role.Button, onClick = onClick)
        .semantics(mergeDescendants = true) { contentDescription = description },
    contentAlignment = if (onUserMessage) Alignment.BottomEnd else Alignment.CenterStart,
  ) {
    Row(
      modifier =
        Modifier
          .then(if (onUserMessage) Modifier.background(colors.canvas, CircleShape).padding(2.dp) else Modifier)
          .background(if (onUserMessage) colors.userMessageSurface else colors.text.copy(alpha = 0.06f).compositeOver(colors.canvas), CircleShape)
          .sizeIn(minWidth = 30.dp * scale, minHeight = 24.dp * scale)
          .padding(horizontal = 7.dp),
      horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      reactions.summaries.take(3).forEach { Text(it.emoji, style = TextStyle(fontSize = 13.5.sp, lineHeight = 13.5.sp)) }
      if (count > 1) {
        Text(count.toString(), Modifier.padding(start = 2.dp), style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Medium), color = colors.textMuted)
      }
    }
  }
}

/** Each person has one reaction, so choosing another emoji replaces theirs. */
@Composable
internal fun ChatReactionPicker(
  reactions: ChatMessageReactionState,
  onDone: () -> Unit,
) {
  val own = reactions.people.filter { it.own }.map { it.emoji }
  val react = reactions.onReact
  if (react != null) {
    val select = { emoji: String ->
      // The new one is saved first: losing the connection in between never leaves the person without a reaction.
      if (emoji !in own) react(emoji, false)
      own.forEach { react(it, true) }
      onDone()
    }
    FlowRow(
      modifier = Modifier.padding(start = 12.dp, top = 2.dp, end = 12.dp, bottom = 8.dp),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      quickReactions.forEach { emoji -> QuickReaction(emoji, chosen = emoji in own) { select(emoji) } }
    }
    CustomReaction(select)
  }
  val you = nativeString("You")
  reactions.people.sortedBy { it.own }.forEach { person ->
    val remove = nativeString("Remove your reaction")
    ClawRow(
      title = if (person.own) you else person.name,
      leading = { Text(person.emoji, style = ClawTheme.type.body) },
      trailing =
        if (person.own && react != null) {
          { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_close), contentDescription = remove, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted) }
        } else {
          null
        },
      horizontalPadding = 16.dp,
      onClick =
        if (person.own && react != null) {
          {
            react(person.emoji, true)
            onDone()
          }
        } else {
          null
        },
    )
  }
}

@Composable
private fun QuickReaction(
  emoji: String,
  chosen: Boolean,
  onClick: () -> Unit,
) {
  val description = if (chosen) nativeString("Remove \$emoji", emoji) else nativeString("React with \$emoji", emoji)
  Box(
    modifier =
      Modifier
        .size(ClawTheme.spacing.touchTarget)
        .clip(CircleShape)
        .then(if (chosen) Modifier.background(ClawTheme.colors.accentSoft) else Modifier)
        .clickable(role = Role.Button, onClick = onClick)
        .semantics {
          contentDescription = description
          selected = chosen
        },
    contentAlignment = Alignment.Center,
  ) {
    Text(emoji, style = TextStyle(fontSize = 24.sp))
  }
}

@Composable
private fun CustomReaction(onSelect: (String) -> Unit) {
  val context = LocalContext.current
  var value by remember { mutableStateOf(TextFieldValue()) }
  val submit = {
    val emoji = value.text.trim()
    if (isReactionEmoji(emoji)) onSelect(emoji) else Toast.makeText(context, nativeString("Choose one emoji"), Toast.LENGTH_SHORT).show()
  }
  Row(
    modifier =
      Modifier
        .padding(start = 12.dp, top = 6.dp, end = 12.dp, bottom = 12.dp)
        .fillMaxWidth()
        .background(ClawTheme.colors.surfacePressed, CircleShape)
        .padding(start = 16.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    BasicTextField(
      value = value,
      onValueChange = { next ->
        value = next
        // Commit the keyboard's completed emoji, never an intermediate composition.
        val emoji = next.text.trim()
        if (next.composition == null && isReactionEmoji(emoji)) onSelect(emoji)
      },
      modifier = Modifier.weight(1f).heightIn(min = ClawTheme.spacing.touchTarget),
      textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
      cursorBrush = SolidColor(ClawTheme.colors.accent),
      singleLine = true,
      keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
      keyboardActions = KeyboardActions(onDone = { submit() }),
      decorationBox = { field ->
        Box(contentAlignment = Alignment.CenterStart) {
          if (value.text.isEmpty()) Text(nativeString("Other emoji"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          field()
        }
      },
    )
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_add), nativeString("Add reaction"), submit)
  }
}
