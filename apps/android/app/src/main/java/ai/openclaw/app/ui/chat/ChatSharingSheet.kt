package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatAccess
import ai.openclaw.app.chat.ChatPeople
import ai.openclaw.app.chat.ChatPerson
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import android.widget.Toast
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

internal enum class ChatSharingPage {
  People,
  Invite,
}

/** People and access of one chat in a single sheet, so Back returns to the list a person was opened from. */
@Composable
internal fun ChatSharingSheet(
  viewModel: MainViewModel,
  start: ChatSharingPage,
  onDismiss: () -> Unit,
) {
  val people by viewModel.chatPeople.collectAsState()
  val target = remember { viewModel.chatPeopleTarget() }
  val scope = rememberCoroutineScope()
  val context = LocalContext.current
  var page by remember { mutableStateOf(start) }
  var query by rememberSaveable { mutableStateOf("") }
  var personId by remember { mutableStateOf<String?>(null) }
  var level by remember { mutableStateOf<ChatAccess?>(null) }
  var saving by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }

  LaunchedEffect(people.canManageAccess) {
    // Losing the right to manage access leaves only the list everyone may see, unless a change is still unsettled.
    if (!people.canManageAccess && !saving && !failed) {
      personId = null
      page = ChatSharingPage.People
    }
  }

  fun open(person: ChatPerson) {
    if (saving) return
    personId = person.id
    level = person.access ?: ChatAccess.Read.takeIf { it in people.accessOptions[person.id].orEmpty() } ?: people.accessOptions[person.id]?.lastOrNull()
    failed = false
  }

  val person = personId?.let { id -> (people.people + people.candidates).firstOrNull { it.id == id } }
  if (person != null) {
    val invite = people.candidates.any { it.id == person.id }

    fun save() {
      val chosen = level ?: return
      if (saving || target == null) return
      saving = true
      failed = false
      scope.launch {
        val saved = viewModel.setChatAccess(target, person.id, chosen, invite)
        saving = false
        failed = !saved
        if (saved) {
          personId = null
          val message = if (invite) nativeString("\${name} invited", person.name) else nativeString("Access updated")
          Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
        }
      }
    }
    ChatMemberSheet(
      person = person,
      invite = invite,
      options = people.accessOptions[person.id].orEmpty(),
      level = level,
      saving = saving,
      failed = failed,
      onLevel = {
        level = it
        failed = false
      },
      onSave = { save() },
      onBack = { if (!saving) personId = null },
      onDismiss = onDismiss,
    )
  } else if (page == ChatSharingPage.Invite && people.canManageAccess) {
    ChatInviteSheet(people, query, onQuery = { query = it }, onOpen = ::open, onDismiss = onDismiss)
  } else {
    ChatPeopleSheet(
      people = people,
      onDismiss = onDismiss,
      onOpenPerson = if (people.canManageAccess) ::open else null,
      footer =
        if (people.canManageAccess) {
          {
            ClawSecondaryButton(
              nativeString("Invite"),
              onClick = { page = ChatSharingPage.Invite },
              icon = ImageVector.vectorResource(R.drawable.ic_symbol_person_add),
            )
          }
        } else {
          null
        },
    )
  }
}

@Composable
internal fun ChatInviteSheet(
  people: ChatPeople,
  query: String,
  onQuery: (String) -> Unit,
  onOpen: (ChatPerson) -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(title = nativeString("Share chat"), onDismissRequest = onDismiss) {
    ClawSearchField(
      value = query,
      onValueChange = onQuery,
      placeholder = nativeString("Find people"),
      modifier = Modifier.padding(8.dp),
      containerColor = ClawTheme.colors.surfacePressed,
    )
    val members = people.people.filter { !it.isYou && it.access != null && it.access != ChatAccess.Owner }
    val matches = (people.candidates + members).filter { it.name.contains(query.trim(), ignoreCase = true) }
    if (matches.isEmpty()) {
      ClawEmptyState(title = nativeString("No people found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_person_search))
    }
    matches.forEach { person ->
      if (person.access != null) {
        ChatPersonRow(person, onOpen)
      } else {
        ClawRow(
          title = person.name,
          detail = nativeString("Invite"),
          horizontalPadding = 16.dp,
          leading = { ChatPersonFace(person, 36.dp) },
          trailing = {
            Icon(ImageVector.vectorResource(R.drawable.ic_symbol_person_add), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted)
          },
          onClick = { onOpen(person) },
        )
      }
    }
  }
}

@Composable
internal fun ChatMemberSheet(
  person: ChatPerson,
  invite: Boolean,
  options: List<ChatAccess>,
  level: ChatAccess?,
  saving: Boolean,
  failed: Boolean,
  onLevel: (ChatAccess) -> Unit,
  onSave: () -> Unit,
  onBack: () -> Unit,
  onDismiss: () -> Unit,
) {
  ClawSheet(
    title = if (invite) nativeString("Invite") else nativeString("Access"),
    onDismissRequest = onDismiss,
    onBack = onBack,
    footer =
      if (saving) {
        null
      } else {
        {
          when {
            failed -> ClawTextButton(nativeString("Cancel"), onBack)
            level == person.access -> ClawSecondaryButton(nativeString("Done"), onBack)
            else -> ClawPrimaryButton(if (invite) nativeString("Invite") else nativeString("Save"), onSave)
          }
        }
      },
  ) {
    ClawRow(
      title = person.name,
      detail = person.access?.label() ?: nativeString("No access"),
      horizontalPadding = 16.dp,
      leading = { ChatPersonFace(person, 36.dp) },
    )
    HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
    options.forEach { option ->
      ClawRow(
        title = option.label(),
        modifier = Modifier.semantics { selected = option == level },
        icon =
          ImageVector.vectorResource(
            if (option == level) R.drawable.ic_symbol_radio_button_checked else R.drawable.ic_symbol_radio_button_unchecked,
          ),
        horizontalPadding = 16.dp,
        enabled = !saving,
        onClick = { onLevel(option) },
      )
    }
    if (saving) {
      ClawStatusStrip(nativeString("Saving access"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
    } else if (failed) {
      ClawStatusStrip(
        text = nativeString("Couldn’t save access"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Try again"),
        onAction = onSave,
      )
    }
  }
}

/** Your turn waits for someone else to decide it, so there is nothing to press. */
@Composable
internal fun ChatOwnerApprovalNotice(modifier: Modifier = Modifier) {
  ClawStatusStrip(
    text = nativeString("Access request pending with the owner"),
    modifier =
      modifier
        .padding(horizontal = 10.dp, vertical = 4.dp)
        .border(1.dp, ClawTheme.colors.hairline, RoundedCornerShape(ClawTheme.radii.card)),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
  )
}
