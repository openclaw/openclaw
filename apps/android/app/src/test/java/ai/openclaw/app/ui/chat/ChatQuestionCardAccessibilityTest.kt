package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.gateway.Question
import ai.openclaw.app.gateway.QuestionAnswers
import ai.openclaw.app.gateway.QuestionOption
import ai.openclaw.app.gateway.QuestionRecord
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class ChatQuestionCardAccessibilityTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun terminalCardKeepsTheQuestionAndAnswerOrExpiry() {
    val initial = questionPrompt(multiSelect = false, message = "Choose dinner")
    var prompt by mutableStateOf(
      initial.copy(
        answeredLocally = true,
        record = initial.record.copy(status = "answered", answers = QuestionAnswers(mapOf("meal" to listOf("Tacos")))),
      ),
    )
    composeRule.setContent {
      ClawDesignTheme {
        ChatQuestionCard(prompt = prompt, onDraftChanged = { _, _ -> }, onSubmit = { _, _ -> }, onSkip = {})
      }
    }
    val question = composeRule.onNodeWithText("What would you like for dinner?").assertIsDisplayed()
    val answer = composeRule.onNodeWithText("Tacos").assertIsDisplayed()
    assertTrue(question.fetchSemanticsNode().boundsInRoot.bottom <= answer.fetchSemanticsNode().boundsInRoot.top)

    composeRule.runOnIdle { prompt = initial.copy(record = initial.record.copy(status = "expired")) }
    composeRule.onNodeWithText("What would you like for dinner?").assertIsDisplayed()
    composeRule.onNodeWithText("Expired").assertIsDisplayed()
  }

  @Test
  fun terminalSecretQuestionDoesNotRevealTheAnswer() {
    val initial = questionPrompt(multiSelect = false, message = "Provide a secret")
    val secretQuestion =
      initial.record.questions
        .single()
        .copy(isSecret = true)
    val prompt =
      initial.copy(
        answeredLocally = true,
        record =
          initial.record.copy(
            status = "answered",
            questions = listOf(secretQuestion),
            answers = QuestionAnswers(mapOf("meal" to listOf("synthetic-secret"))),
          ),
      )
    composeRule.setContent {
      ClawDesignTheme {
        ChatQuestionCard(prompt = prompt, onDraftChanged = { _, _ -> }, onSubmit = { _, _ -> }, onSkip = {})
      }
    }
    composeRule.onNodeWithText("What would you like for dinner?").assertIsDisplayed()
    composeRule.onNodeWithText("Answered").assertIsDisplayed()
    composeRule.onNodeWithText("synthetic-secret").assertDoesNotExist()
  }

  @Test
  fun singleChoiceAnnouncesSelectionThroughChangesAndSubmission() {
    val message = "Confirm **dinner.pdf**.\n\n[Details](https://example.test) ![receipt](https://example.test/image)"
    var prompt by mutableStateOf(questionPrompt(multiSelect = false, message = message))
    var submitted: Map<String, List<String>>? = null
    composeRule.setContent {
      ClawDesignTheme {
        ChatQuestionCard(
          prompt = prompt,
          onDraftChanged = { _, update -> prompt = prompt.copy(draft = update(prompt.draft)) },
          onSubmit = { _, answers ->
            submitted = answers
            prompt = prompt.copy(submitting = true)
          },
          onSkip = {},
        )
      }
    }
    val context = composeRule.onNodeWithText("Confirm dinner.pdf.\n\nDetails receipt").assertIsDisplayed().assertHasNoClickAction()
    val rendered = context.fetchSemanticsNode().config[SemanticsProperties.Text].single()
    assertTrue(rendered.spanStyles.any { it.item.fontWeight == FontWeight.SemiBold && rendered.text.substring(it.start, it.end) == "dinner.pdf" })
    assertTrue(rendered.getLinkAnnotations(0, rendered.length).isEmpty())
    val field = composeRule.onNodeWithText("What would you like for dinner?")
    assertTrue(context.fetchSemanticsNode().boundsInRoot.bottom <= field.fetchSemanticsNode().boundsInRoot.top)
    val pizza = composeRule.onNode(hasText("Pizza") and hasClickAction())
    val tacos = composeRule.onNode(hasText("Tacos") and hasClickAction())
    val radio = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)
    pizza.assertIsEnabled()
    tacos.assertIsEnabled()
    pizza.assertIsSelected()
    tacos.assertIsNotSelected()
    pizza.assert(radio)
    tacos.assert(radio)

    tacos.performClick()
    composeRule.waitForIdle()
    pizza.assertIsNotSelected()
    tacos.assertIsSelected()
    tacos.performClick()
    composeRule.waitForIdle()
    tacos.assertIsNotSelected()
    composeRule.onNodeWithText("Submit").assertIsNotEnabled()

    pizza.performClick()
    composeRule.waitForIdle()
    pizza.assertIsSelected()
    composeRule.onNodeWithText("Submit").performClick()
    composeRule.waitForIdle()
    assertEquals(mapOf("meal" to listOf("meal:pizza")), submitted)
    pizza.assertIsNotEnabled()
    tacos.assertIsNotEnabled()
    pizza.assertIsSelected()
    tacos.assertIsNotSelected()
  }

  @Test
  fun multipleChoiceAnnouncesIndependentCheckedStatesThroughSubmission() {
    val questionText = "What would you like for dinner?"
    var prompt by mutableStateOf(questionPrompt(multiSelect = true, message = questionText))
    var submitted: Map<String, List<String>>? = null
    composeRule.setContent {
      ClawDesignTheme {
        ChatQuestionCard(
          prompt = prompt,
          onDraftChanged = { _, update -> prompt = prompt.copy(draft = update(prompt.draft)) },
          onSubmit = { _, answers ->
            submitted = answers
            prompt = prompt.copy(submitting = true)
          },
          onSkip = {},
        )
      }
    }
    composeRule.onNodeWithText(questionText).assertIsDisplayed() // Exactly one copy when field and message match.
    val pizza = composeRule.onNode(hasText("Pizza") and hasClickAction())
    val tacos = composeRule.onNode(hasText("Tacos") and hasClickAction())
    val checkbox = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Checkbox)
    pizza.assertIsEnabled()
    tacos.assertIsEnabled()
    pizza.assertIsOn()
    tacos.assertIsOff()
    pizza.assert(checkbox)
    tacos.assert(checkbox)

    tacos.performClick()
    composeRule.waitForIdle()
    pizza.assertIsOn()
    tacos.assertIsOn()
    pizza.performClick()
    composeRule.waitForIdle()
    pizza.assertIsOff()
    tacos.assertIsOn()
    pizza.performClick()
    composeRule.waitForIdle()
    pizza.assertIsOn()
    tacos.assertIsOn()

    composeRule.onNodeWithText("Submit").performClick()
    composeRule.waitForIdle()
    assertEquals(mapOf("meal" to listOf("meal:pizza", "Tacos")), submitted)
    pizza.assertIsNotEnabled()
    tacos.assertIsNotEnabled()
    pizza.assertIsOn()
    tacos.assertIsOn()
  }

  @Test
  fun boundedCardKeepsActionsVisibleWhileQuestionScrollsAcrossViewportChanges() {
    var viewport by mutableStateOf(DpSize(360.dp, 260.dp))
    var prompt by mutableStateOf(questionPrompt(multiSelect = false, message = "Long manual instructions. ".repeat(30)))
    var submitted: Map<String, List<String>>? = null
    var submitCount = 0
    composeRule.setContent {
      ClawDesignTheme {
        Box(Modifier.size(viewport).clipToBounds().testTag("question-viewport")) {
          ChatQuestionCard(
            prompt = prompt,
            onDraftChanged = { _, update -> prompt = prompt.copy(draft = update(prompt.draft)) },
            onSubmit = { _, answers ->
              submitted = answers
              submitCount++
            },
            onSkip = {},
            scrollBody = true,
          )
        }
      }
    }

    fun assertActionsInsideViewport() {
      val bounds = composeRule.onNodeWithTag("question-viewport").getUnclippedBoundsInRoot()
      for (label in listOf("Skip", "Submit")) {
        val action = composeRule.onNode(hasText(label) and hasClickAction()).assertIsDisplayed().assertIsEnabled()
        val button = action.getUnclippedBoundsInRoot()
        assertTrue(
          "The entire $label button remains visible: $button inside $bounds",
          button.top >= bounds.top && button.bottom <= bounds.bottom && button.left >= bounds.left && button.right <= bounds.right,
        )
      }
    }

    assertActionsInsideViewport()
    // These are the question viewports remaining beside/above the real phone IME.
    for (size in listOf(DpSize(360.dp, 128.dp), DpSize(220.dp, 156.dp))) {
      composeRule.runOnIdle { viewport = size }
      assertActionsInsideViewport()
    }
    composeRule.onNode(hasText("Tacos") and hasClickAction()).performScrollTo().performClick()
    assertActionsInsideViewport()
    assertEquals(0, submitCount)
    composeRule.onNode(hasText("Submit") and hasClickAction()).performClick()
    assertEquals(1, submitCount)
    assertEquals(mapOf("meal" to listOf("Tacos")), submitted)
  }

  private fun questionPrompt(
    multiSelect: Boolean,
    message: String,
  ): ChatQuestionPrompt {
    val question =
      Question(
        questionId = "meal",
        header = "Dinner",
        question = "What would you like for dinner?",
        options = listOf(QuestionOption("Pizza", value = "meal:pizza"), QuestionOption("Tacos")),
        multiSelect = multiSelect,
        defaultAnswers = listOf("meal:pizza"),
      )
    val now = System.currentTimeMillis()
    val record =
      QuestionRecord(
        id = "dinner-question",
        message = message,
        questions = listOf(question),
        agentId = "main",
        sessionKey = "agent:main:main",
        createdAtMs = now,
        expiresAtMs = now + 600_000,
        status = "pending",
      )
    return ChatQuestionPrompt(record)
  }
}
