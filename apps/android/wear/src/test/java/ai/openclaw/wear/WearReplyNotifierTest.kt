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
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.nativeruntime.DefaultNativeRuntimeLoader
import org.robolectric.shadows.ShadowNotificationManager
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WearReplyNotifierTest {
  @Test
  @Config(application = WearApplication::class, shadows = [SettlementNotifications::class])
  fun notificationAndRetryKeepTheirGatewayWhenAnotherNotificationArrives() =
    runBlocking {
      // Robolectric unpacks its native SQLite runtime on first use. Finish setup before timing the reply.
      DefaultNativeRuntimeLoader.injectAndLoad()
      val app = RuntimeEnvironment.getApplication() as WearApplication
      shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
      val requests = CopyOnWriteArrayList<WearMessage.Request>()
      val successfulAcknowledgments = CopyOnWriteArrayList<String>()
      var completeAcknowledgments = false
      lateinit var responseCodes: Iterator<String>
      var terminalBeforeResponse: String? = null
      val route = "a".repeat(64)
      val text = "Meet me at the station at six. ".repeat(220).trim()

      fun deliverTerminal(
        request: WearMessage.Request,
        state: String,
        node: String,
      ) {
        val terminal =
          JsonObject(
            request.params + mapOf("state" to JsonPrimitive(state), "runId" to request.params.getValue("idempotencyKey"), "gatewayRoute" to JsonPrimitive(route)),
          )
        WearReplyNotifier(app).show(WearInboundEvent(node, sequence = 4, event = WearEventType.Chat, payload = terminal), activityVisible = true)
      }

      lateinit var client: WearProxyClient
      client =
        WearProxyClient(
          nodeResolver = WearNodeResolver { "phone" },
          transport =
            WearMessageTransport { node, _, bytes ->
              val request = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Request
              assertEquals("phone", node)
              requests += request
              val rpcError = if (responseCodes.hasNext()) WearRpcError(responseCodes.next(), "reply failed") else null
              terminalBeforeResponse?.let { state ->
                terminalBeforeResponse = null
                deliverTerminal(request, state, node)
              }
              val result =
                when {
                  rpcError != null -> {
                    null
                  }

                  completeAcknowledgments -> {
                    val id = request.params.getValue("idempotencyKey")
                    successfulAcknowledgments += id.jsonPrimitive.content
                    JsonObject(mapOf("runId" to id, "status" to JsonPrimitive("ok")))
                  }

                  else -> {
                    buildJsonObject {}
                  }
                }
              client.handleMessage(
                node,
                WearProtocol.RESPONSE_PATH,
                WearProtocolCodec.encode(
                  WearMessage.Response(requestId = request.requestId, ok = rpcError == null, result = result, error = rpcError),
                ),
              )
            },
        )
      val field = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
      val previous = field.get(app)
      field.set(app, lazyOf(WearGatewayRepository(client)))
      try {
        val notifier = WearReplyNotifier(app)
        val payload = Json.parseToJsonElement("""{"state":"final","sessionKey":"agent:main:main","gatewayRoute":"$route","message":{"id":"same-message","role":"assistant","content":"Reply"}}""")
        val inbound = WearInboundEvent(sourceNodeId = "phone", sequence = 1, event = WearEventType.Chat, payload = payload)
        notifier.show(inbound)
        val manager = app.getSystemService(NotificationManager::class.java)
        val original = manager.activeNotifications.single()
        notifier.show(inbound.copy(sequence = 2, payload = JsonObject(payload.jsonObject + ("gatewayRoute" to JsonPrimitive("b".repeat(64))))))

        fun card(tag: String?) = manager.activeNotifications.single { it.tag == tag }.notification

        suspend fun joinReceivers() {
          app.processScope.coroutineContext[Job]!!
            .children
            .toList()
            .joinAll()
        }

        suspend fun tap(
          tag: String?,
          vararg errors: String,
          typedReply: String? = null,
          terminalBeforeAck: String? = null,
          awaitReceivers: Boolean = true,
        ) {
          responseCodes = errors.iterator()
          terminalBeforeResponse = terminalBeforeAck
          val action = card(tag).actions.single { it.remoteInputs.isNullOrEmpty() == (typedReply == null) }
          val reply = Intent()
          if (typedReply != null) {
            RemoteInput.addResultsToIntent(arrayOf(RemoteInput.Builder(REPLY_RESULT_KEY).build()), reply, Bundle().apply { putCharSequence(REPLY_RESULT_KEY, typedReply) })
          }
          action.actionIntent.send(app, 0, reply)
          shadowOf(Looper.getMainLooper()).idle()
          if (awaitReceivers) joinReceivers()
        }

        fun lastId(): String =
          requests
            .last()
            .params
            .getValue("idempotencyKey")
            .jsonPrimitive.content

        fun failRun(id: String) {
          val terminal = JsonObject(payload.jsonObject + mapOf("state" to JsonPrimitive("error"), "runId" to JsonPrimitive(id)))
          notifier.show(inbound.copy(sequence = 3, payload = terminal))
        }

        tap(original.tag, "gateway_changed", typedReply = text)
        val first = lastId()
        assertEquals(app.getString(R.string.notification_reply_gateway_offline), card(original.tag).extras.getString(Notification.EXTRA_TEXT))
        tap(original.tag, "unavailable")
        assertEquals(first, lastId())
        tap(original.tag, "chat-input-cancelled", "unavailable")
        val replacement = lastId()
        assertEquals(JsonPrimitive(first), requests[2].params.getValue("idempotencyKey"))
        assertNotEquals(first, replacement)

        failRun(first)
        tap(original.tag, "chat-input-cancelled", "unavailable", terminalBeforeAck = "aborted")
        assertEquals(JsonPrimitive(replacement), requests[4].params.getValue("idempotencyKey"))
        val next = lastId()
        assertNotEquals(replacement, next)
        failRun(next)
        assertEquals(app.getString(R.string.notification_reply_failed_text), card(next).extras.getString(Notification.EXTRA_TEXT))
        tap(next, "timeout", terminalBeforeAck = "error")
        val terminalRetry = lastId()
        assertNotEquals(next, terminalRetry)
        assertEquals(app.getString(R.string.notification_reply_failed_text), card(terminalRetry).extras.getString(Notification.EXTRA_TEXT))
        tap(terminalRetry, "unavailable")
        val unconfirmed = lastId()
        assertNotEquals(terminalRetry, unconfirmed)
        tap(terminalRetry, "gateway_changed", typedReply = text)
        val fresh = lastId()
        assertNotEquals(unconfirmed, fresh)
        failRun(unconfirmed)
        val offline = manager.activeNotifications.single { it.notification.extras.getString(Notification.EXTRA_TEXT) == app.getString(R.string.notification_reply_gateway_offline) }
        tap(offline.tag)
        assertEquals(fresh, lastId())
        tap(unconfirmed, typedReply = text, terminalBeforeAck = "error")
        tap(lastId())
        tap(unconfirmed)
        for (request in requests) {
          assertEquals(JsonPrimitive(route), request.params["gatewayRoute"])
          assertEquals(JsonPrimitive(text), request.params["message"])
        }
        val otherChat = manager.activeNotifications.single().tag
        assertNotEquals(original.tag, otherChat)

        notifier.showReplyFailure("session", "legacy", "phone", gatewayRoute = null, reply = text, errorCode = null)
        tap("legacy", "chat-input-cancelled", terminalBeforeAck = "error")
        val failedId = lastId()
        tap(failedId)
        assertNotEquals(failedId, lastId())
        assertEquals(JsonPrimitive(route), requests.last().params["gatewayRoute"])
        assertEquals(JsonPrimitive(text), requests.last().params["message"])

        for (abortFirst in listOf(false, true)) {
          val legacyId = "wear-notification-legacy-${requests.size}"
          notifier.showReplyFailure("session", "legacy", "phone", gatewayRoute = null, reply = text, errorCode = null, inputId = legacyId)
          val beforeTap = requests.size
          tap("legacy", "chat-input-cancelled", terminalBeforeAck = if (abortFirst) "aborted" else null)
          if (!abortFirst) deliverTerminal(requests.last(), "aborted", "phone")
          val recovery = manager.activeNotifications.single { it.tag != otherChat }
          assertEquals(beforeTap + 1, requests.size)
          assertTrue("Cancelled reply has no inline send action", recovery.notification.actions.isNullOrEmpty())
          assertEquals(app.getString(R.string.notification_reply_failed_title), recovery.notification.extras.getString(Notification.EXTRA_TITLE))
          assertEquals(app.getString(R.string.notification_reply_choose_chat), recovery.notification.extras.getString(Notification.EXTRA_TEXT))
          assertEquals(WearLaunchTarget.ChooseChat, parseWearLaunchTarget(shadowOf(recovery.notification.contentIntent).savedIntent))
          manager.cancel(recovery.tag, recovery.id)
        }

        notifier.show(inbound.copy(payload = JsonObject(payload.jsonObject + ("sessionKey" to JsonPrimitive("agent:main:second")))))
        val tag = manager.activeNotifications.single { it.tag != otherChat }.tag
        tap(tag, "timeout", typedReply = "On my way")
        val timedOut = requests.last()
        tap(tag, "gateway_changed")
        assertEquals(timedOut.params, requests.last().params)
        assertEquals(app.getString(R.string.notification_reply_gateway_offline), card(tag).extras.getString(Notification.EXTRA_TEXT))
        deliverTerminal(timedOut, "final", "phone")
        assertTrue("The original run succeeded; its retry card must disappear", manager.activeNotifications.none { it.tag == tag })

        val beforeOverlap = requests.size
        completeAcknowledgments = true
        val overlapPayload = JsonObject(payload.jsonObject + ("message" to Json.parseToJsonElement("""{"id":"settlement-overlap","role":"assistant","content":"Reply"}""")))
        notifier.show(inbound.copy(payload = overlapPayload))
        val overlapTag = manager.activeNotifications.single { it.tag != otherChat }.tag
        tap(overlapTag, "gateway_changed", typedReply = text)
        val settledId = lastId()
        val settledRequest = requests.last()
        val freshText = "A separate reply"
        val cancelEntered = CountDownLatch(1)
        val cancelCompleted = CountDownLatch(1)
        val allowCancel = CountDownLatch(1)
        val renewalEntered = CountDownLatch(1)
        val allowRenewal = CountDownLatch(1)
        val events = CopyOnWriteArrayList<String>()

        fun awaitBoundary(
          latch: CountDownLatch,
          boundary: String,
        ) {
          assertTrue(boundary, latch.await(3, TimeUnit.SECONDS))
        }

        try {
          SettlementNotifications.boundary = { postedTag, boundary ->
            if (postedTag == overlapTag) {
              events += boundary
              when (boundary) {
                "cancel-entered" -> {
                  cancelEntered.countDown()
                  awaitBoundary(allowCancel, "Release observed cancellation")
                }

                "cancel-completed" -> {
                  cancelCompleted.countDown()
                }

                "renewal-entered" -> {
                  renewalEntered.countDown()
                  awaitBoundary(allowRenewal, "Release observed renewal")
                }

                else -> {}
              }
            }
          }
          tap(overlapTag, awaitReceivers = false)
          awaitBoundary(cancelEntered, "Successful retry reaches native cancellation")
          tap(overlapTag, "gateway_changed", typedReply = freshText, awaitReceivers = false)
          val overlapObserved = renewalEntered.await(1, TimeUnit.SECONDS)
          allowCancel.countDown()
          awaitBoundary(cancelCompleted, "Native cancellation completes")
          allowRenewal.countDown()
          withTimeout(5_000) { joinReceivers() }

          assertEquals(settledRequest.params, requests[beforeOverlap + 1].params)
          val freshId = lastId()
          val freshRequest = requests.last()
          assertNotEquals(settledId, freshId)
          val draft = checkNotNull(app.notificationReplies.resolveDraft(freshId, "phone", "agent:main:main", route, remove = false))
          assertEquals(freshText, draft.text)
          assertNotEquals(overlapTag, draft.tag)
          tap(draft.tag)
          assertEquals(freshId, lastId())
          assertEquals(freshRequest.params, requests.last().params)
          assertEquals(listOf(settledId, freshId), successfulAcknowledgments.toList())
          assertEquals(4, requests.size - beforeOverlap)
          for (request in requests.drop(beforeOverlap)) {
            assertEquals(JsonPrimitive("agent:main:main"), request.params["sessionKey"])
            assertEquals(JsonPrimitive(route), request.params["gatewayRoute"])
          }
          for (id in listOf(settledId, freshId)) {
            assertNull(app.notificationReplies.resolve(id, "phone", "agent:main:main", route, remove = false))
            assertNull(app.notificationReplies.resolveDraft(id, "phone", "agent:main:main", route, remove = false))
          }
          assertTrue("Fresh recovery clears only its own card", manager.activeNotifications.none { it.tag == draft.tag })
          assertTrue(
            "Settled retry card must not be reposted; overlapObserved=$overlapObserved events=$events",
            manager.activeNotifications.none { it.tag == overlapTag },
          )
          assertEquals(otherChat, manager.activeNotifications.single().tag)
        } finally {
          allowCancel.countDown()
          allowRenewal.countDown()
          try {
            withTimeout(5_000) {
              val receivers =
                app.processScope.coroutineContext[Job]!!
                  .children
                  .toList()
              receivers.forEach { it.cancel() }
              receivers.joinAll()
            }
          } finally {
            SettlementNotifications.boundary = null
          }
        }

        val beforeDelayed = requests.size
        val acknowledgmentsBeforeDelayed = successfulAcknowledgments.size
        val delayedPayload = JsonObject(payload.jsonObject + ("message" to Json.parseToJsonElement("""{"id":"delayed-cancellation","role":"assistant","content":"Reply"}""")))
        notifier.show(inbound.copy(payload = delayedPayload))
        val delayedTag = checkNotNull(manager.activeNotifications.single { it.tag != otherChat }.tag)
        tap(delayedTag, "gateway_changed", typedReply = text)
        val delayedId = lastId()
        val delayedRequest = requests.last()
        val deferred = shadowOf(manager) as SettlementNotifications
        deferred.delayedTag = delayedTag
        try {
          tap(delayedTag)
          assertEquals(delayedRequest.params, requests.last().params)
          assertTrue(
            "Successful cancellation has returned while its old notification is still observable",
            manager.activeNotifications.any { it.tag == delayedTag },
          )
          val delayedFreshText = "A reply after cancellation returned"
          tap(delayedTag, "gateway_changed", typedReply = delayedFreshText)
          val delayedFreshId = lastId()
          val delayedFreshRequest = requests.last()
          assertNotEquals(delayedId, delayedFreshId)
          val delayedFresh = checkNotNull(app.notificationReplies.resolveDraft(delayedFreshId, "phone", "agent:main:main", route, remove = false))
          assertEquals(delayedFreshText, delayedFresh.text)
          assertNotEquals(delayedTag, delayedFresh.tag)
          deferred.drainEffects()
          tap(delayedFresh.tag)
          assertEquals(delayedFreshId, lastId())
          assertEquals(delayedFreshRequest.params, requests.last().params)
          assertEquals(listOf(delayedId, delayedFreshId), successfulAcknowledgments.drop(acknowledgmentsBeforeDelayed))
          assertEquals(4, requests.size - beforeDelayed)
          for (request in requests.drop(beforeDelayed)) {
            assertEquals(JsonPrimitive("agent:main:main"), request.params["sessionKey"])
            assertEquals(JsonPrimitive(route), request.params["gatewayRoute"])
          }
          for (id in listOf(delayedId, delayedFreshId)) {
            assertNull(app.notificationReplies.resolve(id, "phone", "agent:main:main", route, remove = false))
            assertNull(app.notificationReplies.resolveDraft(id, "phone", "agent:main:main", route, remove = false))
          }
          assertTrue("Independent fresh recovery leaves no card", manager.activeNotifications.none { it.tag == delayedFresh.tag })
          assertTrue(
            "Settled retry card must stay dismissed after queued native cancellation",
            manager.activeNotifications.none { it.tag == delayedTag },
          )
          assertEquals(otherChat, manager.activeNotifications.single().tag)
        } finally {
          deferred.drainEffects()
        }
      } finally {
        field.set(app, previous)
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
    assertEquals(0, notification.flags and Notification.FLAG_AUTO_CANCEL)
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

  @Implements(NotificationManager::class)
  class SettlementNotifications : ShadowNotificationManager() {
    companion object {
      @Volatile var boundary: ((String?, String) -> Unit)? = null
    }

    @Volatile var delayedTag: String? = null
    private val delayedEffects = ConcurrentLinkedQueue<() -> Unit>()

    fun drainEffects() {
      delayedTag = null
      while (true) (delayedEffects.poll() ?: return).invoke()
    }

    @Implementation
    protected override fun cancel(
      tag: String?,
      id: Int,
    ) {
      boundary?.invoke(tag, "cancel-entered")
      if (tag == delayedTag) delayedEffects.add { super.cancel(tag, id) } else super.cancel(tag, id)
      boundary?.invoke(tag, "cancel-completed")
    }

    @Implementation
    protected override fun notify(
      tag: String?,
      id: Int,
      notification: Notification,
    ) {
      boundary?.invoke(tag, "renewal-entered")
      if (tag == delayedTag) delayedEffects.add { super.notify(tag, id, notification) } else super.notify(tag, id, notification)
      boundary?.invoke(tag, "renewal-completed")
    }
  }
}
