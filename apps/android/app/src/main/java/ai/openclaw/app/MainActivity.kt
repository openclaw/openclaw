package ai.openclaw.app

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.OpenClawTheme
import ai.openclaw.app.ui.RootScreen
import ai.openclaw.app.ui.chat.PreviousChatReader
import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : AppCompatActivity() {
  private val viewModel: MainViewModel by viewModels()
  private val permissionRequester: PermissionRequester
    get() = (application as NodeApp).permissionRequester
  private val notificationLaunchStore: ConversationNotificationLaunchStore
    get() = (application as NodeApp).conversationNotificationLaunchStore
  private var initializedViewModel: MainViewModel? = null
  private var foreground = false
  private val pendingIntentRouter = MainActivityPendingIntentRouter()
  private val runtimeUiStarter = MainActivityRuntimeUiStarter()
  private var screenshotScene: AndroidScreenshotScene? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    pendingIntentRouter.setInitialIntent(intent)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    permissionRequester.attach(this)
    if (BuildConfig.DEBUG) {
      screenshotScene = parseAndroidScreenshotModeIntent(intent)
      if (screenshotScene != null) hideScreenshotModeStatusBar()
    }

    val recreated = savedInstanceState != null
    setContent {
      val registry = LocalSaveableStateRegistry.current
      var activeViewModel by remember { mutableStateOf<MainViewModel?>(null) }
      var restoringChat by remember { mutableStateOf(false) }
      var lastChatGatewayId by rememberSaveable { mutableStateOf<String?>(null) }
      var lastChatSessionKey by rememberSaveable { mutableStateOf<String?>(null) }
      var lastChatOwnerAgentId by rememberSaveable { mutableStateOf<String?>(null) }

      LaunchedEffect(Unit) {
        withFrameNanos { }
        withContext(Dispatchers.Default) {
          (application as NodeApp).prefs
        }
        val readyViewModel = viewModel
        screenshotScene?.let(readyViewModel::enterScreenshotFixtureMode)
        val restoredGatewayId = lastChatGatewayId
        val restoredSessionKey = lastChatSessionKey
        activeViewModel = readyViewModel
        if (restoredGatewayId != null && restoredSessionKey != null) {
          restoringChat = true
          readyViewModel.restoreChatSession(restoredGatewayId, restoredSessionKey, lastChatOwnerAgentId)
          restoringChat = false
        } else if (recreated && restoredSessionKey == null && registry != null) {
          PreviousChatReader.read(registry)?.let { previous ->
            restoringChat = true
            readyViewModel.restorePreviousChatReader(previous) { pendingIntentRouter.hasExplicitDestination(notificationLaunchStore) }
            restoringChat = false
          }
        }
        activateViewModel(readyViewModel)
      }

      val currentViewModel = activeViewModel
      if (currentViewModel == null) {
        OpenClawTheme {
          StartupSurface()
        }
      } else {
        val appearanceThemeMode by currentViewModel.appearanceThemeMode.collectAsState()
        val appearanceTextScale by currentViewModel.appearanceTextScale.collectAsState()
        val chatGatewayId by currentViewModel.activeGatewayStableId.collectAsState()
        val chatSessionKey by currentViewModel.chatSessionKey.collectAsState()
        val chatOwnerAgentId by currentViewModel.chatSessionOwnerAgentId.collectAsState()
        LaunchedEffect(restoringChat, chatGatewayId, chatSessionKey, chatOwnerAgentId) {
          if (restoringChat) return@LaunchedEffect
          lastChatGatewayId = chatGatewayId
          lastChatSessionKey = chatSessionKey
          lastChatOwnerAgentId = chatOwnerAgentId
        }
        OpenClawTheme(themeMode = appearanceThemeMode, textScale = appearanceTextScale) {
          RootScreen(viewModel = currentViewModel, restoringChat = restoringChat)
        }
      }
    }
  }

  private fun hideScreenshotModeStatusBar() {
    WindowCompat
      .getInsetsController(window, window.decorView)
      .apply {
        systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        hide(WindowInsetsCompat.Type.statusBars())
      }
  }

  override fun onStart() {
    super.onStart()
    foreground = true
    initializedViewModel?.setForeground(true)
  }

  override fun onTopResumedActivityChanged(isTopResumedActivity: Boolean) {
    super.onTopResumedActivityChanged(isTopResumedActivity)
    // minSdk 31 guarantees this callback and lets multi-resume select the actually interactive task.
    updateTopResumedPermissionHost(
      isTopResumedActivity = isTopResumedActivity,
      activate = { permissionRequester.activate(this) },
      deactivate = { permissionRequester.deactivate(this) },
      refreshPermissionSurface = { initializedViewModel?.refreshNodePermissionSurface() },
    )
  }

  override fun onStop() {
    // Top-resumed ownership normally clears first; this also covers abnormal lifecycle ordering.
    permissionRequester.deactivate(this)
    foreground = false
    if (shouldNotifyRuntimeBackgrounded(isChangingConfigurations)) {
      initializedViewModel?.setForeground(false)
    }
    super.onStop()
  }

  override fun onDestroy() {
    permissionRequester.detach(this)
    super.onDestroy()
  }

  override fun onNewIntent(intent: android.content.Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    pendingIntentRouter.onNewIntent(intent) { routedIntent ->
      initializedViewModel?.let { handleLaunchIntent(viewModel = it, intent = routedIntent) }
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<String>,
    grantResults: IntArray,
  ) {
    // AppCompatActivity marks this callback @CallSuper; it preserves Fragment and ActivityResult dispatch.
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    permissionRequester.onRequestPermissionsResult(requestCode, permissions, grantResults)
    initializedViewModel?.refreshNodePermissionSurface()
  }

  /**
   * Wires MainViewModel only after Activity first draw and background prefs warm-up.
   */
  private fun activateViewModel(readyViewModel: MainViewModel) {
    if (initializedViewModel != null) return
    initializedViewModel = readyViewModel
    readyViewModel.setForeground(foreground)
    startViewModelCollectors(readyViewModel)
    if (!readyViewModel.claimInitialIntentRouting()) {
      pendingIntentRouter.discardInitialIntent()
    }
    pendingIntentRouter.activate { initialIntent ->
      handleLaunchIntent(viewModel = readyViewModel, intent = initialIntent)
    }
    readyViewModel.reportShareLaunchOverflow(pendingIntentRouter.takeShareOverflowCount())
  }

  /**
   * Starts lifecycle collectors after ViewModel construction so they cannot force early startup.
   */
  private fun startViewModelCollectors(readyViewModel: MainViewModel) {
    collectStarted(readyViewModel.preventSleep) { enabled ->
      if (enabled) {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }

    collectStarted(readyViewModel.runtimeInitialized) { ready ->
      runtimeUiStarter.onRuntimeInitialized(
        ready = ready,
        startRuntimeUi = screenshotScene == null,
        attachRuntimeUi = {
          // Runtime UI helpers need an Activity owner, so attach once after NodeRuntime is ready.
          readyViewModel.attachRuntimeUi(owner = this@MainActivity, permissionRequester = permissionRequester)
        },
        startNodeService = {
          NodeForegroundService.start(this@MainActivity)
        },
      )
    }

    collectStarted(readyViewModel.shareLaunchOverflowRevision) { revision ->
      if (revision == 0L) return@collectStarted
      repeat(readyViewModel.takeShareLaunchOverflowCount()) {
        Toast
          .makeText(
            this@MainActivity,
            nativeString("Too many shares are waiting to be added."),
            Toast.LENGTH_SHORT,
          ).show()
      }
    }
  }

  private fun <T> collectStarted(
    states: Flow<T>,
    onValue: suspend (T) -> Unit,
  ) {
    lifecycleScope.launch {
      repeatOnLifecycle(Lifecycle.State.STARTED) { states.collect(onValue) }
    }
  }

  private fun handleLaunchIntent(
    viewModel: MainViewModel,
    intent: Intent?,
  ) {
    if (intent?.isShareLaunchIntent() == true) {
      viewModel.handleShareLaunchIntent(intent)
      return
    }
    parseConversationNotificationLaunchIntent(
      intent = intent,
      takeTarget = notificationLaunchStore::take,
    )?.let { target ->
      viewModel.openConversationNotification(target)
      return
    }
    parseHomeDestinationIntent(intent)?.let { destination ->
      viewModel.requestHomeDestination(destination)
      return
    }
    val request = parseAssistantLaunchIntent(intent) ?: return
    viewModel.handleAssistantLaunch(request)
  }
}

/** Queues shares until ViewModel activation while retaining only the latest ordinary launch intent. */
internal class MainActivityPendingIntentRouter {
  private data class PendingLaunchIntent(
    val sequence: Long,
    val intent: Intent,
    val initial: Boolean,
  )

  private var activated = false
  private var sequence = 0L
  private val pendingShareIntents = ArrayDeque<PendingLaunchIntent>()
  private var pendingNonShareIntent: PendingLaunchIntent? = null
  private var shareOverflowCount = 0

  fun hasExplicitDestination(notifications: ConversationNotificationLaunchStore): Boolean {
    val intent = pendingNonShareIntent?.intent ?: return false
    return notifications.hasPendingTarget(intent) || parseHomeDestinationIntent(intent) != null || parseAssistantLaunchIntent(intent) != null
  }

  fun setInitialIntent(intent: Intent?) {
    if (!activated && intent != null) store(intent = intent, initial = true)
  }

  fun onNewIntent(
    intent: Intent,
    routeIntent: (Intent) -> Unit,
  ): Boolean {
    if (!activated) return store(intent = intent, initial = false)
    routeIntent(intent)
    return true
  }

  fun discardInitialIntent() {
    if (activated) return
    pendingShareIntents.removeAll { it.initial }
    if (pendingNonShareIntent?.initial == true) pendingNonShareIntent = null
  }

  fun activate(routeIntent: (Intent) -> Unit): Boolean {
    if (activated) return false
    activated = true
    (pendingShareIntents + listOfNotNull(pendingNonShareIntent))
      .sortedBy(PendingLaunchIntent::sequence)
      .forEach { pending -> routeIntent(pending.intent) }
    pendingShareIntents.clear()
    pendingNonShareIntent = null
    return true
  }

  fun takeShareOverflowCount(): Int =
    shareOverflowCount.also {
      shareOverflowCount = 0
    }

  private fun store(
    intent: Intent,
    initial: Boolean,
  ): Boolean {
    val pending = PendingLaunchIntent(sequence = sequence++, intent = intent, initial = initial)
    if (!intent.isShareLaunchIntent()) {
      pendingNonShareIntent = pending
      return true
    }
    if (pendingShareIntents.size >= MAX_PENDING_CHAT_SHARES) {
      shareOverflowCount += 1
      return false
    }
    pendingShareIntents.addLast(pending)
    return true
  }
}

private fun Intent.isShareLaunchIntent(): Boolean = action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE

/** Keeps launch intents one-shot across same-process Activity recreation, but not process death. */
internal class MainActivityInitialIntentGate {
  private var claimed = false

  fun claim(): Boolean {
    if (claimed) return false
    claimed = true
    return true
  }
}

internal fun shouldNotifyRuntimeBackgrounded(isChangingConfigurations: Boolean): Boolean = !isChangingConfigurations

internal fun updateTopResumedPermissionHost(
  isTopResumedActivity: Boolean,
  activate: () -> Unit,
  deactivate: () -> Unit,
  refreshPermissionSurface: () -> Unit,
) {
  if (isTopResumedActivity) {
    activate()
    refreshPermissionSurface()
  } else {
    deactivate()
  }
}

/** Preserves one-shot runtime UI startup while allowing screenshot fixtures to skip side effects. */
internal class MainActivityRuntimeUiStarter {
  private var completed = false

  fun onRuntimeInitialized(
    ready: Boolean,
    startRuntimeUi: Boolean,
    attachRuntimeUi: () -> Unit,
    startNodeService: () -> Unit,
  ) {
    if (!ready || completed) return
    if (startRuntimeUi) attachRuntimeUi()
    completed = true
    if (startRuntimeUi) startNodeService()
  }
}

@Composable
private fun StartupSurface() {
  Surface(
    modifier = Modifier.fillMaxSize(),
    color = Color.Black,
    contentColor = Color.White,
  ) {
    Box(
      modifier = Modifier.fillMaxSize(),
      contentAlignment = Alignment.Center,
    ) {
      Text(
        text = "OPENCLAW",
        fontSize = 22.sp,
        fontWeight = FontWeight.Medium,
      )
    }
  }
}
