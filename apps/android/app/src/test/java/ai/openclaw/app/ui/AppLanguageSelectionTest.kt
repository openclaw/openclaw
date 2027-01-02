package ai.openclaw.app.ui

import ai.openclaw.app.AppLanguage
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.setAppLanguage
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import java.util.Locale
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class AppLanguageSelectionTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val models = ViewModelStore()
  private val mounted = mutableStateOf(true)
  private lateinit var app: NodeApp
  private lateinit var model: MainViewModel
  private lateinit var localeActivity: ActivityController<AppLanguageSelectionActivity>
  private var previousLanguage = AppLanguage.System

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    clearPlainPreferences()
    localeActivity = Robolectric.buildActivity(AppLanguageSelectionActivity::class.java).setup()
    previousLanguage = currentAppLanguage()
    NativeStringResources.install(app)
    setAppLanguage(AppLanguage.English)
    val storage = app.getSharedPreferences("language-selection-${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val prefs = SecurePrefs(app, storage)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("appearance", model)
  }

  @After
  fun tearDown() {
    try {
      composeRule.runOnIdle { mounted.value = false }
      models.clear()
    } finally {
      try {
        setAppLanguage(previousLanguage)
      } finally {
        localeActivity.destroy()
        clearPlainPreferences()
      }
    }
  }

  @Test
  fun languageChoicesExposeRadioSelectionWithinTheirOwnGroup() {
    showLanguages()
    assertEquals(AppLanguage.English, currentAppLanguage())
    val english = composeRule.onNode(hasText("English") and hasText("System").not())
    english.assertIsSelected()
    english.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
    val languageGroup = SemanticsMatcher.keyIsDefined(SemanticsProperties.SelectableGroup)
    english.assert(hasAnyAncestor(languageGroup))
    for (language in AppLanguage.entries.filterNot { it == AppLanguage.English }) {
      val row = composeRule.onNodeWithText(language.displayName)
      row.assertIsNotSelected()
      row.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
      row.assert(hasAnyAncestor(languageGroup))
    }
  }

  @Test
  fun changingLanguageMovesSelectionAndKeepsTheRealLocaleAction() {
    showLanguages()
    val english = composeRule.onNode(hasText(languageName(AppLanguage.English, Locale.ENGLISH)) and hasText("System").not())
    val german = composeRule.onNodeWithText("Deutsch")
    german.performScrollTo()
    german.performClick()
    composeRule.waitForIdle()
    assertEquals(AppLanguage.German, currentAppLanguage())
    german.assertIsSelected()
    english.assertIsNotSelected()

    english.performScrollTo()
    english.performClick()
    composeRule.waitForIdle()
    assertEquals(AppLanguage.English, currentAppLanguage())
    english.assertIsSelected()
    german.assertIsNotSelected()

    val system = composeRule.onNodeWithText("System")
    system.performScrollTo()
    system.performClick()
    composeRule.waitForIdle()
    assertEquals(AppLanguage.System, currentAppLanguage())
    system.assertIsSelected()
    english.assertIsNotSelected()
    german.assertIsNotSelected()
  }

  @Test
  fun searchFindsLanguagesByTranslatedOrNativeNameWithoutAccents() {
    showLanguages()
    val search = composeRule.onNode(hasSetTextAction())
    search.performTextInput("portugues")
    composeRule.onNodeWithText("Português (Brasil)").assertIsDisplayed()
    composeRule.onNodeWithText("Deutsch").assertDoesNotExist()
    search.performTextReplacement("arabic")
    composeRule.onNodeWithText("العربية").assertIsDisplayed()
    search.performTextReplacement("klingon")
    composeRule.onNodeWithText("No matching languages").assertIsDisplayed()
    composeRule.onNodeWithText("Clear search").performClick()
    composeRule.onNodeWithText("Deutsch").performScrollTo().assertIsDisplayed()
  }

  private fun clearPlainPreferences() {
    val preferences = app.getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
    val editor = preferences.edit()
    editor.clear()
    editor.commit()
  }

  private fun showLanguages() {
    composeRule.setContent {
      if (mounted.value) {
        ClawDesignTheme {
          SettingsDetailScreen(viewModel = model, route = SettingsRoute.Language, onBack = {})
        }
      }
    }
  }
}

private class AppLanguageSelectionActivity : AppCompatActivity()
