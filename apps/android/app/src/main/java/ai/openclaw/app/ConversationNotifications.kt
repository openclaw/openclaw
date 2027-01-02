package ai.openclaw.app

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.chat.chatMarkdownExtensions
import ai.openclaw.app.ui.chat.parseChatMarkdown
import ai.openclaw.app.ui.isHomeSession
import ai.openclaw.app.ui.sessionPresentationTitle
import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.IntentCompat
import androidx.core.content.LocusIdCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import androidx.core.net.toUri
import androidx.core.os.BundleCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.node.Code
import org.commonmark.node.Link
import org.commonmark.node.Node
import org.commonmark.node.ThematicBreak
import org.commonmark.renderer.NodeRenderer
import org.commonmark.renderer.text.CoreTextContentNodeRenderer
import org.commonmark.renderer.text.TextContentNodeRendererContext
import org.commonmark.renderer.text.TextContentRenderer
import java.security.MessageDigest
import java.util.UUID

internal const val actionOpenConversationNotification =
  "ai.openclaw.app.action.OPEN_CONVERSATION_NOTIFICATION"
internal const val actionConsumeConversationNotification =
  "ai.openclaw.app.action.CONSUME_CONVERSATION_NOTIFICATION"
internal const val actionReplyConversationNotification =
  "ai.openclaw.app.action.REPLY_CONVERSATION_NOTIFICATION"

private const val extraGatewayStableId = "ai.openclaw.app.extra.CONVERSATION_GATEWAY_ID"
private const val extraAgentId = "ai.openclaw.app.extra.CONVERSATION_AGENT_ID"
private const val extraSessionKey = "ai.openclaw.app.extra.CONVERSATION_SESSION_KEY"
private const val extraRunId = "ai.openclaw.app.extra.CONVERSATION_RUN_ID"
private const val extraLaunchToken = "ai.openclaw.app.extra.CONVERSATION_LAUNCH_TOKEN"
private const val extraRejectedReply = "ai.openclaw.app.extra.CONVERSATION_REJECTED_REPLY"
private const val extraGatewayDigest = "ai.openclaw.app.extra.CONVERSATION_GATEWAY_DIGEST"
private const val extraPublicationGeneration = "ai.openclaw.app.extra.CONVERSATION_PUBLICATION_GENERATION"
private const val remoteInputReply = "ai.openclaw.app.remote_input.CONVERSATION_REPLY"
private const val notificationIntentScheme = "openclaw"
private const val notificationIntentAuthority = "conversation-notification"
private const val notificationIntentOpenPath = "open"
private const val notificationIntentEditPath = "edit"
private const val notificationIntentReplyPath = "reply-v2"
private const val legacyNotificationIntentReplyPath = "reply"
private const val conversationChannelId = "openclaw.chat.replies"
private const val conversationNotificationId = 1
private const val conversationNotificationTagPrefix = "openclaw.chat."
private const val conversationShortcutPrefix = "openclaw-chat-"
private const val conversationGroup = "openclaw.chat"
private const val replyTimeoutMs = 5_000L
private const val replyRecoveryTimeoutMs = 1_000L
private const val maxTargetPartLength = 2_048
private const val maxReplyLength = 16_000
private const val maxPendingConversationLaunches = 32
private const val conversationLaunchRequestCode = 0
private const val conversationReplyRequestCode = 1
private const val conversationGenerationRequestCode = 2
private const val conversationEditRequestCode = 3

internal data class ConversationNotificationTarget(
  val gatewayStableId: String,
  val agentId: String,
  val sessionKey: String,
  val runId: String,
) {
  val conversationDigest: String
    get() = stableDigest(gatewayStableId, agentId, sessionKey)

  val intentIdentityDigest: String
    get() = fullStableDigest(gatewayStableId, agentId, sessionKey, runId)

  val shortcutId: String
    get() = conversationShortcutPrefix + conversationDigest

  val notificationTag: String
    get() = conversationNotificationTagPrefix + conversationDigest

  fun toComposerOwner(): ChatComposerOwner =
    ChatComposerOwner(
      gatewayStableId = gatewayStableId,
      agentId = agentId,
      sessionKey = sessionKey,
    )

  companion object {
    fun from(
      owner: ChatComposerOwner,
      runId: String,
    ): ConversationNotificationTarget? {
      if (!owner.routingVerified) return null
      return ConversationNotificationTarget(
        gatewayStableId = owner.gatewayStableId.validTargetPart() ?: return null,
        agentId = owner.agentId.validTargetPart() ?: return null,
        sessionKey = owner.sessionKey.validTargetPart() ?: return null,
        runId = runId.validTargetPart() ?: return null,
      )
    }
  }
}

internal fun conversationNotificationLaunchIntent(
  context: Context,
  target: ConversationNotificationTarget,
): Intent =
  Intent()
    .setClass(context, ConversationNotificationLaunchActivity::class.java)
    .setAction(actionOpenConversationNotification)
    .setData(conversationNotificationIntentData(notificationIntentOpenPath, target))
    .putConversationTarget(target)

internal data class ConversationNotificationLaunch(
  val target: ConversationNotificationTarget,
  val rejectedReply: String? = null,
)

internal fun parseConversationNotificationTrampolineIntent(intent: Intent?): ConversationNotificationLaunch? {
  if (intent?.action != actionOpenConversationNotification) return null
  val target = intent.readConversationTarget() ?: return null
  return when (intent.data) {
    conversationNotificationIntentData(notificationIntentOpenPath, target) -> ConversationNotificationLaunch(target)
    conversationNotificationIntentData(notificationIntentEditPath, target) -> ConversationNotificationLaunch(target, intent.getStringExtra(extraRejectedReply))
    else -> null
  }
}

internal fun conversationNotificationMainIntent(
  context: Context,
  launchToken: String,
): Intent =
  Intent(context, MainActivity::class.java)
    .setAction(actionConsumeConversationNotification)
    .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    .putExtra(extraLaunchToken, launchToken)

internal fun parseConversationNotificationLaunchIntent(
  intent: Intent?,
  takeLaunch: (String) -> ConversationNotificationLaunch?,
): ConversationNotificationLaunch? {
  if (intent?.action != actionConsumeConversationNotification) return null
  val launchToken = intent.getStringExtra(extraLaunchToken).validLaunchToken() ?: return null
  return takeLaunch(launchToken)
}

internal fun conversationNotificationReplyIntent(
  context: Context,
  target: ConversationNotificationTarget,
): Intent =
  Intent()
    .setClass(context, ConversationReplyReceiver::class.java)
    .setAction(actionReplyConversationNotification)
    .setData(conversationNotificationIntentData(notificationIntentReplyPath, target))
    .putConversationTarget(target)

internal data class ConversationNotificationReply(
  val target: ConversationNotificationTarget,
  val generation: PendingIntent?,
)

internal fun parseConversationNotificationReplyIntent(intent: Intent?): ConversationNotificationReply? {
  if (intent?.action != actionReplyConversationNotification) return null
  val target = intent.readConversationTarget() ?: return null
  val generation =
    when (intent.data) {
      conversationNotificationIntentData(notificationIntentReplyPath, target) -> {
        IntentCompat.getParcelableExtra(intent, extraPublicationGeneration, PendingIntent::class.java)
      }

      // v2026.9.1's mutable Reply envelope cannot authenticate a generation added by its sender.
      conversationNotificationIntentData(legacyNotificationIntentReplyPath, target) -> {
        null
      }

      else -> {
        return null
      }
    }
  return ConversationNotificationReply(target, generation)
}

internal fun conversationNotificationReplyIdempotencyKey(target: ConversationNotificationTarget): String =
  "android-notification-reply-" +
    stableDigest(
      target.gatewayStableId,
      target.agentId,
      target.sessionKey,
      target.runId,
    )

private fun Intent.putConversationTarget(target: ConversationNotificationTarget): Intent =
  putExtra(extraGatewayStableId, target.gatewayStableId)
    .putExtra(extraAgentId, target.agentId)
    .putExtra(extraSessionKey, target.sessionKey)
    .putExtra(extraRunId, target.runId)

private fun Intent.readConversationTarget(): ConversationNotificationTarget? {
  return ConversationNotificationTarget(
    gatewayStableId = getStringExtra(extraGatewayStableId).validTargetPart() ?: return null,
    agentId = getStringExtra(extraAgentId).validTargetPart() ?: return null,
    sessionKey = getStringExtra(extraSessionKey).validTargetPart() ?: return null,
    runId = getStringExtra(extraRunId).validTargetPart() ?: return null,
  )
}

private fun conversationNotificationIntentData(
  identityPath: String,
  target: ConversationNotificationTarget,
): Uri =
  Uri
    .Builder()
    .scheme(notificationIntentScheme)
    .authority(notificationIntentAuthority)
    .appendPath(identityPath)
    .appendPath(target.intentIdentityDigest)
    .build()

private fun String?.validTargetPart(): String? =
  this
    ?.trim()
    ?.takeIf { value -> value.isNotEmpty() && value.length <= maxTargetPartLength }

private fun String?.validLaunchToken(): String? {
  val value = this ?: return null
  return runCatching { UUID.fromString(value).toString() }
    .getOrNull()
    ?.takeIf { normalized -> normalized == value }
}

private fun fullStableDigest(vararg parts: String): String {
  val digest = MessageDigest.getInstance("SHA-256")
  parts.forEach { part ->
    digest.update(part.toByteArray(Charsets.UTF_8))
    digest.update(0)
  }
  return digest.digest().joinToString(separator = "") { byte -> "%02x".format(byte) }
}

private fun stableDigest(vararg parts: String): String = fullStableDigest(*parts).take(24)

internal class ConversationNotificationLaunchStore(
  private val capacity: Int = maxPendingConversationLaunches,
) {
  private val launches = LinkedHashMap<String, ConversationNotificationLaunch>()

  init {
    require(capacity > 0)
  }

  @Synchronized
  fun put(launch: ConversationNotificationLaunch): String {
    var token: String
    do {
      token = UUID.randomUUID().toString()
    } while (launches.containsKey(token))
    while (launches.size >= capacity) {
      launches.remove(launches.keys.first())
    }
    launches[token] = launch
    return token
  }

  @Synchronized
  fun take(token: String): ConversationNotificationLaunch? = launches.remove(token)

  @Synchronized
  fun takeRejectedReplies(): List<ConversationNotificationLaunch> {
    val rejected = launches.values.filter { it.rejectedReply != null }
    launches.replaceAll { _, launch -> launch.copy(rejectedReply = null) }
    return rejected
  }
}

// This non-exported activity is a notification security boundary, not a launch screen.
// It replaces private target extras with a process-local one-shot token before opening MainActivity.
@SuppressLint("CustomSplashScreen")
class ConversationNotificationLaunchActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState == null) {
      val launch = parseConversationNotificationTrampolineIntent(intent)
      val app = application as? NodeApp
      if (launch != null && app != null) {
        val launchToken = app.conversationNotificationLaunchStore.put(launch)
        startActivity(conversationNotificationMainIntent(this, launchToken))
        if (launch.rejectedReply != null) {
          val generation = IntentCompat.getParcelableExtra(intent, extraPublicationGeneration, PendingIntent::class.java)
          ConversationReplyNotifier(applicationContext).dismissRejectedReply(launch.target, generation)
        }
      }
    }
    finish()
  }
}

internal suspend fun routeConversationNotificationTarget(
  target: ConversationNotificationTarget,
  switchGateway: suspend (String) -> GatewayTargetSelection,
  awaitGatewayReady: suspend (GatewayTargetSelection.Selected) -> Boolean = { true },
  isCurrent: () -> Boolean,
): GatewayTargetSelection {
  if (!isCurrent()) return GatewayTargetSelection.Retired
  val selection = switchGateway(target.gatewayStableId)
  if (!isCurrent()) return GatewayTargetSelection.Retired
  if (selection !is GatewayTargetSelection.Selected) return selection
  if (!selection.isCurrent()) return GatewayTargetSelection.Retired
  val ready = awaitGatewayReady(selection)
  if (!isCurrent() || !selection.isCurrent()) return GatewayTargetSelection.Retired
  if (!ready) return GatewayTargetSelection.Unavailable
  if (!selection.selectSession(target.sessionKey, target.agentId, isCurrent)) return GatewayTargetSelection.Retired
  return selection
}

internal suspend fun routeConversationNotificationReply(
  target: ConversationNotificationTarget,
  reply: String,
  idempotencyKey: String,
  switchGateway: suspend (String) -> GatewayTargetSelection,
  isCurrent: () -> Boolean,
  send: suspend (owner: ChatComposerOwner, message: String, idempotencyKey: String, canAdmit: () -> Boolean) -> Boolean,
): Boolean {
  val selection =
    routeConversationNotificationTarget(
      target = target,
      switchGateway = switchGateway,
      awaitGatewayReady = { it.awaitReady() },
      isCurrent = isCurrent,
    )
  return selection is GatewayTargetSelection.Selected &&
    isCurrent() && selection.isCurrent() &&
    send(target.toComposerOwner(), reply, idempotencyKey) { isCurrent() && selection.isCurrent() }
}

internal enum class ConversationNotificationReplyOutcome {
  Admitted,
  NotAdmitted,
  Unknown,
}

internal suspend fun sendConversationNotificationReplyWithRecovery(
  timeoutMs: Long,
  send: suspend () -> Boolean,
  wasAdmitted: suspend () -> Boolean?,
): ConversationNotificationReplyOutcome {
  if (boundedConversationReplyStep(timeoutMs, send) == true) {
    return ConversationNotificationReplyOutcome.Admitted
  }
  return when (boundedConversationReplyStep(replyRecoveryTimeoutMs, wasAdmitted)) {
    true -> ConversationNotificationReplyOutcome.Admitted
    false -> ConversationNotificationReplyOutcome.NotAdmitted
    null -> ConversationNotificationReplyOutcome.Unknown
  }
}

// Only this step's timeout is an unknown result; caller cancellation still ends the Reply.
private suspend fun boundedConversationReplyStep(
  timeoutMs: Long,
  operation: suspend () -> Boolean?,
): Boolean? =
  try {
    withTimeoutOrNull(timeoutMs) { operation() }
  } catch (err: CancellationException) {
    throw err
  } catch (_: Throwable) {
    null
  }

private val notificationPlainTextRenderer: TextContentRenderer by lazy {
  TextContentRenderer
    .builder()
    .extensions(chatMarkdownExtensions.filterNot { it is StrikethroughExtension })
    .nodeRendererFactory { context: TextContentNodeRendererContext ->
      object : CoreTextContentNodeRenderer(context) {
        override fun visit(code: Code) {
          context.writer.write(code.literal)
        }

        override fun visit(link: Link) {
          visitChildren(link)
        }

        override fun visit(thematicBreak: ThematicBreak) {
          context.writer.block()
        }
      }
    }.nodeRendererFactory { context: TextContentNodeRendererContext ->
      object : NodeRenderer {
        override fun getNodeTypes(): Set<Class<out Node>> = setOf(Strikethrough::class.java)

        override fun render(node: Node) {
          var child = node.firstChild
          while (child != null) {
            context.render(child)
            child = child.next
          }
        }
      }
    }.nodeRendererFactory { context: TextContentNodeRendererContext ->
      object : NodeRenderer {
        override fun getNodeTypes(): Set<Class<out Node>> = setOf(TaskListItemMarker::class.java)

        override fun render(node: Node) {
          context.writer.write(if ((node as TaskListItemMarker).isChecked) "☑ " else "☐ ")
        }
      }
    }.build()
}

internal fun conversationNotificationPlainText(markdown: String): String = notificationPlainTextRenderer.render(parseChatMarkdown(markdown)).trim()

internal class ConversationReplyNotifier(
  private val context: Context,
) {
  fun show(
    owner: ChatComposerOwner,
    runId: String,
    assistantText: String,
    session: ChatSessionEntry? = null,
  ): Boolean =
    synchronized(publicationLock) {
      val target = ConversationNotificationTarget.from(owner, runId) ?: return@synchronized false
      val trimmed = assistantText.trim().takeIf(String::isNotEmpty) ?: return@synchronized false
      val text = conversationNotificationPlainText(assistantText).takeIf(String::isNotEmpty) ?: trimmed
      if (!canPostNotifications()) return@synchronized false
      val generation = checkNotNull(publicationGeneration(target, PendingIntent.FLAG_CANCEL_CURRENT))
      try {
        val contentIntent = contentPendingIntent(target)
        val title = conversationTitle(target, session)
        val assistant = assistantPerson(title)
        val style =
          NotificationCompat
            .MessagingStyle(Person.Builder().setName(nativeString("You")).build())
            .setGroupConversation(false)
            .addMessage(text, System.currentTimeMillis(), assistant)
        runCatching { ensureConversationShortcut(target, title) }
        post(
          target,
          baseBuilder(target, title, contentIntent, generation, publicText = nativeString("New message"))
            .setStyle(style)
            .setContentText(text)
            .addPerson(assistant)
            .addAction(replyAction(target, generation))
            .build(),
        )
        true
      } catch (err: Throwable) {
        // Cancel only this token: cancelling an obsolete token can remove its replacement's lookup key.
        if (generation == publicationGeneration(target, PendingIntent.FLAG_NO_CREATE)) generation.cancel()
        throw err
      }
    }

  fun completeReply(
    notificationReply: ConversationNotificationReply,
    reply: String,
    outcome: ConversationNotificationReplyOutcome,
    isCurrent: () -> Boolean,
  ): Boolean =
    synchronized(publicationLock) {
      val target = notificationReply.target
      val generation = notificationReply.generation ?: return@synchronized false
      if (!isCurrent() || generation != publicationGeneration(target, PendingIntent.FLAG_NO_CREATE)) {
        return@synchronized false
      }
      if (!canPostNotifications()) return@synchronized false
      val submitted = reply.take(maxReplyLength)
      val rejected = outcome == ConversationNotificationReplyOutcome.NotAdmitted
      val contentIntent = if (rejected) editPendingIntent(target, generation, submitted) else contentPendingIntent(target)
      val text =
        when (outcome) {
          ConversationNotificationReplyOutcome.Admitted -> nativeString("Reply queued. You: \$reply", submitted)
          ConversationNotificationReplyOutcome.NotAdmitted -> nativeString("Reply not sent. You: \$reply", submitted)
          ConversationNotificationReplyOutcome.Unknown -> nativeString("Reply status unknown. Check the chat before sending again.")
        }
      val details = if (outcome == ConversationNotificationReplyOutcome.Unknown) listOf(text, submitted).joinToString("\n\n") else text
      val actionLabel = if (rejected) nativeString("Edit reply") else nativeString("Open chat")
      // Reply outcomes update the notice; Android may retain and re-enqueue a canceled direct reply.
      post(
        target,
        baseBuilder(target, conversationTitle(target, session = null), contentIntent, generation, publicText = nativeString("Chat"))
          .setSilent(outcome == ConversationNotificationReplyOutcome.Admitted)
          .setContentText(text)
          .setStyle(NotificationCompat.BigTextStyle().bigText(details))
          .addAction(0, actionLabel, contentIntent)
          .build(),
      )
      true
    }

  fun dismissRejectedReply(
    target: ConversationNotificationTarget,
    generation: PendingIntent?,
  ) {
    synchronized(publicationLock) {
      if (generation == null || generation != publicationGeneration(target, PendingIntent.FLAG_NO_CREATE)) return
      notificationManager().cancel(target.notificationTag, conversationNotificationId)
    }
  }

  fun retireGateway(stableId: String) {
    val gateway = stableDigest(stableId)
    synchronized(publicationLock) {
      for (active in notificationManager().activeNotifications) {
        val extras = active.notification.extras
        if (extras.getString(extraGatewayDigest) != gateway) continue
        BundleCompat.getParcelable(extras, extraPublicationGeneration, PendingIntent::class.java)?.cancel()
        notificationManager().cancel(active.tag, active.id)
      }
    }
  }

  private fun post(
    target: ConversationNotificationTarget,
    notification: Notification,
  ) {
    ensureChannel()
    notificationManager().notify(target.notificationTag, conversationNotificationId, notification)
  }

  // An inert Android token owns publication identity, never permission to send a Reply.
  private fun publicationGeneration(
    target: ConversationNotificationTarget,
    flags: Int,
  ): PendingIntent? =
    PendingIntent.getBroadcast(
      context,
      conversationGenerationRequestCode,
      Intent()
        .setClass(context, ConversationReplyReceiver::class.java)
        .setAction("ai.openclaw.app.action.CONVERSATION_PUBLICATION_GENERATION")
        .setData("$notificationIntentScheme://$notificationIntentAuthority/generation/${target.conversationDigest}".toUri()),
      flags or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun baseBuilder(
    target: ConversationNotificationTarget,
    title: CharSequence,
    contentIntent: PendingIntent,
    generation: PendingIntent,
    publicText: String,
  ): NotificationCompat.Builder =
    NotificationCompat
      .Builder(context, conversationChannelId)
      .setSmallIcon(R.drawable.ic_notification)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setContentTitle(title)
      .setContentIntent(contentIntent)
      .setPublicVersion(publicVersion(contentIntent, publicText))
      .addExtras(Bundle().apply { putParcelable(extraPublicationGeneration, generation) })
      .addExtras(Bundle().apply { putString(extraGatewayDigest, stableDigest(target.gatewayStableId)) })
      .setAutoCancel(true)
      .setOnlyAlertOnce(false)
      .setGroup(conversationGroup)
      .setShortcutId(target.shortcutId)
      .setLocusId(LocusIdCompat(target.shortcutId))
      .setAllowSystemGeneratedContextualActions(false)

  private fun publicVersion(
    contentIntent: PendingIntent,
    publicText: String,
  ): Notification =
    NotificationCompat
      .Builder(context, conversationChannelId)
      .setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(nativeString("OpenClaw"))
      .setContentText(publicText)
      .setContentIntent(contentIntent)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .build()

  private fun replyAction(
    target: ConversationNotificationTarget,
    generation: PendingIntent,
  ): NotificationCompat.Action {
    // A repost must not update the generation extras held by an older Reply action.
    val intent =
      conversationNotificationReplyIntent(context, target)
        .setIdentifier(UUID.randomUUID().toString())
        .putExtra(extraPublicationGeneration, generation)
    val pendingIntent =
      PendingIntent.getBroadcast(
        context,
        conversationReplyRequestCode,
        intent,
        PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_MUTABLE,
      )
    val remoteInput =
      RemoteInput
        .Builder(remoteInputReply)
        .setLabel(nativeString("Reply"))
        .build()
    return NotificationCompat.Action
      .Builder(0, nativeString("Reply"), pendingIntent)
      .addRemoteInput(remoteInput)
      .setAllowGeneratedReplies(true)
      .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
      .build()
  }

  private fun contentPendingIntent(target: ConversationNotificationTarget): PendingIntent =
    PendingIntent.getActivity(
      context,
      conversationLaunchRequestCode,
      conversationNotificationLaunchIntent(context, target),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun editPendingIntent(
    target: ConversationNotificationTarget,
    generation: PendingIntent,
    rejectedReply: String,
  ): PendingIntent =
    PendingIntent.getActivity(
      context,
      conversationEditRequestCode,
      conversationNotificationLaunchIntent(context, target)
        .setData(conversationNotificationIntentData(notificationIntentEditPath, target))
        .setIdentifier(UUID.randomUUID().toString())
        .putExtra(extraRejectedReply, rejectedReply)
        .putExtra(extraPublicationGeneration, generation),
      PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun conversationTitle(
    target: ConversationNotificationTarget,
    session: ChatSessionEntry?,
  ): CharSequence {
    val home = isHomeSession(target.sessionKey, session)
    if (session != null) return sessionPresentationTitle(session) { if (home) nativeString("Main thread") else nativeString("New chat") }
    val published =
      runCatching {
        context
          .getSystemService(ShortcutManager::class.java)
          .dynamicShortcuts
          .firstOrNull { it.id == target.shortcutId }
          ?.shortLabel
      }.getOrNull()
    return published ?: if (home) nativeString("Main thread") else nativeString("OpenClaw")
  }

  private fun ensureConversationShortcut(
    target: ConversationNotificationTarget,
    shortLabel: CharSequence,
  ) {
    val id = target.shortcutId
    val shortcut =
      ShortcutInfoCompat
        .Builder(context, id)
        .setShortLabel(shortLabel)
        .setLongLived(true)
        .setPerson(assistantPerson(shortLabel))
        .setLocusId(LocusIdCompat(id))
        .setIcon(IconCompat.createWithResource(context, R.mipmap.ic_launcher))
        .setIntent(conversationNotificationLaunchIntent(context, target))
        .build()
    ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)
  }

  private fun assistantPerson(name: CharSequence): Person =
    Person
      .Builder()
      .setName(name)
      .setBot(true)
      .build()

  private fun canPostNotifications(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
    return context.hasPermission(Manifest.permission.POST_NOTIFICATIONS)
  }

  private fun ensureChannel() {
    val channel =
      NotificationChannel(
        conversationChannelId,
        nativeString("Chat"),
        NotificationManager.IMPORTANCE_HIGH,
      ).apply {
        lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        setShowBadge(true)
      }
    notificationManager().createNotificationChannel(channel)
  }

  private fun notificationManager(): NotificationManager = context.getSystemService(NotificationManager::class.java)

  private companion object {
    // Android enqueues notifications asynchronously; rotate and check generations in the same owner as every effect.
    val publicationLock = Any()
  }
}

class ConversationReplyReceiver : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent,
  ) {
    val notificationReply = parseConversationNotificationReplyIntent(intent) ?: return
    val target = notificationReply.target
    val reply =
      RemoteInput
        .getResultsFromIntent(intent)
        ?.getCharSequence(remoteInputReply)
        ?.toString()
        ?.trim()
        ?.takeIf { value -> value.isNotEmpty() && value.length <= maxReplyLength }
        ?: return
    val pendingResult = goAsync()
    val app = context.applicationContext as? NodeApp
    if (app == null) {
      pendingResult.finish()
      return
    }
    val isCurrent = NodeForegroundService.resume(context, startNow = false)
    runCatching { NodeForegroundService.start(context) }
    app.launchRuntimeTask {
      try {
        val idempotencyKey = conversationNotificationReplyIdempotencyKey(target)
        var runtime: NodeRuntime? = null
        val outcome =
          sendConversationNotificationReplyWithRecovery(
            timeoutMs = replyTimeoutMs,
            send = {
              if (!isCurrent()) {
                false
              } else {
                val resolvedRuntime = app.ensureBackgroundRuntime()
                runtime = resolvedRuntime
                resolvedRuntime.sendConversationNotificationReply(
                  target = target,
                  reply = reply,
                  idempotencyKey = idempotencyKey,
                  isCurrent = isCurrent,
                )
              }
            },
            wasAdmitted = {
              runtime?.chat?.wasOutboxCommandAdmitted(idempotencyKey)
            },
          )
        val notifier = ConversationReplyNotifier(context.applicationContext)
        runCatching {
          if (!notifier.completeReply(notificationReply, reply, outcome, isCurrent)) {
            Log.i("OpenClaw", "Inline Reply ${outcome.name}: notification update skipped")
          }
        }.onFailure {
          Log.w("OpenClaw", "Inline Reply notification update failed")
        }
      } finally {
        pendingResult.finish()
      }
    }
  }
}
