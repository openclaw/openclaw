package ai.openclaw.app

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.service.voice.VoiceInteractionSession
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

internal fun assistantGestureIntent(): Intent = assistantInteractionLaunchIntent(RuntimeEnvironment.getApplication(), VoiceInteractionSession.SHOW_SOURCE_ASSIST_GESTURE)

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
  fun systemAssistantGestureLaunchStartsTalk() {
    val parsed = parseAssistantLaunchIntent(assistantGestureIntent())

    requireNotNull(parsed)
    assertEquals("assistant_gesture", parsed.source)
    assertNull(parsed.prompt)
    assertFalse(parsed.autoSend)
    assertTrue(parsed.startsTalk)
  }

  @Test
  fun exportedAssistantActionsNeverStartTalk() {
    val app = RuntimeEnvironment.getApplication()
    val forgedExtras =
      Intent(Intent.ACTION_ASSIST)
        .setClass(app, MainActivity::class.java)
        .putExtra("source", "assistant_gesture")
        .putExtra("component", assistantGestureLaunchAlias)
    for (intent in listOf(Intent(Intent.ACTION_ASSIST), Intent(Intent.ACTION_VOICE_COMMAND), forgedExtras)) {
      val parsed = requireNotNull(parseAssistantLaunchIntent(intent))
      assertEquals("assist", parsed.source)
      assertNull(parsed.prompt)
      assertFalse(parsed.autoSend)
      assertFalse(parsed.startsTalk)
    }
  }

  @Test
  fun gestureLaunchReplayedFromRecentsOnlyOpensChat() {
    val replayed = assistantGestureIntent().addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
    assertFalse(requireNotNull(parseAssistantLaunchIntent(replayed)).startsTalk)
  }

  @Test
  fun onlyTheAppItselfCanReachTheGestureLaunchAlias() {
    val app = RuntimeEnvironment.getApplication()
    val alias = app.packageManager.getActivityInfo(ComponentName(app, assistantGestureLaunchAlias), 0)
    assertFalse(alias.exported)
    assertEquals(MainActivity::class.java.name, alias.targetActivity)
    val implicit = Intent(Intent.ACTION_ASSIST).addCategory(Intent.CATEGORY_DEFAULT).setPackage(app.packageName)
    assertEquals(
      listOf(MainActivity::class.java.name),
      app.packageManager.queryIntentActivities(implicit, PackageManager.MATCH_DEFAULT_ONLY).map { it.activityInfo.name },
    )
  }

  @Test
  fun assistantAndVoiceCommandResolveToTheSameExportedActivity() {
    val app = RuntimeEnvironment.getApplication()
    for (action in listOf(Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND)) {
      val intent = Intent(action).addCategory(Intent.CATEGORY_DEFAULT).setPackage(app.packageName)
      val resolved = requireNotNull(app.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY))
      assertEquals(MainActivity::class.java.name, resolved.activityInfo.name)
      assertTrue(resolved.activityInfo.exported)
    }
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
    assertFalse(parsed.startsTalk)
  }

  @Test
  fun assistWithPromptStagesDraftInsteadOfStartingTalk() {
    for (intent in listOf(Intent(Intent.ACTION_ASSIST), assistantGestureIntent())) {
      val parsed = requireNotNull(parseAssistantLaunchIntent(intent.putExtra(extraAssistantPrompt, "  hello  ")))
      assertEquals("hello", parsed.prompt)
      assertFalse(parsed.startsTalk)
      assertFalse(parsed.autoSend)
    }
  }

  @Test
  fun emptyAppActionIsNotASystemVoiceRequest() {
    val parsed = requireNotNull(parseAssistantLaunchIntent(Intent(actionAskOpenClaw).putExtra(extraAssistantPrompt, "  ")))
    assertNull(parsed.prompt)
    assertFalse(parsed.startsTalk)
  }

  @Test
  fun restoredVoiceLaunchKeepsItsOriginalExpiryAndRejectsClockRollback() {
    val expiry = 20_000L
    assertEquals(5_000L, remainingAssistantTalkStartWindow(expiry, nowMillis = 15_000L))
    assertEquals(0L, remainingAssistantTalkStartWindow(expiry, nowMillis = expiry))
    assertEquals(0L, remainingAssistantTalkStartWindow(expiry, nowMillis = expiry + 600_000L))
    assertEquals(0L, remainingAssistantTalkStartWindow(expiry, nowMillis = 0L))
  }

  @Test
  fun ignoresUnrelatedIntents() {
    assertNull(parseAssistantLaunchIntent(Intent(Intent.ACTION_VIEW)))
    assertNull(parseAssistantLaunchIntent(Intent(Intent.ACTION_MAIN)))
    assertNull(parseAssistantLaunchIntent(null))
  }
}
