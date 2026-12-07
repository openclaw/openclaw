package ai.openclaw.app

import android.content.ComponentName
import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.xmlpull.v1.XmlPullParser

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AssistantLaunchTest {
  @Test
  fun appActionsTargetInstalledPackageWithLiteralValues() {
    val application = RuntimeEnvironment.getApplication()
    var foundIntent = false
    application.resources.getXml(R.xml.shortcuts).use { parser ->
      while (parser.eventType != XmlPullParser.END_DOCUMENT) {
        if (parser.eventType == XmlPullParser.START_TAG && parser.name == "intent") {
          foundIntent = true
          val androidNamespace = "http://schemas.android.com/apk/res/android"
          assertEquals(
            "Google Play requires a literal targetPackage",
            0,
            parser.getAttributeResourceValue(androidNamespace, "targetPackage", 0),
          )
          assertEquals(application.packageName, parser.getAttributeValue(androidNamespace, "targetPackage"))
        }
        parser.next()
      }
    }
    assertTrue("Expected a packaged App Actions intent", foundIntent)
  }

  @Test
  fun parsesAssistGestureIntent() {
    val parsed = parseAssistantLaunchIntent(Intent(Intent.ACTION_ASSIST))

    requireNotNull(parsed)
    assertEquals("assist", parsed.source)
    assertNull(parsed.prompt)
    assertFalse(parsed.autoSend)
  }

  @Test
  fun parsesAppActionPrompt() {
    val parsed =
      parseAssistantLaunchIntent(
        Intent(actionAskOpenClaw).putExtra(extraAssistantPrompt, "  summarize my unread texts  "),
      )

    requireNotNull(parsed)
    assertEquals("app_action", parsed.source)
    assertEquals("summarize my unread texts", parsed.prompt)
    assertFalse(parsed.autoSend)
  }

  @Test
  fun ignoresUnrelatedIntents() {
    assertNull(parseAssistantLaunchIntent(Intent(Intent.ACTION_VIEW)))
  }

  @Test
  fun parsesTalkControlActions() {
    assertEquals(TalkLaunchCommand.Start, parseTalkLaunchIntent(Intent(actionStartTalk)))
    assertEquals(TalkLaunchCommand.Stop, parseTalkLaunchIntent(Intent(actionStopTalk)))
    assertEquals(TalkLaunchCommand.Toggle, parseTalkLaunchIntent(Intent(actionToggleTalk)))
    assertNull(parseTalkLaunchIntent(Intent(Intent.ACTION_ASSIST)))
    assertNull(parseTalkLaunchIntent(Intent()))
    assertNull(parseTalkLaunchIntent(null))
  }

  @Test
  fun talkControlActionsSentStraightToMainActivityMeanNothing() {
    // MainActivity is exported without a permission and only uses these two parsers for actions.
    val mainActivity = ComponentName("ai.openclaw.app", "ai.openclaw.app.MainActivity")

    for (action in listOf(actionStartTalk, actionStopTalk, actionToggleTalk)) {
      val intent = Intent(action).setComponent(mainActivity)
      assertNull(parseAssistantLaunchIntent(intent))
      assertNull(parseHomeDestinationIntent(intent))
    }
  }

  @Test
  fun ignoresTalkControlActionsReplayedFromRecents() {
    val replayed = Intent(actionStartTalk).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)

    assertNull(parseTalkLaunchIntent(replayed))
    assertEquals(TalkLaunchCommand.Start, parseTalkLaunchIntent(Intent(actionStartTalk).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)))
  }

  @Test
  fun externalTalkStartExpiresWhenChatDoesNotTakeItOverInTime() {
    assertTrue(isExternalTalkStartFresh(requestedAtMs = 1_000, nowMs = 1_000 + EXTERNAL_TALK_START_MAX_WAIT_MS))
    assertFalse(isExternalTalkStartFresh(requestedAtMs = 1_000, nowMs = 1_001 + EXTERNAL_TALK_START_MAX_WAIT_MS))
  }

  @Test
  fun externalTalkStartWaitsForTheGatewayAfterColdStart() {
    // Cold start: chat is composed while the Gateway connection is still being handed off.
    assertFalse(canTakeExternalTalkStart(pending = true, gatewayConnected = false, gatewayHandoffPending = true))
    assertFalse(canTakeExternalTalkStart(pending = true, gatewayConnected = false, gatewayHandoffPending = false))
    assertFalse(canTakeExternalTalkStart(pending = true, gatewayConnected = true, gatewayHandoffPending = true))
    assertTrue(canTakeExternalTalkStart(pending = true, gatewayConnected = true, gatewayHandoffPending = false))
    assertFalse(canTakeExternalTalkStart(pending = false, gatewayConnected = true, gatewayHandoffPending = false))
  }
}
