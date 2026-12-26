package ai.openclaw.app.ui.chat

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.MainActivity
import ai.openclaw.app.NodeApp
import ai.openclaw.app.extraAndroidScreenshotMode
import ai.openclaw.app.extraAndroidScreenshotScene
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.gateway.QuestionAnswers
import ai.openclaw.app.gateway.QuestionOption
import ai.openclaw.app.gateway.QuestionRecord
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ChatQuestionSummaryNativeTest {
  @Test
  fun answeredQuestionRetainsItsTextInTheNativeChat() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val device = UiDevice.getInstance(instrumentation)
    context.startActivity(
      Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        .putExtra(extraAndroidScreenshotMode, true)
        .putExtra(extraAndroidScreenshotScene, "chat"),
    )
    assertNotNull(device.wait(Until.findObject(By.desc("Show Sidebar")), 15000))
    val runtime = checkNotNull((context.applicationContext as NodeApp).peekRuntime())
    val now = System.currentTimeMillis()
    val status = InstrumentationRegistry.getArguments().getString("proofStatus") ?: "answered"
    val record =
      QuestionRecord(
        id = "synthetic-terminal-question",
        message = "Choose a retention period.",
        questions =
          listOf(
            Question(
              questionId = "retention",
              header = "Daily copies",
              question = "How many daily backups should I keep?",
              options = listOf(QuestionOption("Keep all 90")),
            ),
          ),
        agentId = "main",
        sessionKey = AndroidScreenshotFixture.mainSessionKey,
        createdAtMs = now,
        expiresAtMs = now + 600_000,
        status = status,
        answers = QuestionAnswers(mapOf("retention" to listOf("Keep all 90"))),
      )
    runtime.chat.handleGatewayEvent("question.requested", Json.encodeToString(record))
    val outcome =
      when (status) {
        "expired" -> "Expired"
        "cancelled" -> "Skipped"
        else -> "Keep all 90"
      }
    assertTrue(device.wait(Until.hasObject(By.text(outcome)), 10000))
    val stage = InstrumentationRegistry.getArguments().getString("proofStage") ?: "after"
    val proofDirectory = checkNotNull(context.getExternalFilesDir(null))
    val suffix = if (status == "answered") "" else "-$status"
    assertTrue(device.takeScreenshot(File(proofDirectory, "question-summary-$stage$suffix.png")))
    assertTrue(device.hasObject(By.text("How many daily backups should I keep?")))
  }
}
