package ai.openclaw.app

import android.Manifest
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Process
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowRoleManager
import org.robolectric.shadows.ShadowVoiceInteractionService
import org.xmlpull.v1.XmlPullParser

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AssistantVoiceInteractionTest {
  private val app = RuntimeEnvironment.getApplication()

  @Test
  fun systemGestureSessionLaunchesTheTalkAliasAndFinishes() {
    val launched = showSession(VoiceInteractionSession.SHOW_SOURCE_ASSIST_GESTURE or VoiceInteractionSession.SHOW_WITH_ASSIST)

    assertEquals(Intent.ACTION_ASSIST, launched.action)
    assertEquals(ComponentName(app, assistantGestureLaunchAlias), launched.component)
    assertTrue(launched.flags and Intent.FLAG_ACTIVITY_NEW_TASK != 0)
    assertTrue(requireNotNull(parseAssistantLaunchIntent(launched)).startsTalk)
  }

  @Test
  fun sessionsShownByAppsOrOtherSourcesOnlyOpenChat() {
    val otherSources =
      listOf(
        0,
        VoiceInteractionSession.SHOW_SOURCE_APPLICATION,
        VoiceInteractionSession.SHOW_SOURCE_ACTIVITY,
        VoiceInteractionSession.SHOW_SOURCE_PUSH_TO_TALK,
        VoiceInteractionSession.SHOW_SOURCE_NOTIFICATION,
        VoiceInteractionSession.SHOW_SOURCE_AUTOMOTIVE_SYSTEM_UI,
        VoiceInteractionSession.SHOW_WITH_ASSIST or VoiceInteractionSession.SHOW_WITH_SCREENSHOT,
      )
    for (showFlags in otherSources) {
      val launched = showSession(showFlags)
      assertEquals(ComponentName(app, MainActivity::class.java), launched.component)
      assertFalse(requireNotNull(parseAssistantLaunchIntent(launched)).startsTalk)
    }
  }

  @Test
  fun interactionServiceIsBoundBySystemPermissionOnly() {
    val packageManager = app.packageManager
    val service =
      packageManager.getServiceInfo(
        ComponentName(app, AssistantInteractionService::class.java),
        PackageManager.GET_META_DATA,
      )
    assertEquals(Manifest.permission.BIND_VOICE_INTERACTION, service.permission)
    val metadata = requireNotNull(service.loadXmlMetaData(packageManager, VoiceInteractionService.SERVICE_META_DATA))
    val androidNamespace = "http://schemas.android.com/apk/res/android"
    metadata.use { parser ->
      while (parser.eventType != XmlPullParser.START_TAG) parser.next()
      assertEquals("voice-interaction-service", parser.name)
      assertEquals(AssistantInteractionSessionService::class.java.name, parser.getAttributeValue(androidNamespace, "sessionService"))
      assertEquals(AssistantRecognitionService::class.java.name, parser.getAttributeValue(androidNamespace, "recognitionService"))
      assertTrue(parser.getAttributeBooleanValue(androidNamespace, "supportsAssist", false))
    }
    val session = packageManager.getServiceInfo(ComponentName(app, AssistantInteractionSessionService::class.java), 0)
    assertFalse(session.exported)
    assertEquals(Manifest.permission.BIND_VOICE_INTERACTION, session.permission)
  }

  @Test
  fun recognitionStubIsNeverOfferedAsASpeechRecognizer() {
    val packageManager = app.packageManager
    assertFalse(packageManager.getServiceInfo(ComponentName(app, AssistantRecognitionService::class.java), 0).exported)
    val recognizers = packageManager.queryIntentServices(Intent(RecognitionService.SERVICE_INTERFACE).setPackage(app.packageName), 0)
    assertTrue(recognizers.isEmpty())
    assertFalse(SpeechRecognizer.isRecognitionAvailable(app))
  }

  @Test
  fun activeServiceCheckFollowsTheSelectedAssistant() {
    assertFalse(isAssistantInteractionServiceActive(app))
    ShadowVoiceInteractionService.setActiveService(ComponentName(app, AssistantInteractionService::class.java))
    assertTrue(isAssistantInteractionServiceActive(app))
    ShadowVoiceInteractionService.setActiveService(ComponentName("com.example.assistant", "com.example.assistant.Service"))
    assertFalse(isAssistantInteractionServiceActive(app))
  }

  @Test
  fun assistantRoleCheckReportsARoleHeldWithoutTheActiveService() {
    assertFalse(holdsAssistantRole(app))
    ShadowRoleManager.addRoleHolder(RoleManager.ROLE_ASSISTANT, app.packageName, Process.myUserHandle())
    assertTrue(holdsAssistantRole(app))
    assertFalse(isAssistantInteractionServiceActive(app))
  }

  private fun showSession(showFlags: Int): Intent {
    val session = AssistantInteractionSession(app)
    val shadow = shadowOf(session)
    shadow.create()
    session.onShow(null, showFlags)
    assertFalse(shadow.isUiEnabled)
    assertTrue(shadow.isFinishing)
    return requireNotNull(shadowOf(app).nextStartedActivity)
  }
}
