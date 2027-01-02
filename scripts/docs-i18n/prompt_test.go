package main

import (
	"strings"
	"testing"
)

var supportedPromptLocales = []string{
	"zh-CN", "zh-TW", "ja-JP", "es", "pt-BR", "ko", "de", "fr", "hi", "ar", "it", "vi", "nl", "fa", "ru", "tr", "uk", "id", "pl", "th", "sv",
}

func TestPrettyLanguageLabelCoversEverySupportedLocale(t *testing.T) {
	t.Parallel()

	for _, locale := range supportedPromptLocales {
		if got := prettyLanguageLabel(locale); got == locale {
			t.Errorf("prettyLanguageLabel(%q) = %q; expected a friendly label", locale, got)
		}
	}
	if got := prettyLanguageLabel(" HI "); got != "Hindi" {
		t.Fatalf("prettyLanguageLabel(HI) = %q, want Hindi", got)
	}
	if got := prettyLanguageLabel("RU"); got != "Russian" {
		t.Fatalf("prettyLanguageLabel(RU) = %q, want Russian", got)
	}
}

func TestTranslationPromptAssemblesSharedRulesAndSelectedLocaleOverlay(t *testing.T) {
	t.Parallel()

	for _, target := range supportedPromptLocales {
		t.Run(target, func(t *testing.T) {
			t.Parallel()

			prompt := translationPrompt("en", target)
			if documentationQualityRules == "" || !strings.Contains(prompt, documentationQualityRules) || strings.Contains(prompt, "%!") {
				t.Fatal("translation prompt is missing shared rules or has a formatting error")
			}
			overlay := localeRules[strings.ToLower(target)]
			if overlay == "" || !strings.Contains(prompt, overlay) {
				t.Fatal("translation prompt is missing the target locale overlay")
			}
		})
	}
}

func TestTranslationPromptIncludesProductNamesRecognizedByValidation(t *testing.T) {
	t.Parallel()

	rule := protectedProductNameRule()
	if !strings.Contains(translationPrompt("en", "zh-CN"), rule) {
		t.Fatal("translation prompt did not include the product name preservation rule")
	}
	for _, names := range [][]string{alwaysProtectedProductNames, contextualProtectedProductNames} {
		for _, name := range names {
			if !strings.Contains(rule, name) {
				t.Errorf("protected product name %q missing from translation prompt", name)
			}
		}
	}
}

func TestTranslationPromptPassesThroughUnknownLocaleWithoutOverlay(t *testing.T) {
	t.Parallel()

	const target = "x-test-locale"
	prompt := translationPrompt("en", target)
	var sourceBeforeTarget bool
	for line := range strings.Lines(prompt) {
		if _, rest, ok := strings.Cut(line, "English"); ok && strings.Contains(rest, target) {
			sourceBeforeTarget = true
			break
		}
	}
	if !sourceBeforeTarget {
		t.Fatal("translation prompt must put the source language before the target on the same line")
	}
	for locale, overlay := range localeRules {
		if overlay != "" && strings.Contains(prompt, overlay) {
			t.Errorf("translation prompt used the %q overlay for an unknown locale", locale)
		}
	}
}
