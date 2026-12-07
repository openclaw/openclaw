package ai.openclaw.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Stops Realtime Talk from another app without bringing OpenClaw to the foreground.
 *
 * Background apps cannot start activities, so a car integration needs a broadcast to hang up. It
 * goes through the same [ExternalTalkControl] as the activity actions: it does nothing unless the
 * user turned on "Allow other apps to control Talk", it also drops a start that still waits for the
 * chat screen, and it works while the phone is locked. It only reads an existing runtime: without
 * one there is no Talk to stop, and creating one here would start gateway work from a background
 * broadcast.
 */
class TalkControlReceiver : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent,
  ) {
    if (intent.action != actionStopTalk) return
    val app = context.applicationContext as? NodeApp ?: return
    app.externalTalkControl.handle(TalkLaunchCommand.Stop)
  }
}
