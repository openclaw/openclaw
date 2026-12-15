package ai.openclaw.app

import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.RemoteException
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.SpeechRecognizer

internal const val assistantGestureLaunchAlias = "ai.openclaw.app.AssistantGestureLaunch"

internal fun assistantInteractionLaunchIntent(
  context: Context,
  showFlags: Int,
): Intent {
  val systemGesture = showFlags and VoiceInteractionSession.SHOW_SOURCE_ASSIST_GESTURE != 0
  val target =
    if (systemGesture) {
      ComponentName(context, assistantGestureLaunchAlias)
    } else {
      ComponentName(context, MainActivity::class.java)
    }
  return Intent(Intent.ACTION_ASSIST).setComponent(target).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
}

internal fun isAssistantInteractionServiceActive(context: Context): Boolean = VoiceInteractionService.isActiveService(context, ComponentName(context, AssistantInteractionService::class.java))

internal fun holdsAssistantRole(context: Context): Boolean = context.getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true

class AssistantInteractionService : VoiceInteractionService() {
  override fun onReady() {
    super.onReady()
    setDisabledShowContext(VoiceInteractionSession.SHOW_WITH_ASSIST or VoiceInteractionSession.SHOW_WITH_SCREENSHOT)
  }
}

class AssistantInteractionSessionService : VoiceInteractionSessionService() {
  override fun onNewSession(args: Bundle?): VoiceInteractionSession = AssistantInteractionSession(this)
}

internal class AssistantInteractionSession(
  context: Context,
) : VoiceInteractionSession(context) {
  override fun onCreate() {
    super.onCreate()
    setUiEnabled(false)
  }

  override fun onShow(
    args: Bundle?,
    showFlags: Int,
  ) {
    super.onShow(args, showFlags)
    context.startActivity(assistantInteractionLaunchIntent(context, showFlags))
    finish()
  }
}

class AssistantRecognitionService : RecognitionService() {
  override fun onStartListening(
    recognizerIntent: Intent?,
    listener: Callback,
  ) {
    try {
      listener.error(SpeechRecognizer.ERROR_CLIENT)
    } catch (_: RemoteException) {
    }
  }

  override fun onCancel(listener: Callback?) = Unit

  override fun onStopListening(listener: Callback?) = Unit
}
