package ai.openclaw.app.ui.chat

import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.net.Uri
import android.view.inspector.WindowInspector
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.test.swipe
import androidx.core.content.IntentCompat
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowContentResolver
import org.robolectric.shadows.ShadowViewRootImpl
import org.robolectric.util.ReflectionHelpers
import java.io.ByteArrayOutputStream
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatImagePreviewTest {
  @get:Rule val composeRule = createComposeRule()
  private val imageDecodeDispatcher = StandardTestDispatcher(TestCoroutineScheduler())

  @Test
  fun zoomButtonDoubleTapAndPinchShareOneZoomAndReopeningRefits() {
    openPhoto()
    composeRule.onNodeWithContentDescription("Zoom in").performClick()
    composeRule.onNodeWithContentDescription("Reset zoom").performClick()
    composeRule.onNode(isDialog()).performTouchInput { doubleClick(center) }
    composeRule.onNodeWithContentDescription("Reset zoom").performClick()
    composeRule.onNode(isDialog()).performTouchInput {
      pinch(center - Offset(40f, 0f), center - Offset(100f, 0f), center + Offset(40f, 0f), center + Offset(100f, 0f))
    }
    composeRule.onNodeWithContentDescription("Reset zoom").assertIsDisplayed()
    capture("zoomed")
    composeRule.onNodeWithContentDescription("Back").performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Sample image", useUnmergedTree = true).performTouchInput { click(center) }
    composeRule.onNodeWithContentDescription("Zoom in").assertIsDisplayed()
  }

  @Test
  fun albumCaptionThumbnailsRetryAndShareFollowTheVisiblePhoto() {
    val app = RuntimeEnvironment.getApplication()
    checkNotNull(ShadowContentResolver.getProvider(Uri.parse("content://${app.packageName}.fileprovider")))
    val photos = listOf("Roof", "Trees", "Sky").map { ChatPhoto(alt = it, fileName = "$it.png", artifactId = it) }
    val bytes = photos.associate { it.artifactId to pngFixture(it.alt.orEmpty()) }
    val unavailable = mutableSetOf("Sky")
    showPhotos(photos) { id -> if (id in unavailable) null else GatewayLoadedImage(checkNotNull(bytes[id]), "image/png") }
    unavailable.add("Trees")
    composeRule.onNodeWithContentDescription("Trees", useUnmergedTree = true).performTouchInput { click(center) }
    drainImageDecode()
    composeRule.onNodeWithText("2 of 3").assertIsDisplayed()
    composeRule.onNodeWithText("Trees").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Zoom in").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Share Trees.png").assertDoesNotExist()
    unavailable.remove("Trees")
    composeRule.onNodeWithText("Retry").performClick()
    drainImageDecode()
    composeRule.onNodeWithContentDescription("Share Trees.png").assertIsDisplayed()
    composeRule.onNodeWithText("Retry").assertDoesNotExist()
    capture("album")
    composeRule.onNode(isDialog()).performTouchInput { swipe(center + Offset(120f, 0f), center - Offset(140f, 0f)) }
    drainImageDecode()
    composeRule.onNodeWithText("3 of 3").assertIsDisplayed()
    composeRule.onNodeWithText("Couldn’t open this photo").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Share Sky.png").assertDoesNotExist()
    unavailable.remove("Sky")
    composeRule.onNodeWithText("Retry").performClick()
    drainImageDecode()
    composeRule.onNodeWithContentDescription("Share Sky.png").performClick()
    composeRule.waitUntil(5_000) {
      composeRule.waitForIdle()
      shadowOf(RuntimeEnvironment.getApplication()).peekNextStartedActivity() != null
    }
    val chooser = shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity
    val shared = checkNotNull(IntentCompat.getParcelableExtra(chooser, Intent.EXTRA_INTENT, Intent::class.java))
    val uri = checkNotNull(IntentCompat.getParcelableExtra(shared, Intent.EXTRA_STREAM, Uri::class.java))
    assertArrayEquals(
      bytes["Sky"],
      RuntimeEnvironment
        .getApplication()
        .contentResolver
        .openInputStream(uri)
        ?.use { it.readBytes() },
    )
  }

  @Test
  fun backgroundTapClosesButImageDragAndReturningBackgroundDragDoNot() {
    openPhoto()
    composeRule.onNode(isDialog()).performTouchInput {
      swipe(center, center + Offset(70f, 0f))
    }
    composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
    composeRule.onNode(isDialog()).performTouchInput {
      down(Offset(80f, 150f))
      moveTo(Offset(150f, 150f))
      moveTo(Offset(80f, 150f))
      up()
    }
    composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
    composeRule.onNode(isDialog()).performTouchInput { click(Offset(4f, 120f)) }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Sample image", useUnmergedTree = true).performTouchInput { click(center) }
    composeRule.onNodeWithContentDescription("Back").performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
  }

  @Test
  fun androidBackClosesWithoutDiscardingTheLoadedImage() {
    openPhoto()
    composeRule.runOnIdle {
      val owner = WindowInspector.getGlobalWindowViews().asReversed().firstNotNullOfOrNull { it.findViewTreeOnBackPressedDispatcherOwner() }
      checkNotNull(owner).onBackPressedDispatcher.onBackPressed()
    }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Sample image", useUnmergedTree = true).performTouchInput { click(center) }
    composeRule.onNodeWithContentDescription("Zoom in").assertIsDisplayed()
  }

  @Test
  fun viewportRotationRefitsWhileKeepingTheOpening() {
    openPhoto()
    composeRule.onNodeWithContentDescription("Zoom in").performClick()
    composeRule.runOnIdle {
      RuntimeEnvironment.setQualifiers("en-rUS-w800dp-h360dp-land-mdpi")
      WindowInspector.getGlobalWindowViews().forEach { view ->
        val root = ReflectionHelpers.callInstanceMethod<Any>(view, "getViewRootImpl")
        Shadow.extract<ShadowViewRootImpl>(root).callDispatchResized()
      }
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Zoom in").assertIsDisplayed()
    capture("landscape")
  }

  @Test
  fun savedOpeningRestoresFittedWithoutStaleGestureOffsets() {
    val restoration = StateRestorationTester(composeRule)
    openPhoto(restoration)
    composeRule.onNodeWithContentDescription("Zoom in").performClick()
    composeRule.onNodeWithContentDescription("Reset zoom").assertIsDisplayed()
    restoration.emulateSavedInstanceStateRestore()
    drainImageDecode()
    composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Zoom in").assertIsDisplayed()
  }

  @Test
  fun draftPhotoDoesNotFlashFallbackIconWhileBase64Decodes() {
    val encoded = android.util.Base64.encodeToString(pngFixture("DRAFT"), android.util.Base64.NO_WRAP)
    val previewBitmap = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }.asImageBitmap()
    val items =
      mutableStateOf(
        listOf(
          PendingAttachment(
            id = "draft-1",
            fileName = "photo.png",
            mimeType = "image/png",
            base64 = "",
            preparation = AttachmentPreparation.Preparing,
            previewUri = "content://picker/photo.png",
          ),
        ),
      )
    composeRule.setContent {
      CompositionLocalProvider(LocalChatImageDecodeDispatcher provides imageDecodeDispatcher) {
        ClawDesignTheme { ChatDraftAttachments(items.value, onRemove = {}, onRetry = {}, loadPreview = { _, _ -> previewBitmap }) }
      }
    }
    composeRule.waitForIdle()
    composeRule.runOnIdle {
      items.value = listOf(PendingAttachment(id = "draft-1", fileName = "photo.png", mimeType = "image/png", base64 = encoded))
    }
    composeRule.waitForIdle()
    val handoff = composeRule.onNodeWithContentDescription("View photo.png").captureToImage().asAndroidBitmap()
    val pixel = handoff.getPixel(handoff.width / 2, handoff.height / 2)
    assertTrue(Color.red(pixel) > 200 && Color.green(pixel) < 40)
  }

  private fun openPhoto(restoration: StateRestorationTester? = null) {
    val bytes = pngFixture("IMAGE FIXTURE")
    showPhotos(listOf(ChatPhoto(alt = "Sample image", artifactId = "fixture-image")), restoration) { GatewayLoadedImage(bytes, "image/png") }
    composeRule.onNodeWithContentDescription("Sample image", useUnmergedTree = true).performTouchInput { click(center) }
    drainImageDecode()
    composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
  }

  private fun showPhotos(
    photos: List<ChatPhoto>,
    restoration: StateRestorationTester? = null,
    loadImage: suspend (String) -> GatewayLoadedImage?,
  ) {
    val content: @androidx.compose.runtime.Composable () -> Unit = {
      val context = LocalContext.current
      SideEffect {
        // Match MainActivity: production handles viewport configuration changes in place.
        val manager = context.packageManager
        val info = manager.getActivityInfo(ComponentName(context, context.javaClass), 0)
        info.configChanges = ActivityInfo.CONFIG_ORIENTATION or ActivityInfo.CONFIG_SCREEN_SIZE or ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE or ActivityInfo.CONFIG_SCREEN_LAYOUT
        shadowOf(manager).addOrUpdateActivity(info)
      }
      CompositionLocalProvider(LocalChatImageDecodeDispatcher provides imageDecodeDispatcher) {
        ClawDesignTheme {
          Box(Modifier.fillMaxSize()) {
            ChatPhotoGroup(photos, user = true, resolverReady = true, inboundMediaBasePath = null, loadImage = loadImage)
          }
        }
      }
    }
    if (restoration == null) composeRule.setContent(content) else restoration.setContent(content)
    drainImageDecode()
  }

  private fun pngFixture(label: String): ByteArray {
    val bitmap = Bitmap.createBitmap(480, 320, Bitmap.Config.ARGB_8888)
    Canvas(bitmap).apply {
      drawColor(Color.rgb(24, 48, 64))
      val paint = Paint().apply { color = Color.rgb(244, 160, 60) }
      drawRect(24f, 24f, 456f, 296f, paint)
      paint.color = Color.WHITE
      paint.textSize = 28f
      drawText(label, 136f, 170f, paint)
    }
    return ByteArrayOutputStream().use { output ->
      assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
      bitmap.recycle()
      output.toByteArray()
    }
  }

  // Compose idleness does not include the decoder's background work. Drain it
  // separately so image readiness never depends on wall time.
  private fun drainImageDecode() {
    repeat(2) {
      composeRule.waitForIdle()
      imageDecodeDispatcher.scheduler.advanceUntilIdle()
    }
    composeRule.waitForIdle()
  }

  private fun capture(name: String) {
    val directory = System.getenv("OPENCLAW_IMAGE_PROOF_DIR") ?: return
    val file = File(directory, "$name.png")
    checkNotNull(file.parentFile).mkdirs()
    file.outputStream().use {
      assertTrue(
        composeRule
          .onNode(isDialog())
          .captureToImage()
          .asAndroidBitmap()
          .compress(Bitmap.CompressFormat.PNG, 100, it),
      )
    }
  }
}
