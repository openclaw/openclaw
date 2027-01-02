import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct ControlUIAppearanceTests {
    @Test func `decodes the theme selection and typeface preferences`() throws {
        let theme = Data(#"""
        {"current":{"id":"user/ocean","mode":"system","scope":"profile","overrides":{}},
         "theme":{"id":"user/ocean","name":"Ocean"},"definition":{"name":"Ocean"}}
        """#.utf8)
        let preferences = Data(#"{"status":"ok","entries":{"ui.fontUi":"geist","ui.fontChat":"lora"}}"#.utf8)
        let selection = try #require(ControlUIAppearanceSelection.decode(theme: theme, preferences: preferences))
        #expect(selection.themeID == "user/ocean")
        #expect(selection.themeName == "Ocean")
        #expect(selection.fontUI == "geist")
        #expect(selection.fontChat == "lora")
        let definition = try #require(selection.definition)
        #expect(try (JSONSerialization.jsonObject(with: definition) as? [String: Any])?["name"] as? String == "Ocean")
    }

    @Test func `profile-less preferences leave typefaces to the theme`() throws {
        let theme = Data(#"{"current":{"id":"tide"}}"#.utf8)
        let preferences = Data(#"{"status":"no_durable_identity"}"#.utf8)
        let selection = try #require(ControlUIAppearanceSelection.decode(theme: theme, preferences: preferences))
        #expect(selection == ControlUIAppearanceSelection(themeID: "tide"))
        #expect(selection.appearance().typography.uiBody == OpenClawTypeface.ibmPlexSans.face)
        #expect(selection.appearance(useThemeFonts: false).typography == .native)
    }

    @Test func `disabling theme fonts keeps colors and explicit font choices`() {
        let selection = ControlUIAppearanceSelection(
            themeID: "dash", accent: "#445566", fontUI: "theme", fontChat: "lora")
        let appearance = selection.appearance(useThemeFonts: false)
        #expect(appearance.palette == selection.appearance().palette)
        #expect(appearance.typography.uiBody == .inter)
        #expect(appearance.typography.uiDisplay == .redHatDisplay)
        #expect(appearance.typography.chatBody == OpenClawTypeface.lora.face)
    }

    /// The Control UI's order: the person's accent, the Gateway's, then the theme's. Choosing a theme saves "theme".
    @Test(arguments: [
        (##"{"status":"ok","entries":{"ui.accent":"#445566"}}"##, "#445566"),
        (#"{"status":"ok","entries":{"ui.accent":"theme"}}"#, nil),
        (#"{"status":"ok","entries":{}}"#, "#123456"),
        (#"{"status":"no_durable_identity"}"#, "#123456"),
    ])
    func `accent precedence matches the Control UI`(preferences: String, accent: String?) {
        let current = ControlUIAppearanceSelection(themeID: "tide", accent: "#ffffff")
        let selection = ControlUIAppearanceSelection.decode(
            theme: nil, preferences: Data(preferences.utf8), gatewayAccent: "#123456", current: current)
        #expect(selection == ControlUIAppearanceSelection(themeID: "tide", accent: accent))
    }

    @Test func `rejects an unreadable theme result`() {
        #expect(ControlUIAppearanceSelection.decode(theme: Data("{}".utf8), preferences: nil) == nil)
    }

    @Test func `the selection survives a relaunch`() throws {
        let selection = ControlUIAppearanceSelection(themeID: "rose", definition: nil, fontUI: "system", fontChat: nil)
        let data = try JSONEncoder().encode(selection)
        #expect(try JSONDecoder().decode(ControlUIAppearanceSelection.self, from: data) == selection)
    }

    @Test(arguments: [
        ("ui.theme", true),
        ("ui.fontUi", true),
        ("ui.fontChat", true),
        ("ui.themeDefinition.ocean", true),
        ("ui.accent", true),
        ("ui.themeMode", false),
        ("ui.background", false),
    ])
    func `only theme and typeface preferences refresh the appearance`(key: String, affects: Bool) {
        #expect(ControlUIAppearanceSelection.affects(preferenceKey: key) == affects)
    }

    @MainActor @Test func `previewing another theme leaves the active appearance alone`() {
        let choices = AppearanceChoices()
        let current = choices.shown
        let id = current.themeID == "dash" ? "phosphor" : "dash"
        var theme = AppearanceChoices.Theme(id: id, name: id, isLoading: true)
        #expect(choices.sample(for: theme) == nil)
        theme.appearance = ControlUIAppearanceSelection(themeID: id).appearance()
        theme.isLoading = false
        #expect(choices.sample(for: theme)?.palette == OpenClawThemePalette.builtins[id])
        #expect(choices.shown == current)
    }

    @MainActor @Test func `tapping the theme in use saves nothing`() {
        let choices = AppearanceChoices()
        let theme = AppearanceChoices.Change.theme(choices.selection.themeID)
        choices.save(theme, to: NodeAppModel(audioAdmissionInitiallyAllowed: false))
        #expect(choices.status(of: theme) == .selected)
    }

    @MainActor @Test func `another Gateway drops a choice still being saved`() {
        ControlUIAppearance.shared.preview = ControlUIAppearanceSelection(themeID: "phosphor")
        ControlUIAppearance.shared.prepare(for: "another-gateway")
        #expect(ControlUIAppearance.shared.preview == nil)
    }
}
