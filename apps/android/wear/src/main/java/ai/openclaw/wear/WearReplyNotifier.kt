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

internal class WearReplyNotifier(
  private val context: Context,
) {
  fun show(
    inbound: WearInboundEvent,
    activityVisible: Boolean = false,
  ) {
    val event = parseWearChatEvent(inbound.payload) ?: return
    val sessionKey = event.sessionKey ?: return
    val runId = event.runId
    if (runId != null && isWearNotificationReplyTerminal(runId, event.state)) {
      val app = context.applicationContext as WearApplication
      app.notificationReplies.resolve(runId, inbound.sourceNodeId, sessionKey, event.gatewayRoute)?.let { pending ->
        NotificationManagerCompat.from(context).cancel(pending.tag, NOTIFICATION_ID)
        if (event.state == "error") {
          // The new tag gives a confirmed failure a fresh retry ID.
          showReplyFailure(sessionKey, runId, inbound.sourceNodeId, event.gatewayRoute, pending.text, errorCode = null)
        }
      }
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

  fun showReplyFailure(
    sessionKey: String,
    notificationTag: String,
    phoneNodeId: String,
    gatewayRoute: String?,
    reply: String,
    errorCode: String?,
  ) {
    notify(notificationTag) {
      if (errorCode == "phone_changed") {
        return@notify replyNotification(
          context.getString(R.string.notification_phone_changed_title),
          context.getString(R.string.notification_phone_changed_text),
        ).build()
      }
      val detail = if (errorCode == "gateway_changed") R.string.notification_reply_gateway_offline else R.string.notification_reply_failed_text
      replyNotification(
        context.getString(R.string.notification_reply_failed_title),
        context.getString(detail),
        openSessionIntent(sessionKey, notificationTag, phoneNodeId, gatewayRoute),
      ).addAction(createReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute, reply))
        .addAction(createReplyAction(sessionKey, notificationTag, phoneNodeId, gatewayRoute))
        .build()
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
  ): NotificationCompat.Action {
    val isRetry = failedReply != null
    val replyIntent =
      Intent(context, WearReplyReceiver::class.java).apply {
        action = replyPendingIntentAction(sessionKey, notificationTag) + if (isRetry) ".retry" else ""
        putExtra(EXTRA_SESSION_KEY, sessionKey)
        putExtra(EXTRA_NOTIFICATION_TAG, notificationTag)
        putExtra(EXTRA_PHONE_NODE_ID, phoneNodeId)
        putExtra(EXTRA_GATEWAY_ROUTE, gatewayRoute)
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
    val gatewayRoute = intent.getStringExtra(EXTRA_GATEWAY_ROUTE)
    val reply =
      (
        RemoteInput.getResultsFromIntent(intent)?.getCharSequence(REPLY_RESULT_KEY)
          ?: intent.getStringExtra(REPLY_RESULT_KEY)
      )?.toString()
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
      val runId = notificationReplyIdempotencyKey(sessionKey, notificationTag, reply)
      val attempt = WearSendAttempt(sessionKey, reply, runId, phoneNodeId, gatewayRoute)
      val store = app.notificationReplies
      // The terminal event can precede the send acknowledgment or arrive in a fresh watch process.
      val remembered = store.remember(attempt, notificationTag)
      try {
        val outcome = withTimeout(REPLY_BROADCAST_TIMEOUT_MS) { app.gatewayRepository.send(attempt) }
        if (outcome != null) store.resolve(runId, phoneNodeId, sessionKey, gatewayRoute)
        NotificationManagerCompat.from(context).cancel(notificationTag, NOTIFICATION_ID)
      } catch (err: Throwable) {
        if (err is CancellationException && err !is TimeoutCancellationException) throw err
        val message = if (err is TimeoutCancellationException) "Wear notification reply timed out" else "Wear notification reply failed"
        Log.w(LOG_TAG, message, err)
        val proxyError = err as? WearProxyException
        val rejected = proxyError != null && (proxyError.definitelyRejectedSend || proxyError.cancelledInput)
        synchronized(store) {
          // A terminal event consumes the row and replaces any earlier timeout card.
          if (!remembered || store.resolve(runId, phoneNodeId, sessionKey, gatewayRoute, remove = rejected) != null) {
            WearReplyNotifier(context.applicationContext).showReplyFailure(
              sessionKey,
              notificationTag,
              phoneNodeId,
              gatewayRoute,
              reply,
              errorCode = proxyError?.code,
            )
          }
        }
      } finally {
        pendingResult.finish()
      }
    }
  }
}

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
