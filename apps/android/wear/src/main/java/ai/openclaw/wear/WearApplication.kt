package ai.openclaw.wear

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

class WearApplication : Application() {
  internal val processScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  internal val proxyClient: WearProxyClient by lazy {
    WearProxyClient.create(context = this)
  }

  internal val gatewayRepository: WearGatewayRepository by lazy {
    WearGatewayRepository(proxyClient)
  }

  internal val notificationReplies by lazy { WearNotificationReplies(this) }

  internal val backgroundTalk by lazy { WearBackgroundTalk(this) }

  override fun onCreate() {
    super.onCreate()
    // Android clears alarms on reboot or force-stop. Resume expiry when the process starts again.
    processScope.launch { notificationReplies.expireAndSchedule() }
  }

  private val visibleActivities = AtomicInteger()

  internal fun onActivityStarted() {
    visibleActivities.incrementAndGet()
  }

  internal fun onActivityStopped() {
    visibleActivities.updateAndGet { current -> (current - 1).coerceAtLeast(0) }
  }

  internal fun isActivityVisible(): Boolean = visibleActivities.get() > 0
}
