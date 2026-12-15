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
  fun cancelledReplyOpensChatPickerOnColdAndWarmLaunch() {
    fun intent() = Intent().putExtra(extraWearLaunchTarget, WearLaunchTarget.ChooseChat.rawValue)

    assertEquals(WearLaunchTarget.ChooseChat, WearLaunchState.initial(intent()).navigationRequest?.target)
    assertEquals(WearLaunchTarget.ChooseChat, WearLaunchState().next(intent()).navigationRequest?.target)
    assertEquals(WearHomePage.Voice, wearLaunchPage(WearLaunchTarget.ChooseChat, realtimeActive = true))
    assertEquals(WearHomePage.Chat, wearLaunchPage(WearLaunchTarget.ChooseChat, realtimeActive = false))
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
}
