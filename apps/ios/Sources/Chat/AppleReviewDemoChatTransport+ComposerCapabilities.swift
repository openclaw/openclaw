import Foundation
import OpenClawChatUI

extension LocalFixtureChatTransport {
    var supportsComposerCapabilities: Bool {
        true
    }

    func loadComposerCapabilityCatalog(
        sessionKey _: String,
        agentID _: String?,
        isLocalDraft _: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("--openclaw-add-slow-catalog") { try? await Task.sleep(for: .seconds(12)) }
        if args.contains("--openclaw-add-empty-catalog") {
            return OpenClawChatComposerCapabilityCatalog(
                sessionSettingsAvailable: true, skillsAvailable: true, connectorsAvailable: true)
        }
        return OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: true,
            modelMutationAvailable: ScreenshotFixtureMode.modelSignInScenario != "read-only",
            effortMutationAvailable: true,
            verboseMutationAvailable: true,
            webSearchBaseEnabled: true,
            webSearchAvailable: true,
            skills: [
                OpenClawChatComposerSkill(
                    key: "autoreview",
                    name: "Auto Review",
                    description: "Review a change before it lands.",
                    baseEnabled: true,
                    missingDependencies: false,
                    blocked: false),
                OpenClawChatComposerSkill(
                    key: "release",
                    name: "Release OpenClaw",
                    description: "Cut, check, and publish a release.",
                    baseEnabled: true,
                    missingDependencies: false,
                    blocked: false),
                OpenClawChatComposerSkill(
                    key: "disabled-fixture",
                    name: "Disabled Skill",
                    baseEnabled: false,
                    missingDependencies: false,
                    blocked: false),
            ],
            connectors: [
                OpenClawChatComposerConnector(
                    name: "GitHub",
                    baseEnabled: true,
                    tools: [
                        OpenClawChatComposerTool(
                            name: "search_code",
                            label: "Search code",
                            description: "Find code across the repositories you can read."),
                        OpenClawChatComposerTool(
                            name: "create_issue",
                            label: "Create issue",
                            description: "Open an issue with a title and a body."),
                    ],
                    status: .toolsListed),
                OpenClawChatComposerConnector(
                    name: "Linear",
                    baseEnabled: true,
                    tools: [
                        OpenClawChatComposerTool(name: "search_issues", label: "Search issues"),
                    ],
                    status: .toolsListed),
            ],
            skillsAvailable: true,
            connectorsAvailable: true,
            toolAccessAvailable: true,
            permissionMutationAvailable: true,
            toolOverrideMutationAvailable: true,
            canSelectFullPermission: true)
    }
}
