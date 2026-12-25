package ai.openclaw.wear

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.wear.ongoing.OngoingActivity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

internal fun retainBackgroundTalk(
  enabled: Boolean,
  talkRunning: Boolean,
  microphoneServiceReady: Boolean,
): Boolean = enabled && talkRunning && microphoneServiceReady

internal class WearBackgroundTalk(
  private val app: WearApplication,
) {
  private val mutableMicrophoneServiceReady = MutableStateFlow(false)
  val microphoneServiceReady: StateFlow<Boolean> = mutableMicrophoneServiceReady.asStateFlow()
  private var serviceWanted = false
  private var endTalk: (() -> Unit)? = null

  fun attach(endTalk: () -> Unit) {
    this.endTalk = endTalk
  }

  fun detach(endTalk: () -> Unit) {
    if (this.endTalk !== endTalk) return
    this.endTalk = null
    stopMicrophoneService()
  }

  fun startMicrophoneService() {
    if (serviceWanted) return
    serviceWanted =
      try {
        app.startService(Intent(app, WearTalkForegroundService::class.java)) != null
      } catch (_: IllegalStateException) {
        false
      }
  }

  fun stopMicrophoneService() {
    if (!serviceWanted) return
    serviceWanted = false
    app.stopService(Intent(app, WearTalkForegroundService::class.java))
  }

  fun notificationVisible(): Boolean {
    val manager = app.getSystemService(NotificationManager::class.java)
    return manager.areNotificationsEnabled() &&
      manager.getNotificationChannel(WearTalkForegroundService.CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE
  }

  fun canRetainTalk(): Boolean = microphoneServiceReady.value && notificationVisible()

  fun microphoneServiceStarted() {
    mutableMicrophoneServiceReady.value = true
  }

  fun microphoneServiceStopped() {
    mutableMicrophoneServiceReady.value = false
    if (!serviceWanted) return
    serviceWanted = false
    if (!app.isActivityVisible()) endTalk?.invoke()
  }

  fun endTalkRequested(): Boolean {
    val end = endTalk ?: return false
    end()
    return true
  }
}

class WearTalkForegroundService : Service() {
  private val backgroundTalk: WearBackgroundTalk
    get() = (application as WearApplication).backgroundTalk
  private var foreground = false
  private val notificationBlockReceiver =
    object : BroadcastReceiver() {
      override fun onReceive(
        context: Context,
        intent: Intent,
      ) {
        if (!backgroundTalk.notificationVisible()) stopSelf()
      }
    }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(
    intent: Intent?,
    flags: Int,
    startId: Int,
  ): Int {
    if (intent?.action == ACTION_END_TALK) {
      val ended = backgroundTalk.endTalkRequested()
      if (!ended || !foreground) stopSelf()
    } else if (intent?.action == ACTION_NOTIFICATION_DISMISSED) {
      stopSelf()
    } else if (!foreground && !enterForeground()) {
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (foreground) unregisterReceiver(notificationBlockReceiver)
    backgroundTalk.microphoneServiceStopped()
    super.onDestroy()
  }

  private fun enterForeground(): Boolean {
    val manager = getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, getString(R.string.background_live), NotificationManager.IMPORTANCE_LOW),
      )
    }
    if (!backgroundTalk.notificationVisible()) return false
    return try {
      startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      foreground = true
      ContextCompat.registerReceiver(
        this,
        notificationBlockReceiver,
        IntentFilter().apply {
          addAction(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED)
          addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED)
        },
        ContextCompat.RECEIVER_NOT_EXPORTED,
      )
      backgroundTalk.microphoneServiceStarted()
      true
    } catch (_: SecurityException) {
      false
    } catch (_: IllegalStateException) {
      false
    }
  }

  private fun notification(): Notification =
    NotificationCompat
      .Builder(this, CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(getString(R.string.background_live_notification_title))
      .setContentText(getString(R.string.background_live_notification_text))
      .setContentIntent(
        PendingIntent.getActivity(
          this,
          NOTIFICATION_ID,
          Intent(this, MainActivity::class.java)
            .setAction(ACTION_OPEN_TALK)
            .putExtra(extraWearLaunchTarget, WearLaunchTarget.Voice.rawValue),
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        ),
      ).addAction(
        0,
        getString(R.string.end_live),
        PendingIntent.getService(
          this,
          NOTIFICATION_ID,
          Intent(this, WearTalkForegroundService::class.java).setAction(ACTION_END_TALK),
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        ),
      ).setDeleteIntent(
        PendingIntent.getService(
          this,
          NOTIFICATION_ID,
          Intent(this, WearTalkForegroundService::class.java).setAction(ACTION_NOTIFICATION_DISMISSED),
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        ),
      ).setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setLocalOnly(true)
      .also { OngoingActivity.Builder(this, NOTIFICATION_ID, it).build().apply(this) }
      .build()

  internal companion object {
    const val ACTION_END_TALK = "ai.openclaw.wear.action.END_TALK"
    const val ACTION_NOTIFICATION_DISMISSED = "ai.openclaw.wear.action.NOTIFICATION_DISMISSED"
    const val ACTION_OPEN_TALK = "ai.openclaw.wear.action.OPEN_TALK"
    const val CHANNEL_ID = "openclaw_wear_live"
    const val NOTIFICATION_ID = 7302
  }
}
