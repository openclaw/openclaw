package ai.openclaw.wear

import android.content.Intent
import androidx.wear.protolayout.ActionBuilders
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WearLaunchIntentTest {
  @Test
  fun normalAndUnknownLaunchesStartOnChat() {
    assertEquals(WearLaunchTarget.Chat, parseWearLaunchTarget(Intent(Intent.ACTION_MAIN)))
    assertEquals(
      WearLaunchTarget.Chat,
      parseWearLaunchTarget(Intent().putExtra(extraWearLaunchTarget, "unknown")),
    )
  }

  @Test
  fun olderPhoneKeepsOriginalHomePages() {
    assertEquals(
      listOf(WearHomePage.Chat, WearHomePage.Voice, WearHomePage.Controls),
      wearHomePages(agentPulseSupported = false),
    )
  }

  @Test
  fun capablePhoneAppendsPulseWithoutChangingExistingHomePageOrdinals() {
    assertEquals(0, WearHomePage.Chat.ordinal)
    assertEquals(1, WearHomePage.Voice.ordinal)
    assertEquals(2, WearHomePage.Controls.ordinal)
    assertEquals(3, WearHomePage.Pulse.ordinal)
    assertEquals(
      listOf(WearHomePage.Chat, WearHomePage.Voice, WearHomePage.Controls, WearHomePage.Pulse),
      wearHomePages(agentPulseSupported = true),
    )
  }

  @Test
  fun tileTalkLaunchStartsOnVoice() {
    val target =
      parseWearLaunchTarget(
        Intent().putExtra(extraWearLaunchTarget, WearLaunchTarget.Voice.rawValue),
      )

    assertEquals(WearLaunchTarget.Voice, target)
    assertEquals(WearHomePage.Voice, target.initialPage)
  }

  @Test
  fun assistantLaunchStartsOnVoiceOnce() {
    for (action in listOf(Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND)) {
      val intent = Intent(action)

      assertEquals(WearLaunchTarget.Voice, WearLaunchState.initial(intent).initialTarget)
      assertEquals(WearLaunchTarget.Chat, WearLaunchState.initial(intent).initialTarget)
    }
  }

  @Test
  fun launchTargetsAreConsumedOnce() {
    val intent = Intent().putExtra(extraWearLaunchTarget, WearLaunchTarget.Voice.rawValue)

    val initial = WearLaunchState.initial(intent)

    assertEquals(WearLaunchTarget.Voice, initial.initialTarget)
    assertFalse(intent.hasExtra(extraWearLaunchTarget))
    assertEquals(WearLaunchTarget.Chat, WearLaunchState.initial(intent).initialTarget)
  }

  @Test
  fun warmLaunchesCreateUniquePagerRequestsForTalkOpenAndNotifications() {
    val initial = WearLaunchState.initial(Intent(Intent.ACTION_MAIN))
    val voice =
      initial.next(
        Intent().putExtra(extraWearLaunchTarget, WearLaunchTarget.Voice.rawValue),
      )
    val chat =
      voice.next(
        Intent().putExtra(extraWearLaunchTarget, WearLaunchTarget.Chat.rawValue),
      )
    val notification = chat.next(Intent())

    assertEquals(WearLaunchTarget.Chat, initial.initialTarget)
    assertEquals(WearNavigationRequest(1, WearLaunchTarget.Voice), voice.navigationRequest)
    assertEquals(WearNavigationRequest(2, WearLaunchTarget.Chat), chat.navigationRequest)
    assertEquals(WearNavigationRequest(3, WearLaunchTarget.Chat), notification.navigationRequest)
    assertSame(notification, notification.handled(requestId = 2))
    assertNull(notification.handled(requestId = 3).navigationRequest)
  }

  @Test
  fun coldDictateLaunchOpensVoiceAndRequestsDictationOnce() {
    val intent = Intent().putExtra(extraWearLaunchTarget, "dictate")

    val initial = WearLaunchState.initial(intent)

    assertEquals(WearLaunchTarget.Dictate, initial.initialTarget)
    assertEquals(WearHomePage.Voice, initial.initialTarget.initialPage)
    assertEquals(1, initial.dictationRequestId)
    assertNull(initial.dictationHandled(requestId = 1).dictationRequestId)
    // The extra is consumed, so recreating from the same intent cannot dictate again.
    assertNull(WearLaunchState.initial(intent).dictationRequestId)
  }

  @Test
  fun dictateLauncherEntryStartsDictationWithoutAnExtra() {
    val intent = launcherIntent(wearDictateLauncherClassName)

    val initial = WearLaunchState.initial(intent)

    assertEquals(WearLaunchTarget.Dictate, initial.initialTarget)
    assertEquals(WearHomePage.Voice, initial.initialTarget.initialPage)
    assertEquals(1, initial.dictationRequestId)
    // Consumed like the extra: the same intent cannot start dictation again.
    assertEquals(MainActivity::class.java.name, intent.component?.className)
    assertNull(WearLaunchState.initial(intent).dictationRequestId)

    val warm = WearLaunchState.initial(launcherIntent(MainActivity::class.java.name)).next(launcherIntent(wearDictateLauncherClassName))
    assertEquals(WearNavigationRequest(1, WearLaunchTarget.Dictate), warm.navigationRequest)
    assertEquals(1, warm.dictationRequestId)
  }

  @Test
  fun appIconLaunchStillStartsOnChat() {
    val initial = WearLaunchState.initial(launcherIntent(MainActivity::class.java.name))
    val warm = initial.next(launcherIntent(MainActivity::class.java.name))

    assertEquals(WearLaunchTarget.Chat, initial.initialTarget)
    assertNull(initial.dictationRequestId)
    assertEquals(WearNavigationRequest(1, WearLaunchTarget.Chat), warm.navigationRequest)
    assertNull(warm.dictationRequestId)
  }

  @Test
  fun recentsRelaunchKeepsVoiceWithoutDictating() {
    for (intent in listOf(
      launcherIntent(wearDictateLauncherClassName),
      Intent().putExtra(extraWearLaunchTarget, "dictate"),
    )) {
      val relaunch = WearLaunchState.initial(intent.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))

      assertEquals(WearHomePage.Voice, relaunch.initialTarget.initialPage)
      assertNull(relaunch.dictationRequestId)
    }
  }

  @Test
  fun launcherListsTheDictateEntryForButtonRemappers() {
    val context = RuntimeEnvironment.getApplication()
    val entries =
      context.packageManager
        .queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName), 0)
        .associateBy { it.activityInfo.name }

    assertEquals(setOf(MainActivity::class.java.name, wearDictateLauncherClassName), entries.keys)
    val dictate = checkNotNull(entries[wearDictateLauncherClassName])
    assertEquals(MainActivity::class.java.name, dictate.activityInfo.targetActivity)
    assertEquals("OpenClaw Dictate", dictate.loadLabel(context.packageManager).toString())
  }

  @Test
  fun restoredDictateLaunchKeepsVoiceWithoutDictating() {
    val restored = WearLaunchState.initial(Intent().putExtra(extraWearLaunchTarget, "dictate"), restored = true)

    assertEquals(WearHomePage.Voice, restored.initialTarget.initialPage)
    assertNull(restored.dictationRequestId)
  }

  @Test
  fun warmDictateLaunchRequestsDictationUntilHandledOrReplaced() {
    val initial = WearLaunchState.initial(Intent(Intent.ACTION_MAIN))
    val dictate = initial.next(Intent().putExtra(extraWearLaunchTarget, "dictate"))

    assertNull(initial.dictationRequestId)
    assertEquals(WearNavigationRequest(1, WearLaunchTarget.Dictate), dictate.navigationRequest)
    assertEquals(1, dictate.dictationRequestId)
    // Pager navigation and dictation settle independently.
    assertEquals(1, dictate.handled(requestId = 1).dictationRequestId)
    assertSame(dictate, dictate.dictationHandled(requestId = 0))
    assertNull(dictate.navigate(WearLaunchTarget.Chat).dictationRequestId)
    assertEquals(2, dictate.next(Intent().putExtra(extraWearLaunchTarget, "dictate")).dictationRequestId)
  }

  @Test
  fun launchDictationWaitsForAReadySessionAndYieldsToLiveTalk() {
    val session = WearSession("agent:main:main", "Main", null, false, "phone-a")
    val ready = WearUiState(loading = false, connected = true, phoneNodeId = "phone-a", selectedSession = session)

    assertEquals(true, launchDictationReadiness(ready, resumed = true))
    assertNull(launchDictationReadiness(ready, resumed = false))
    assertNull(launchDictationReadiness(WearUiState(), resumed = true))
    assertNull(launchDictationReadiness(ready.copy(connected = false), resumed = true))
    assertNull(launchDictationReadiness(ready.copy(selectedSession = null), resumed = true))
    assertNull(launchDictationReadiness(ready.copy(activeRunId = "run-1"), resumed = true))
    assertEquals(false, launchDictationReadiness(ready.copy(realtimeCapturing = true), resumed = true))
  }

  @Test
  fun activeRealtimeTalkKeepsWarmRoutesOnVoice() {
    assertEquals(
      WearHomePage.Voice,
      wearLaunchPage(WearLaunchTarget.Chat, realtimeActive = true),
    )
    assertEquals(
      WearHomePage.Voice,
      wearLaunchPage(WearLaunchTarget.Voice, realtimeActive = true),
    )
    assertEquals(
      WearHomePage.Chat,
      wearLaunchPage(WearLaunchTarget.Chat, realtimeActive = false),
    )
  }

  @Test
  fun warmDebugLaunchesRecreateForScreenshotEntrySwitchAndExit() {
    val voiceScreenshotIntent =
      Intent(Intent.ACTION_MAIN)
        .putExtra(extraWearScreenshotMode, true)
        .putExtra(extraWearScreenshotScene, WearScreenshotScene.Voice.rawValue)
    val controlsScreenshotIntent =
      Intent(Intent.ACTION_MAIN)
        .putExtra(extraWearScreenshotMode, true)
        .putExtra(extraWearScreenshotScene, WearScreenshotScene.Controls.rawValue)
    val normalIntent = Intent(Intent.ACTION_MAIN)

    assertEquals(
      true,
      shouldRecreateForScreenshotMode(null, voiceScreenshotIntent, screenshotModeEnabled = true),
    )
    assertEquals(
      true,
      shouldRecreateForScreenshotMode(
        WearScreenshotScene.Voice,
        controlsScreenshotIntent,
        screenshotModeEnabled = true,
      ),
    )
    assertEquals(
      true,
      shouldRecreateForScreenshotMode(
        WearScreenshotScene.Controls,
        normalIntent,
        screenshotModeEnabled = true,
      ),
    )
    assertEquals(
      false,
      shouldRecreateForScreenshotMode(
        null,
        Intent(Intent.ACTION_MAIN)
          .putExtra(extraWearLaunchTarget, WearLaunchTarget.Voice.rawValue),
        screenshotModeEnabled = true,
      ),
    )
  }

  @Test
  fun releaseLaunchDoesNotRecreateForScreenshotExtras() {
    val screenshotIntent =
      Intent(Intent.ACTION_MAIN)
        .putExtra(extraWearScreenshotMode, true)
        .putExtra(extraWearScreenshotScene, WearScreenshotScene.Voice.rawValue)

    assertEquals(
      false,
      shouldRecreateForScreenshotMode(null, screenshotIntent, screenshotModeEnabled = false),
    )
  }

  @Test
  fun tileActionsTargetMainActivityWithTheirRequestedPage() {
    val context = RuntimeEnvironment.getApplication()

    WearLaunchTarget.entries.forEach { target ->
      val activity = wearLaunchAction(context, target).androidActivity
      val pageExtra =
        activity?.keyToExtraMapping?.get(extraWearLaunchTarget)
          as? ActionBuilders.AndroidStringExtra

      assertEquals(context.packageName, activity?.packageName)
      assertEquals(MainActivity::class.java.name, activity?.className)
      assertEquals(target.rawValue, pageExtra?.value)
    }
  }

  private fun launcherIntent(className: String): Intent {
    val context = RuntimeEnvironment.getApplication()
    return Intent(Intent.ACTION_MAIN)
      .addCategory(Intent.CATEGORY_LAUNCHER)
      .setClassName(context.packageName, className)
  }
}
