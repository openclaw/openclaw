package ai.openclaw.app

import android.content.Intent
import android.content.pm.PackageManager
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ShareTargetManifestTest {
  @Test
  fun zippedChatExportResolvesToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND, "application/zip"))
  }

  @Test
  fun plainTextTranscriptResolvesToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND, "text/plain"))
  }

  @Test
  fun multipleZippedChatExportsResolveToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND_MULTIPLE, "application/zip"))
  }

  @Test
  fun multipleTranscriptFilesDeclaredAsPlainTextResolveToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND_MULTIPLE, "text/plain"))
  }

  @Test
  fun multipleFilesDeclaredAsTextWildcardResolveToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND_MULTIPLE, "text/*"))
  }

  @Test
  fun multipleMixedFilesDeclaredAsAnyTypeResolveToMainActivity() {
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND_MULTIPLE, "*/*"))
  }

  @Test
  fun existingMediaAndDocumentSharesStillResolveToMainActivity() {
    for (action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) {
      for (type in listOf("image/jpeg", "audio/ogg", "video/mp4", "application/pdf", "text/csv", "text/markdown")) {
        assertTrue("$action $type", resolvesToMainActivity(action, type))
      }
    }
    assertTrue(resolvesToMainActivity(Intent.ACTION_SEND, "text/html"))
  }

  @Test
  fun unadmittedTypesStillDoNotResolveToMainActivity() {
    assertFalse(resolvesToMainActivity(Intent.ACTION_SEND, "application/octet-stream"))
    assertFalse(resolvesToMainActivity(Intent.ACTION_SEND, "application/json"))
    assertFalse(resolvesToMainActivity(Intent.ACTION_SEND_MULTIPLE, "application/octet-stream"))
  }

  private fun resolvesToMainActivity(
    action: String,
    type: String,
  ): Boolean {
    val intent = Intent(action).setType(type)
    val activities =
      RuntimeEnvironment
        .getApplication()
        .packageManager
        .queryIntentActivities(
          intent,
          PackageManager.ResolveInfoFlags.of((PackageManager.MATCH_ALL or PackageManager.MATCH_DEFAULT_ONLY).toLong()),
        )

    return activities.any { resolveInfo -> resolveInfo.activityInfo.name == MainActivity::class.java.name }
  }
}
