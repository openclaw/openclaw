package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatCommandEntry
import java.util.Locale

private val sideChatCommand = Regex("""^/(?:side|btw)(?=\s|:|$):?""", RegexOption.IGNORE_CASE)

internal fun sideChatQuestion(input: String): String? {
  val text = input.trim()
  val command = sideChatCommand.find(text) ?: return null
  return text.substring(command.range.last + 1).trim()
}

internal fun slashCommandQuery(input: String): String? {
  val trimmed = input.trimStart()
  if (!trimmed.startsWith("/")) return null
  val token = trimmed.drop(1)
  if (token.any { it.isWhitespace() }) return null
  return token.lowercase(Locale.US)
}

internal fun shouldShowSlashCommandMenu(input: String): Boolean = slashCommandQuery(input) != null

internal fun matchingSlashCommands(
  input: String,
  commands: List<ChatCommandEntry>,
): List<ChatCommandEntry> {
  val query = slashCommandQuery(input) ?: return emptyList()
  val uniqueCommands = commands.map { command -> command.withMatchedSlashAliasFirst(query) }.distinctBy { slashCommandText(it) }
  val matches =
    if (query.isEmpty()) {
      uniqueCommands
    } else {
      uniqueCommands.filter { command ->
        slashCommandPrefixes(command).any { prefix -> prefix.startsWith(query) }
      }
    }
  return matches
}

internal fun matchingSkills(
  query: String,
  commands: List<ChatCommandEntry>,
): List<ChatCommandEntry> =
  commands
    .filter { it.isSkill && "${slashCommandText(it)} ${it.description}".contains(query.trim(), ignoreCase = true) }
    .distinctBy(::slashCommandText)

/** Skills run only from the start of a message, so the rest of the draft follows the command. A half-typed command gives way to it. */
internal fun draftWithSkill(
  draft: String,
  skill: ChatCommandEntry,
): String = "${slashCommandText(skill)} " + if (shouldShowSlashCommandMenu(draft)) "" else draft.trimStart()

internal fun slashCommandText(command: ChatCommandEntry): String {
  command.textAliases
    .firstOrNull { alias -> alias.startsWith("/") && alias.length > 1 }
    ?.let { return it }
  val name =
    command.name
      .trim()
      .removePrefix("/")
      .takeIf { it.isNotEmpty() } ?: "help"
  return "/$name"
}

internal fun slashCommandCompletion(command: ChatCommandEntry): String {
  val text = slashCommandText(command)
  return if (command.acceptsArgs) "$text " else text
}

private fun slashCommandPrefixes(command: ChatCommandEntry): List<String> = (listOf(command.name) + command.textAliases).map(::normalizedSlashCommandName).filter(String::isNotEmpty)

private fun ChatCommandEntry.withMatchedSlashAliasFirst(query: String): ChatCommandEntry {
  if (query.isEmpty()) return this
  val match = textAliases.firstOrNull { alias -> normalizedSlashCommandName(alias).startsWith(query) } ?: return this
  if (textAliases.firstOrNull() == match) return this
  return copy(textAliases = listOf(match) + textAliases.filterNot { it == match })
}

private fun normalizedSlashCommandName(value: String): String = value.trim().removePrefix("/").lowercase(Locale.US)
