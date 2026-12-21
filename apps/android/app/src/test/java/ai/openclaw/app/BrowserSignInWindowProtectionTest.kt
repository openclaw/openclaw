package ai.openclaw.app

import android.app.Activity
import android.view.Window
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BrowserSignInWindowProtectionTest {
  @Test fun ordinaryDebugBuildProtectsTheRealWindow() = withWindow { verify(debuggable = true, optIn = false, expectedProtected = true) }

  @Test fun releaseProtectsTheRealWindowEvenWithOptInRequested() {
    withWindow { verify(debuggable = false, optIn = false, expectedProtected = true) }
    withWindow { verify(debuggable = false, optIn = true, expectedProtected = true) }
  }

  @Test fun explicitDebugRecordingCanBeRestoredWithoutChangingData() =
    withWindow {
      addFlags(FLAG_SECURE)
      verify(debuggable = true, optIn = true, expectedProtected = false)
      verify(debuggable = true, optIn = false, expectedProtected = true)
    }

  private fun Window.verify(
    debuggable: Boolean,
    optIn: Boolean,
    expectedProtected: Boolean,
  ) {
    applyBrowserSignInWindowProtection(this, debuggable, optIn)
    assertEquals(expectedProtected, attributes.flags and FLAG_SECURE != 0)
  }

  private fun withWindow(block: Window.() -> Unit) {
    val controller = Robolectric.buildActivity(Activity::class.java).setup()
    try {
      block(controller.get().window)
    } finally {
      controller.pause().stop().destroy()
    }
  }
}
