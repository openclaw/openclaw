package ai.openclaw.app.ui

import ai.openclaw.app.ui.design.MascotMood
import ai.openclaw.app.ui.design.OpenClawMascot
import ai.openclaw.app.ui.design.TalkWaveform
import ai.openclaw.app.ui.design.TalkWaveformPhase
import android.os.Looper
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowView

@RunWith(RobolectricTestRunner::class)
class SystemAnimationsTest {
  // Keep ActivityController lifecycle coverage while synchronizing Compose snapshots and frames.
  @get:Rule
  val composeRule = createEmptyComposeRule()

  private val uri = Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)

  private fun idleMainLooper() = shadowOf(Looper.getMainLooper()).idle()

  @Test
  fun reflectsAnimatorDurationScaleChangesWhileComposed() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val resolver = RuntimeEnvironment.getApplication().contentResolver
    val originalScale = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    val observed = mutableListOf<Boolean>()
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)

    try {
      controller.get().setContent {
        val enabled = rememberSystemAnimationsEnabled()
        SideEffect { observed.add(enabled) }
      }
      composeRule.waitForIdle()
      assertEquals(true, observed.last())

      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
      resolver.notifyChange(uri, null)
      composeRule.waitForIdle()
      assertEquals(false, observed.last())

      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      resolver.notifyChange(uri, null)
      composeRule.waitForIdle()
      assertEquals(true, observed.last())
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
  }

  @Test
  fun initialCompositionRespectsDisabledAnimations() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val resolver = RuntimeEnvironment.getApplication().contentResolver
    val originalScale = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    val observed = mutableListOf<Boolean>()
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)

    try {
      controller.get().setContent {
        val enabled = rememberSystemAnimationsEnabled()
        SideEffect { observed.add(enabled) }
      }
      composeRule.waitForIdle()
      assertEquals(false, observed.first())
      assertEquals(false, observed.last())
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
  }

  @Test
  fun unregistersObserverOnDispose() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val resolver = RuntimeEnvironment.getApplication().contentResolver

    controller.get().setContent { rememberSystemAnimationsEnabled() }
    composeRule.waitForIdle()
    assertTrue(shadowOf(resolver).getContentObservers(uri).isNotEmpty())

    controller.pause().stop().destroy()
    idleMainLooper()
    assertTrue(shadowOf(resolver).getContentObservers(uri).isEmpty())
  }

  @Test
  @Config(sdk = [34])
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun idleMascotStopsDrawingAndWakesForMoodChanges() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java)
    val resolver = RuntimeEnvironment.getApplication().contentResolver
    val originalScale = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    val mood = mutableStateOf(MascotMood.Idle)
    var draws = 0
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    composeRule.mainClock.autoAdvance = false

    try {
      ShadowView.setUseRealDrawTraversals(true)
      controller.setup()
      controller.get().setContent {
        OpenClawMascot(
          mood = mood.value,
          modifier =
            Modifier.size(96.dp).drawWithContent {
              draws++
              drawContent()
            },
        )
      }
      composeRule.waitForIdle()
      composeRule.mainClock.advanceTimeBy(500)
      composeRule.waitForIdle()
      val greetingDraws = draws
      composeRule.mainClock.advanceTimeBy(500)
      composeRule.waitForIdle()
      assertTrue("The greeting should animate", draws > greetingDraws)

      composeRule.mainClock.advanceTimeBy(10_000)
      composeRule.waitForIdle()
      val restingDraws = draws
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.waitForIdle()
      assertEquals("The idle mascot should stop redrawing after its greeting", restingDraws, draws)

      composeRule.runOnIdle { mood.value = MascotMood.Working }
      composeRule.mainClock.advanceTimeBy(10_000)
      composeRule.waitForIdle()
      val workingDraws = draws
      composeRule.mainClock.advanceTimeBy(500)
      composeRule.waitForIdle()
      assertTrue("An active mood should keep animating", draws > workingDraws)
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
      ShadowView.setUseRealDrawTraversals(false)
      composeRule.mainClock.autoAdvance = true
      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
  }

  @Test
  fun mascotAndWaveformObserveTheReducedMotionSetting() {
    val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val resolver = RuntimeEnvironment.getApplication().contentResolver
    val originalScale = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)

    try {
      controller.get().setContent {
        OpenClawMascot()
        TalkWaveform(phase = TalkWaveformPhase.Idle)
      }
      composeRule.waitForIdle()

      assertEquals(2, shadowOf(resolver).getContentObservers(uri).size)
    } finally {
      controller.pause().stop().destroy()
      idleMainLooper()
      Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
  }
}
