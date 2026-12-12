package ai.openclaw.wear

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat

/** Talk outlives a stopped activity only by user choice and only while the microphone service runs. */
internal fun retainBackgroundTalk(
  enabled: Boolean,
  talkRunning: Boolean,
  microphoneServiceReady: Boolean,
): Boolean = enabled && talkRunning && microphoneServiceReady

/**
 * Process-level link between the Activity-scoped Talk owner and [WearTalkForegroundService].
 * Main thread only.
 */
internal class WearBackgroundTalk(
  private val app: WearApplication,
) {
  var microphoneServiceReady = false
    private set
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
        // Not in the foreground after all: Talk then ends with the activity as before.
        false
      }
  }

  fun stopMicrophoneService() {
    if (!serviceWanted) return
    serviceWanted = false
    app.stopService(Intent(app, WearTalkForegroundService::class.java))
  }

  fun microphoneServiceStarted() {
    microphoneServiceReady = true
  }

  fun microphoneServiceStopped() {
    microphoneServiceReady = false
    if (!serviceWanted) return
    // The system took the service away. A hidden app may not keep the microphone without it.
    serviceWanted = false
    if (!app.isActivityVisible()) endTalk?.invoke()
  }

  /** Returns false when no Talk owner is left to end. */
  fun endTalkRequested(): Boolean {
    val end = endTalk ?: return false
    end()
    return true
  }
}

/** Holds the microphone for a Live call the user chose to keep while the app is hidden. */
class WearTalkForegroundService : Service() {
  private val backgroundTalk: WearBackgroundTalk
    get() = (application as WearApplication).backgroundTalk
  private var foreground = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(
    intent: Intent?,
    flags: Int,
    startId: Int,
  ): Int {
    if (intent?.action == ACTION_END_TALK) {
      // Ending Talk stops a held service through its owner; a stale action has nothing to hold.
      val ended = backgroundTalk.endTalkRequested()
      if (!ended || !foreground) stopSelf()
    } else if (!foreground && !enterForeground()) {
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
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
    // The notification is how the call is ended without the app; never hold the microphone unseen.
    val visible = manager.areNotificationsEnabled() && manager.getNotificationChannel(CHANNEL_ID).importance != NotificationManager.IMPORTANCE_NONE
    if (!visible) return false
    return try {
      startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      foreground = true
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
      ).setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setLocalOnly(true)
      .build()

  internal companion object {
    const val ACTION_END_TALK = "ai.openclaw.wear.action.END_TALK"
    const val ACTION_OPEN_TALK = "ai.openclaw.wear.action.OPEN_TALK"
    const val CHANNEL_ID = "openclaw_wear_live"
    const val NOTIFICATION_ID = 7302
  }
}
