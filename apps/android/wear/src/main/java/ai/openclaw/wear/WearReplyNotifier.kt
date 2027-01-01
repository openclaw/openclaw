package ai.openclaw.wear

import ai.openclaw.wear.shared.isWearNotificationReplyTerminal
import ai.openclaw.wear.shared.wearSha256Hex
import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import java.util.UUID

internal class WearReplyNotifier(
  private val context: Context,
) {
  private val store get() = (context.applicationContext as WearApplication).notificationReplies

  fun show(
    inbound: WearInboundEvent,
    activityVisible: Boolean = false,
  ) {
    val event = parseWearChatEvent(inbound.payload) ?: return
    val sessionKey = event.sessionKey ?: return
    val runId = event.runId
    if (runId != null && isWearNotificationReplyTerminal(runId, event.state)) {
      resolveReply(runId, inbound.sourceNodeId, sessionKey, event.gatewayRoute, failed = event.state == "error")
    }
    if (activityVisible || event.state != "final") return
    val message = event.message ?: return
    if (message.role != "assistant") return
    val fallbackIdentity =
      event.runId
        ?: listOf(
          "source:${inbound.sourceNodeId}",
          "stream:${inbound.streamId ?: "legacy"}",
          "sequence:${inbound.sequence}",
        ).joinToString("\u0000")
    val notificationTag =
      replyNotificationTag(sessionKey, message, fallbackIdentity, "${inbound.sourceNodeId}\u0000${event.gatewayRoute.orEmpty()}")
    notify(notificationTag) {
      val replyAction = createReplyAction(sessionKey, notificationTag, inbound.sourceNodeId, event.gatewayRoute)
      val agent = Person.Builder().setName("OpenClaw").build()
      replyNotification(
        context.getString(R.string.notification_title),
        message.text,
        openSessionIntent(sessionKey, notificationTag, inbound.sourceNodeId, event.gatewayRoute),
      ).setOnlyAlertOnce(true)
        .setStyle(
          NotificationCompat
            .MessagingStyle(agent)
            .addMessage(message.text, message.timestamp ?: System.currentTimeMillis(), agent),
        ).addAction(replyAction)
        .build()
    }
  }

  fun reconcileHistory(
    transcript: WearTranscript,
    gatewayRoute: String?,
  ) {
    for (runId in store.pendingRunIds(transcript.phoneNodeId, transcript.sessionKey)) {
      val terminal = transcript.terminalFor(runId) ?: continue
      resolveReply(runId, transcript.phoneNodeId, transcript.sessionKey, gatewayRoute, failed = terminal.outcome == WearReplyOutcome.Error)
    }
  }

  private fun resolveReply(
    runId: String,
    phoneNodeId: String,
    sessionKey: String,
    gatewayRoute: String?,
    failed: Boolean,
  ) {
    synchronized(store) {
      val pending = store.resolve(runId, phoneNodeId, sessionKey, gatewayRoute) ?: return
      dismissReply(sessionKey, pending.tag)
      if (failed) showReplyFailure(sessionKey, runId, phoneNodeId, gatewayRoute, pending.text, errorCode = null)
    }
  }

  fun showReplyFailure(
    sessionKey: String,
    notificationTag: String,
    phoneNodeId: String,
    gatewayRoute: String?,
    reply: String,
    errorCode: String?,
    inputId: String? = null,
    draftId: String? = null,
  ) {
    notify(notificationTag) {
      if (errorCode == "phone_changed") {
        retryPendingIntent(sessionKey, notificationTag)?.cancel()
        return@notify replyNotification(
          context.getString(R.string.notification_phone_changed_title),
          context.getString(R.string.notification_phone_changed_text),
        ).build()
      }
      val detail = if (errorCode == "gateway_changed") R.string.notification_reply_gateway_offline else R.string.notification_reply_failed_text
      replyNotification(
        context.getString(R.string.notification_reply_failed_title),
        context.getString(detail),
        openSessionIntent(sessionKey, notificationTag, phoneNodeId, gatewayRoute).apply {
          draftId?.let { putExtra(EXTRA_INPUT_ID, it) }
        },
      ).setAutoCancel(false)
        .apply { extras.putString(EXTRA_GATEWAY_ROUTE, gatewayRoute) }
        .addAction(createReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute, reply, inputId))
        .addAction(createReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute, inputId = "wear-notification-${UUID.randomUUID()}"))
        .build()
    }
  }

  fun refreshReplyAction(
    sessionKey: String,
    notificationTag: String,
    phoneNodeId: String,
    gatewayRoute: String?,
  ) {
    synchronized(store) {
      val manager = context.getSystemService(NotificationManager::class.java)
      val previous = manager.activeNotifications.firstOrNull { it.id == NOTIFICATION_ID && it.tag == notificationTag }?.notification ?: return
      val retry = retryPendingIntent(sessionKey, notificationTag) ?: return
      if (previous.actions?.any { it.actionIntent == retry } != true) return
      notify(notificationTag) {
        NotificationCompat
          .Builder(context, previous)
          .clearActions()
          .apply {
            for (index in 0 until NotificationCompat.getActionCount(previous)) {
              val action = NotificationCompat.getAction(previous, index) ?: continue
              addAction(
                if (action.remoteInputs.isNullOrEmpty()) {
                  action
                } else {
                  createReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute, inputId = "wear-notification-${UUID.randomUUID()}")
                },
              )
            }
          }.setOnlyAlertOnce(true)
          .build()
      }
    }
  }

  fun dismissDraft(
    inputId: String,
    target: WearDraftTarget,
  ) {
    synchronized(store) {
      val draft = store.resolveDraft(inputId, target.phoneNodeId, target.sessionKey, target.gatewayRoute) ?: return
      dismissReply(target.sessionKey, draft.tag)
    }
  }

  fun dismissReply(
    sessionKey: String,
    notificationTag: String,
  ) {
    synchronized(store) {
      retryPendingIntent(sessionKey, notificationTag)?.cancel()
      NotificationManagerCompat.from(context).cancel(notificationTag, NOTIFICATION_ID)
    }
  }

  private fun retryPendingIntent(
    sessionKey: String,
    notificationTag: String,
  ): PendingIntent? =
    PendingIntent.getBroadcast(
      context,
      NOTIFICATION_ID,
      Intent(context, WearReplyReceiver::class.java).setAction("${replyPendingIntentAction(sessionKey, notificationTag)}.retry"),
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE,
    )

  fun showCancelledReply(
    sessionKey: String,
    notificationTag: String,
    inputId: String,
  ) {
    val manager = context.getSystemService(NotificationManager::class.java)
    if (notificationTag != inputId) dismissReply(sessionKey, notificationTag)
    val failure = manager.activeNotifications.firstOrNull { it.id == NOTIFICATION_ID && it.tag == inputId }
    val route = failure?.notification?.extras?.getString(EXTRA_GATEWAY_ROUTE)
    if (!route.isNullOrBlank()) return
    retryPendingIntent(sessionKey, inputId)?.cancel()
    notify(inputId) {
      replyNotification(
        context.getString(R.string.notification_reply_failed_title),
        context.getString(R.string.notification_reply_choose_chat),
        Intent(context, MainActivity::class.java)
          .setAction("$inputId.chooseChat")
          .putExtra(extraWearLaunchTarget, WearLaunchTarget.ChooseChat.rawValue),
      ).build()
    }
  }

  private fun replyNotification(
    title: String,
    text: String,
    openIntent: Intent = Intent(context, MainActivity::class.java),
  ): NotificationCompat.Builder =
    NotificationCompat
      .Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(title)
      .setContentText(text)
      .setContentIntent(
        PendingIntent.getActivity(
          context,
          NOTIFICATION_ID,
          openIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        ),
      ).setAutoCancel(true)
      .setLocalOnly(true)

  private fun openSessionIntent(
    sessionKey: String,
    notificationTag: String,
    phoneNodeId: String,
    gatewayRoute: String?,
  ): Intent =
    Intent(context, MainActivity::class.java).apply {
      action = "$notificationTag.open"
      putExtra(EXTRA_SESSION_KEY, sessionKey)
      putExtra(EXTRA_PHONE_NODE_ID, phoneNodeId)
      putExtra(EXTRA_GATEWAY_ROUTE, gatewayRoute)
    }

  private fun createReplyAction(
    sessionKey: String,
    notificationTag: String,
    phoneNodeId: String,
    gatewayRoute: String?,
    failedReply: String? = null,
    inputId: String? = null,
  ): NotificationCompat.Action {
    val isRetry = failedReply != null
    val replyIntent =
      Intent(context, WearReplyReceiver::class.java).apply {
        action = replyPendingIntentAction(sessionKey, notificationTag) + if (isRetry) ".retry" else ""
        putExtra(EXTRA_SESSION_KEY, sessionKey)
        putExtra(EXTRA_NOTIFICATION_TAG, notificationTag)
        putExtra(EXTRA_PHONE_NODE_ID, phoneNodeId)
        putExtra(EXTRA_GATEWAY_ROUTE, gatewayRoute)
        inputId?.let { putExtra(EXTRA_INPUT_ID, it) }
        // RemoteInput choices truncate long text; the retry carries the original.
        failedReply?.let { putExtra(REPLY_RESULT_KEY, it) }
      }
    val replyPendingIntent =
      PendingIntent.getBroadcast(
        context,
        NOTIFICATION_ID,
        replyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_ONE_SHOT or
          (if (isRetry) PendingIntent.FLAG_IMMUTABLE else PendingIntent.FLAG_MUTABLE),
      )
    return NotificationCompat.Action
      .Builder(
        R.drawable.ic_notification,
        context.getString(if (isRetry) R.string.recovery_send_again else R.string.notification_reply),
        replyPendingIntent,
      ).apply {
        if (!isRetry) {
          addRemoteInput(
            RemoteInput
              .Builder(REPLY_RESULT_KEY)
              .setLabel(context.getString(R.string.notification_reply))
              .build(),
          )
        }
      }.setAllowGeneratedReplies(!isRetry)
      .build()
  }

  private fun notificationsAllowed(): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
      ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

  @SuppressLint("MissingPermission")
  private inline fun notify(
    notificationTag: String,
    build: () -> android.app.Notification,
  ) {
    if (!notificationsAllowed()) return
    val manager = context.getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(
        NotificationChannel(
          CHANNEL_ID,
          context.getString(R.string.notification_channel_name),
          NotificationManager.IMPORTANCE_DEFAULT,
        ),
      )
    }
    val notification = build()
    if (!notificationsAllowed()) return
    try {
      NotificationManagerCompat.from(context).notify(notificationTag, NOTIFICATION_ID, notification)
    } catch (_: SecurityException) {
      // Permission can be revoked between the explicit check and notify().
    }
  }

  private companion object {
    const val CHANNEL_ID = "openclaw_wear_replies"
  }
}

class WearReplyReceiver : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent,
  ) {
    if (intent.action == WearNotificationReplies.CLEANUP) {
      val app = context.applicationContext as WearApplication
      val result = goAsync()
      app.processScope.launch {
        try {
          app.notificationReplies.expireAndSchedule()
        } finally {
          result.finish()
        }
      }
      return
    }
    val sessionKey = intent.getStringExtra(EXTRA_SESSION_KEY)?.takeIf { it.isNotBlank() } ?: return
    val notificationTag = intent.getStringExtra(EXTRA_NOTIFICATION_TAG)?.takeIf { it.isNotBlank() } ?: return
    val phoneNodeId = intent.getStringExtra(EXTRA_PHONE_NODE_ID)?.takeIf { it.isNotBlank() } ?: return
    val gatewayRoute = intent.getStringExtra(EXTRA_GATEWAY_ROUTE)?.takeIf { it.isNotBlank() }
    val typedReply = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(REPLY_RESULT_KEY)
    val reply =
      (typedReply ?: intent.getStringExtra(REPLY_RESULT_KEY))
        ?.toString()
        ?.trim()
        ?.takeIf { it.isNotEmpty() } ?: return
    val pendingResult = goAsync()
    val app =
      context.applicationContext as? WearApplication
        ?: run {
          pendingResult.finish()
          return
        }
    app.processScope.launch {
      val savedId = intent.getStringExtra(EXTRA_INPUT_ID)
      val inputId = savedId ?: notificationReplyIdempotencyKey(sessionKey, notificationTag, reply)
      val replyTag = if (typedReply != null && savedId != null) "pending-$savedId" else notificationTag
      if (replyTag != notificationTag) WearReplyNotifier(context).refreshReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute)
      var attempt = WearSendAttempt(sessionKey, reply, inputId, phoneNodeId, gatewayRoute)
      val store = app.notificationReplies
      // The terminal event can precede the send acknowledgment or arrive in a fresh watch process.
      var retryingPending: Boolean
      var remembered =
        synchronized(store) {
          val rejectedDraft = store.resolveDraft(inputId, phoneNodeId, sessionKey, gatewayRoute)
          retryingPending = typedReply == null && savedId != null && rejectedDraft == null
          store.remember(attempt, replyTag)
        }
      try {
        withTimeout(REPLY_BROADCAST_TIMEOUT_MS) {
          val outcome =
            try {
              app.gatewayRepository.send(attempt)
            } catch (err: WearProxyException) {
              val retryFailedInput = err.failedInput && typedReply == null && gatewayRoute != null
              if ((!err.cancelledInput && !retryFailedInput) || (gatewayRoute != null && typedReply != null)) throw err
              synchronized(store) {
                store.resolve(inputId, phoneNodeId, sessionKey, gatewayRoute)
                if (gatewayRoute == null) {
                  WearReplyNotifier(context).showCancelledReply(sessionKey, replyTag, inputId)
                  return@withTimeout
                }
                WearReplyNotifier(context).dismissReply(sessionKey, inputId)
              }
              attempt = attempt.copy(idempotencyKey = notificationReplyIdempotencyKey(sessionKey, inputId, reply))
              retryingPending = false
              remembered = store.remember(attempt, replyTag)
              app.gatewayRepository.send(attempt)
            }
          synchronized(store) {
            if (outcome != null) store.resolve(attempt.idempotencyKey, phoneNodeId, sessionKey, gatewayRoute)
            WearReplyNotifier(context).dismissReply(sessionKey, replyTag)
          }
        }
      } catch (err: Throwable) {
        if (err is CancellationException && err !is TimeoutCancellationException) throw err
        val message = if (err is TimeoutCancellationException) "Wear notification reply timed out" else "Wear notification reply failed"
        Log.w(LOG_TAG, message, err)
        val proxyError = err as? WearProxyException
        val rejected = proxyError != null && (proxyError.cancelledInput || (!retryingPending && proxyError.definitelyRejectedSend))
        synchronized(store) {
          // A terminal event consumes the row and replaces any earlier timeout card.
          if (!remembered || store.resolve(attempt.idempotencyKey, phoneNodeId, sessionKey, gatewayRoute, remove = rejected) != null) {
            val savedDraft = rejected && (proxyError.code == "gateway_changed" || proxyError.notSent) && gatewayRoute != null && store.rememberDraft(attempt, replyTag)
            WearReplyNotifier(context.applicationContext).showReplyFailure(
              sessionKey,
              replyTag,
              phoneNodeId,
              gatewayRoute,
              reply,
              errorCode = proxyError?.code,
              inputId = attempt.idempotencyKey,
              draftId = attempt.idempotencyKey.takeIf { savedDraft },
            )
          }
        }
      } finally {
        pendingResult.finish()
      }
    }
  }
}

internal const val EXTRA_INPUT_ID = "openclaw_wear_input_id"
internal const val EXTRA_SESSION_KEY = "openclaw_wear_session_key"
internal const val EXTRA_NOTIFICATION_TAG = "openclaw_wear_notification_tag"
internal const val EXTRA_PHONE_NODE_ID = "openclaw_wear_phone_node_id"
internal const val EXTRA_GATEWAY_ROUTE = "openclaw_wear_gateway_route"

internal fun replyNotificationTag(
  sessionKey: String,
  message: WearChatMessage,
  fallbackIdentity: String,
  origin: String = "",
): String {
  val messageIdentity =
    when {
      message.id != null -> "id:${message.id}"
      message.timestamp != null -> "timestamp:${message.timestamp}\u0000${message.role}\u0000${message.text}"
      else -> "fallback:$fallbackIdentity"
    }
  return "ai.openclaw.wear.NOTIFICATION.${wearSha256Hex("$origin\u0000$sessionKey\u0000$messageIdentity")}"
}

internal fun replyPendingIntentAction(
  sessionKey: String,
  notificationTag: String,
): String = "ai.openclaw.wear.REPLY.${wearSha256Hex("$sessionKey\u0000$notificationTag")}"

internal fun notificationReplyIdempotencyKey(
  sessionKey: String,
  notificationTag: String,
  reply: String,
): String = "wear-notification-${wearSha256Hex("$sessionKey\u0000$notificationTag\u0000$reply")}"

private const val LOG_TAG = "OpenClawWear"
private const val NOTIFICATION_ID = 7301
private const val REPLY_BROADCAST_TIMEOUT_MS = 5_000L
