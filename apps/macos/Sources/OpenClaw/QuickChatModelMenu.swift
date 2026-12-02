import AppKit
import OpenClawChatUI

@MainActor
enum QuickChatModelMenu {
    static func make(model: QuickChatModel) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let selectedModelSelectionID = model.displayedModelSelectionID
        let modelHeader = NSMenuItem(
            title: String(localized: "Model"),
            action: nil,
            keyEquivalent: "")
        modelHeader.isEnabled = false
        menu.addItem(modelHeader)

        if model.canSelectDefaultModel {
            let defaultItem = quickChatMenuItem(
                title: String(localized: "Session default"),
                selected: model.selectedModelSelectionID == OpenClawChatViewModel.defaultModelSelectionID)
            { [weak model] in
                model?.selectModel(OpenClawChatViewModel.defaultModelSelectionID)
            }
            menu.addItem(defaultItem)
        }

        for section in model.modelPickerSections.providers {
            let providerItem = NSMenuItem(title: section.displayName, action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            submenu.autoenablesItems = false
            // The submenu is titled with the provider, so names drop its family word; VoiceOver keeps them whole.
            let names = ChatModelCompactName.names(section.models.map {
                (name: $0.name, modelID: $0.modelID, maker: section.id)
            })
            for (choice, name) in zip(section.models, names) {
                let detail = [
                    choice.capabilityDescription,
                    choice.available == false
                        ? choice.availabilityReason?.pickerDescription ?? String(localized: "Unavailable") : "",
                ]
                let title = { (name: String) in ([name] + detail).filter { !$0.isEmpty }.joined(separator: " — ") }
                let item = quickChatMenuItem(
                    title: title(name),
                    selected: selectedModelSelectionID == choice.selectionID)
                { [weak model] in
                    model?.selectModel(choice.selectionID)
                }
                item.isEnabled = choice.available != false
                item.setAccessibilityLabel(title(choice.name))
                submenu.addItem(item)
            }
            providerItem.submenu = submenu
            menu.addItem(providerItem)
        }

        return menu
    }
}
