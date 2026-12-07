package ai.openclaw.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * Entry point for Talk control by other apps (START_TALK, STOP_TALK, TOGGLE_TALK). The manifest
 * exports it with the Talk control permission, so Android only delivers intents from apps the user
 * granted that permission to.
 *
 * It has no UI and no task affinity: it decides, forwards an accepted start to [MainActivity], and
 * finishes. A request that is ignored (setting off, phone locked) or that only stops Talk therefore
 * never brings OpenClaw to the front. [MainActivity] is exported without a permission and does not
 * know the talk actions. The intent it gets from here carries no action, so reopening OpenClaw from
 * Recents or restoring it after process death cannot replay a start.
 */
class TalkControlActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState == null) {
      val command = parseTalkLaunchIntent(intent)
      val app = application as? NodeApp
      if (command != null && app != null) {
        when (app.externalTalkControl.handle(command)) {
          // The start itself waits in ExternalTalkControl until the chat screen takes it over.
          ExternalTalkAction.Start, ExternalTalkAction.AlreadyActive -> startActivity(talkControlMainIntent(this))

          ExternalTalkAction.Stop, ExternalTalkAction.RejectedDisabled, ExternalTalkAction.RejectedLocked -> Unit
        }
      }
    }
    finish()
  }
}

/** Brings OpenClaw to the front for an accepted external Talk start; it says nothing about Talk. */
internal fun talkControlMainIntent(context: Context): Intent =
  Intent(context, MainActivity::class.java)
    .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
