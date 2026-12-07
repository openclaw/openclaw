package ai.openclaw.app

import ai.openclaw.app.chat.ToolDisplayConfig
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.i18n.notifyNativeLocaleChanged
import ai.openclaw.app.wear.GoogleWearMessageSender
import ai.openclaw.app.wear.GoogleWearPeerResolver
import ai.openclaw.app.wear.WearProxyBridge
import ai.openclaw.app.wear.WearRealtimeChannelRegistry
import android.app.Application
import android.content.res.Configuration
import android.os.Handler
import android.os.Looper
import android.os.StrictMode
import android.os.SystemClock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Android Application singleton that owns process-wide secure prefs and lazy NodeRuntime startup.
 */
class NodeApp : Application() {
  val prefs: SecurePrefs by lazy { SecurePrefs(this) }

  internal val toolDisplayConfig: ToolDisplayConfig by lazy {
    assets.open("tool-display.json").bufferedReader().use { ToolDisplayConfig.parse(it.readText()) }
  }

  // System share senders can create overlapping Activity tasks; keep one bounded process queue.
  internal val chatShareDraftSeq = AtomicLong()
  internal val chatShareDraftQueue = ChatShareDraftQueue()
  internal val conversationNotificationLaunchStore = ConversationNotificationLaunchStore()

  // Talk control by other apps. Process-owned so the STOP_TALK broadcast and the Activity actions
  // share one pending start and one toggle guard; it never creates a runtime on its own.
  internal val externalTalkControl =
    ExternalTalkControl(
      controlEnabled = { prefs.talkExternalControlEnabled.value },
      deviceLocked = { isDeviceLockedForExternalTalk(this) },
      talkActive = { peekRuntime()?.isTalkRunningOrStarting() == true },
      startExternalTalk = { peekRuntime()?.startExternallyControlledTalk() },
      stopExternalTalk = { epoch -> peekRuntime()?.stopExternallyControlledTalk(epoch) },
      scheduleExpiry = { expire -> Handler(Looper.getMainLooper()).postDelayed({ expire() }, EXTERNAL_TALK_START_MAX_WAIT_MS + 1) },
      stopTalk = { peekRuntime()?.setTalkModeEnabled(false) },
      showDisabledHint = { showExternalTalkControlDisabledHint(this) },
      log = ::logExternalTalkControl,
      nowMs = SystemClock::elapsedRealtime,
    )
  internal val permissionRequester by lazy { PermissionRequester(this) }

  private val runtimeScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val runtimeLock = Any()
  private var runtimeInstance: NodeRuntime? = null
  private val nodeServiceControlLock = Any()

  private class NodeServiceIntent

  private val nodeServiceIntent = AtomicReference<NodeServiceIntent?>(NodeServiceIntent())
  internal val nodeServiceStartAllowed: Boolean get() = nodeServiceIntent.get() != null

  internal val wearProxyBridge: WearProxyBridge by lazy {
    WearProxyBridge(
      scope = runtimeScope,
      sender = GoogleWearMessageSender(this),
      peerResolver = GoogleWearPeerResolver(this),
      handleRequest = { sourceNodeId, request ->
        ensureBackgroundRuntime().handleWearProxyRequest(sourceNodeId, request)
      },
    )
  }

  internal val wearRealtimeChannels: WearRealtimeChannelRegistry by lazy {
    WearRealtimeChannelRegistry(this, runtimeScope)
  }

  /**
   * Returns the single NodeRuntime for this process, creating it on first use.
   */
  fun ensureRuntime(): NodeRuntime = ensureRuntime(initialForeground = true)

  /** Creates a cold-process runtime with foreground-only capabilities disabled before publication. */
  internal fun ensureBackgroundRuntime(): NodeRuntime = ensureRuntime(initialForeground = false)

  private fun ensureRuntime(initialForeground: Boolean): NodeRuntime =
    synchronized(runtimeLock) {
      runtimeInstance
        ?: NodeRuntime(this, prefs, initialForeground = initialForeground).also {
          runtimeInstance = it
          disconnectIfStopped(it)
        }
    }

  // Match Stop's service -> runtime lock order. Resolve the runtime before entering this monitor.
  internal fun beginQuickGatewayConnectionOperation(
    runtime: NodeRuntime,
    createIntent: () -> (() -> Boolean),
  ): NodeRuntime.GatewayConnectionOperation? = synchronized(nodeServiceControlLock) { runtime.beginQuickGatewayConnectionOperation(createIntent) }

  internal fun updateNodeServiceIntent(
    allowStart: Boolean,
    updateService: () -> Unit,
  ): () -> Boolean {
    val intent =
      synchronized(nodeServiceControlLock) {
        val intent = if (allowStart) nodeServiceIntent.get() ?: NodeServiceIntent() else null
        nodeServiceIntent.set(intent)
        if (!allowStart) runtimeScope.launch { peekRuntime()?.let(::disconnectIfStopped) }
        updateService()
        intent
      }
    return { intent != null && nodeServiceIntent.get() === intent }
  }

  private fun disconnectIfStopped(runtime: NodeRuntime) {
    synchronized(nodeServiceControlLock) {
      // Resume wins over cleanup waiting for construction. Read the singleton before
      // taking this lock; voice callbacks read only the atomic intent, never this lock.
      if (!nodeServiceStartAllowed) runtime.disconnect()
    }
  }

  internal fun ensureScreenshotFixtureRuntime(): NodeRuntime =
    synchronized(runtimeLock) {
      check(BuildConfig.DEBUG) { "Android screenshot fixtures require a debug build" }
      runtimeInstance?.also { runtime ->
        check(runtime.mode == NodeRuntimeMode.ScreenshotFixture) {
          "NodeRuntime already started in live mode"
        }
      } ?: NodeRuntime(this, prefs, NodeRuntimeMode.ScreenshotFixture).also { runtimeInstance = it }
    }

  /**
   * Reads the runtime without forcing startup, used by lifecycle probes and services.
   */
  fun peekRuntime(): NodeRuntime? = synchronized(runtimeLock) { runtimeInstance }

  internal fun launchRuntimeTask(block: suspend () -> Unit) {
    runtimeScope.launch { block() }
  }

  /** Clears pairing auth without racing lazy process-runtime construction. */
  suspend fun resetGatewaySetupAuth(stableId: String): Boolean {
    val runtime =
      synchronized(runtimeLock) {
        runtimeInstance
          ?: NodeRuntime.forGatewayAuthReset(this, prefs).also { runtimeInstance = it }
      }
    return runtime.resetGatewaySetupAuth(stableId)
  }

  override fun onCreate() {
    super.onCreate()
    NativeStringResources.install(this)
    if (BuildConfig.DEBUG) {
      StrictMode.setThreadPolicy(
        StrictMode.ThreadPolicy
          .Builder()
          .detectAll()
          .penaltyLog()
          .build(),
      )
      StrictMode.setVmPolicy(
        StrictMode.VmPolicy
          .Builder()
          .detectAll()
          .penaltyLog()
          .build(),
      )
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // The process runtime survives Activity recreation, so retained text needs an
    // explicit locale refresh signal.
    NativeStringResources.setConfigurationLocales(newConfig)
    notifyNativeLocaleChanged()
  }
}
