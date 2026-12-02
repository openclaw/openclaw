package ai.openclaw.wear

import android.app.Activity
import org.robolectric.Shadows.shadowOf
import java.util.concurrent.TimeUnit

internal fun awaitWearInputLaunch(
  activity: Activity,
  expectedAction: String,
  idle: () -> Unit,
) {
  val launcher = shadowOf(activity)
  val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
  // Dictate's preview uses a real coroutine delay, independent of Robolectric's main clock.
  while (launcher.peekNextStartedActivityForResult()?.intent?.action != expectedAction) {
    check(System.nanoTime() < deadline) { "The watch did not launch $expectedAction" }
    Thread.sleep(10)
    idle()
  }
}
