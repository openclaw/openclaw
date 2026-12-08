package ai.openclaw.wear

import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearRpcError
import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Intent
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.os.Bundle
import android.os.Looper
import androidx.core.app.RemoteInput
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.nativeruntime.DefaultNativeRuntimeLoader
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WearReplyNotifierTest {
  @Test
  @Config(application = WearApplication::class)
  fun notificationAndRetryKeepTheirGatewayWhenAnotherNotificationArrives() =
    runBlocking {
      // Robolectric unpacks its native SQLite runtime on first use. Finish setup before timing the reply.
      DefaultNativeRuntimeLoader.injectAndLoad()
      val app = RuntimeEnvironment.getApplication() as WearApplication
      shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
      val requests = Channel<WearMessage.Request>(Channel.UNLIMITED)
      var attempts = 0
      val text = "Meet me at the station at six. ".repeat(220).trim()
      var firstKey: String? = null
      lateinit var client: WearProxyClient
      client =
        WearProxyClient(
          nodeResolver = WearNodeResolver { "phone" },
          transport =
            WearMessageTransport { node, _, bytes ->
              val request = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Request
              requests.send(request)
              val rpcError =
                when (++attempts) {
                  1 -> WearRpcError("gateway_changed", "Chat's Gateway is offline")
                  2 -> WearRpcError("unavailable", "no acknowledgment")
                  3 -> WearRpcError("timeout", "no acknowledgment")
                  else -> null
                }
              if (attempts == 3) {
                val error = JsonObject(request.params + mapOf("state" to JsonPrimitive("error"), "runId" to request.params.getValue("idempotencyKey")))
                WearReplyNotifier(app).show(WearInboundEvent(node, sequence = 4, event = WearEventType.Chat, payload = error), activityVisible = true)
              }
              client.handleMessage(
                node,
                WearProtocol.RESPONSE_PATH,
                WearProtocolCodec.encode(
                  WearMessage.Response(requestId = request.requestId, ok = rpcError == null, result = if (rpcError == null) buildJsonObject {} else null, error = rpcError),
                ),
              )
            },
        )
      val field = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
      val previous = field.get(app)
      field.set(app, lazyOf(WearGatewayRepository(client)))
      try {
        val notifier = WearReplyNotifier(app)
        val payload = Json.parseToJsonElement("""{"state":"final","sessionKey":"agent:main:main","gatewayRoute":"${"a".repeat(64)}","message":{"id":"same-message","role":"assistant","content":"Reply"}}""")
        val inbound = WearInboundEvent(sourceNodeId = "phone", sequence = 1, event = WearEventType.Chat, payload = payload)
        notifier.show(inbound)
        val manager = app.getSystemService(NotificationManager::class.java)
        val original = manager.activeNotifications.single()
        notifier.show(inbound.copy(sequence = 2, payload = JsonObject(payload.jsonObject + ("gatewayRoute" to JsonPrimitive("b".repeat(64))))))
        repeat(2) { attempt ->
          val notification = manager.activeNotifications.first { it.tag == original.tag }.notification
          if (attempt == 1) {
            assertEquals(app.getString(R.string.notification_reply_gateway_offline), notification.extras.getString(Notification.EXTRA_TEXT))
          }
          val action = notification.actions.single { if (attempt == 0) !it.remoteInputs.isNullOrEmpty() else it.remoteInputs.isNullOrEmpty() }
          val reply = Intent()
          if (attempt == 0) {
            RemoteInput.addResultsToIntent(arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).build()), reply, Bundle().apply { putCharSequence(REPLY_RESULT_KEY, text) })
          }
          action.actionIntent.send(app, 0, reply)
          shadowOf(Looper.getMainLooper()).idle()
          val request = withTimeout(5_000) { requests.receive() }
          assertEquals("a".repeat(64), request.params["gatewayRoute"]?.jsonPrimitive?.content)
          assertEquals(
            text,
            request.params
              .getValue("message")
              .jsonPrimitive.content,
          )
          val key =
            request.params
              .getValue("idempotencyKey")
              .jsonPrimitive.content
          if (attempt == 0) firstKey = key else assertEquals(firstKey, key)
          app.processScope.coroutineContext[Job]!!
            .children
            .toList()
            .joinAll()
        }
        val terminal = Json.parseToJsonElement("""{"state":"error","sessionKey":"agent:main:main","gatewayRoute":"${"a".repeat(64)}","runId":"$firstKey"}""")
        notifier.show(inbound.copy(sequence = 3, payload = terminal))

        suspend fun resend(tag: String?): WearMessage.Request {
          val card = manager.activeNotifications.single { it.tag == tag }
          assertEquals(app.getString(R.string.notification_reply_failed_text), card.notification.extras.getString(Notification.EXTRA_TEXT))
          val retry = card.notification.actions.single { it.title == app.getString(R.string.recovery_send_again) }
          retry.actionIntent.send()
          shadowOf(Looper.getMainLooper()).idle()
          val request = withTimeout(5_000) { requests.receive() }
          app.processScope.coroutineContext[Job]!!
            .children
            .toList()
            .joinAll()
          return request
        }
        val resent = resend(firstKey)
        assertEquals(text, resent.params["message"]?.jsonPrimitive?.content)
        assertEquals("a".repeat(64), resent.params["gatewayRoute"]?.jsonPrimitive?.content)
        assertNotEquals(firstKey, resent.params["idempotencyKey"]?.jsonPrimitive?.content)
        val nextKey =
          resent.params
            .getValue("idempotencyKey")
            .jsonPrimitive.content
        resend(nextKey)
        assertEquals(1, manager.activeNotifications.size)
        assertNotEquals(original.tag, manager.activeNotifications.single().tag)
      } finally {
        field.set(app, previous)
        requests.close()
      }
    }

  @Test
  @Config(application = WearApplication::class)
  fun expiryAlarmClearsOrphanedTextWithoutAnotherSend() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication() as WearApplication
      app.notificationReplies.remember(WearSendAttempt("session", "saved reply", "run", "phone"), "original")
      val alarms = shadowOf(app.getSystemService(AlarmManager::class.java))
      SQLiteDatabase.openDatabase(File(app.noBackupFilesDir, "notification-replies.db").path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
        assertEquals(1, db.compileStatement("UPDATE pending SET expires = 0").use { it.executeUpdateDelete() })
        alarms.scheduledAlarms.forEach(alarms::fireAlarm)
        shadowOf(Looper.getMainLooper()).idle()
        app.processScope.coroutineContext[Job]!!
          .children
          .toList()
          .joinAll()
        assertEquals(0L, DatabaseUtils.queryNumEntries(db, "pending"))
      }
    }

  @Test
  fun failedReplyReplacementStillOpensAppAndRetriesOriginalRoute() {
    val context = RuntimeEnvironment.getApplication()
    shadowOf(context).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    val manager = context.getSystemService(NotificationManager::class.java)
    val notifier = WearReplyNotifier(context)
    notifier.show(
      WearInboundEvent(
        sourceNodeId = "phone",
        sequence = 1,
        event = WearEventType.Chat,
        payload =
          Json.parseToJsonElement(
            """{"state":"final","sessionKey":"session","message":{"id":"message","role":"assistant","content":"Hello"}}""",
          ),
      ),
    )
    val original = manager.activeNotifications.single()
    assertOpensApp(original.notification)

    notifier.showReplyFailure("session", original.tag, "phone", gatewayRoute = null, reply = "My reply", errorCode = "phone_unavailable")

    val replacement = manager.activeNotifications.single()
    assertEquals(original.tag, replacement.tag)
    assertEquals(original.id, replacement.id)
    val notification = replacement.notification
    assertEquals(context.getString(R.string.notification_reply_failed_title), notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(context.getString(R.string.notification_reply_failed_text), notification.extras.getString(Notification.EXTRA_TEXT))
    assertTrue(notification.flags and Notification.FLAG_AUTO_CANCEL != 0)
    assertTrue(notification.flags and Notification.FLAG_LOCAL_ONLY != 0)
    val reply = notification.actions.single { !it.remoteInputs.isNullOrEmpty() }
    assertEquals(context.getString(R.string.notification_reply), reply.title.toString())
    assertEquals(REPLY_RESULT_KEY, reply.remoteInputs.single().resultKey)
    assertTrue(reply.allowGeneratedReplies)
    val pendingReply = shadowOf(reply.actionIntent)
    assertTrue(pendingReply.isBroadcast)
    assertEquals(PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_ONE_SHOT, pendingReply.flags)
    assertEquals(
      original.notification.actions
        .single()
        .actionIntent,
      reply.actionIntent,
    )
    val route = pendingReply.savedIntent
    assertEquals(ComponentName(context, WearReplyReceiver::class.java), route.component)
    assertEquals("session", route.getStringExtra(EXTRA_SESSION_KEY))
    assertEquals(original.tag, route.getStringExtra(EXTRA_NOTIFICATION_TAG))
    assertEquals("phone", route.getStringExtra(EXTRA_PHONE_NODE_ID))
    assertEquals(
      shadowOf(
        original.notification.actions
          .single()
          .actionIntent,
      ).savedIntent.action,
      route.action,
    )
    assertOpensApp(notification)
  }

  @Test
  fun preferredPhoneChangeOpensAppWithoutStaleReplyAction() {
    val context = RuntimeEnvironment.getApplication()
    shadowOf(context).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    WearReplyNotifier(context).showReplyFailure("session", "notification", "phone", gatewayRoute = null, reply = "My reply", errorCode = "phone_changed")

    val notification =
      context
        .getSystemService(NotificationManager::class.java)
        .activeNotifications
        .single()
        .notification
    assertNull(notification.actions)
    assertOpensApp(notification)
  }

  private fun assertOpensApp(notification: Notification) {
    val context = RuntimeEnvironment.getApplication()
    val open = notification.contentIntent
    assertNotNull("Notification body must open the app", open)
    assertTrue(shadowOf(open).isActivity)
    assertTrue(open.isImmutable)
    open.send()
    assertEquals(ComponentName(context, MainActivity::class.java), shadowOf(context).nextStartedActivity.component)
  }

  @Test
  @Config(application = WearApplication::class)
  fun visibilityTracksOverlappingActivityLifecycles() {
    val app = RuntimeEnvironment.getApplication() as WearApplication

    app.onActivityStarted()
    app.onActivityStarted()
    app.onActivityStopped()
    assertTrue(app.isActivityVisible())
    app.onActivityStopped()
    assertTrue(!app.isActivityVisible())
  }

  @Test
  fun pendingIntentIdentityDoesNotUseCollidingStringHashCodes() {
    check("Aa".hashCode() == "BB".hashCode())

    val first = replyPendingIntentAction("Aa", "notification-1")
    val second = replyPendingIntentAction("BB", "notification-1")

    assertNotEquals(first, second)
    assertTrue(first.startsWith("ai.openclaw.wear.REPLY."))
  }

  @Test
  fun distinctFinalMessagesUseDistinctNotificationAndReplyIdentities() {
    val firstMessage = WearChatMessage(id = "m1", role = "assistant", text = "first", timestamp = 1)
    val secondMessage = WearChatMessage(id = "m2", role = "assistant", text = "second", timestamp = 2)

    val firstTag = replyNotificationTag("session", firstMessage, "run-1")
    val secondTag = replyNotificationTag("session", secondMessage, "run-2")

    assertNotEquals(firstTag, secondTag)
    assertNotEquals(
      replyPendingIntentAction("session", firstTag),
      replyPendingIntentAction("session", secondTag),
    )
  }

  @Test
  fun missingMessageIdentityUsesStableEventFallback() {
    val message = WearChatMessage(id = null, role = "assistant", text = "same", timestamp = null)

    val first = replyNotificationTag("session", message, "run-1")
    val retry = replyNotificationTag("session", message, "run-1")
    val distinct = replyNotificationTag("session", message, "run-2")

    assertEquals(first, retry)
    assertNotEquals(first, distinct)
  }

  @Test
  fun fallbackIdentitySeparatesPhoneProcessEpochs() {
    val message = WearChatMessage(id = null, role = "assistant", text = "same", timestamp = null)

    val first = replyNotificationTag("session", message, "source:phone\u0000stream:epoch-1\u0000sequence:1")
    val restarted = replyNotificationTag("session", message, "source:phone\u0000stream:epoch-2\u0000sequence:1")

    assertNotEquals(first, restarted)
  }

  @Test
  fun notificationRetryIdentityIsStableForTheSameLogicalReply() {
    val first = notificationReplyIdempotencyKey("session", "notification", "reply")
    val retry = notificationReplyIdempotencyKey("session", "notification", "reply")
    val edited = notificationReplyIdempotencyKey("session", "notification", "edited")

    assertEquals(first, retry)
    assertNotEquals(first, edited)
  }
}
