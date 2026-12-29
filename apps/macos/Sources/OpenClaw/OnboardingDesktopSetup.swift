import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct DesktopOnboardingTimeouts: Sendable {
    let status: Double
    let reconnect: Double
    let start: Double
    let next: Double
    let cancel: Double
    let cancelReconnect: Double

    init(_ policy: AnyCodable? = nil) {
        let values = policy?.value as? [String: AnyCodable]
        func milliseconds(_ key: String, _ fallback: Double) -> Double {
            guard let ms = values?[key]?.value as? Int, (1...2_147_000_000).contains(ms) else { return fallback }
            return Double(ms)
        }
        self.status = milliseconds("desktop.mac-onboarding-status", 5000)
        self.reconnect = milliseconds("desktop.mac-onboarding-reconnect", 5000)
        self.start = milliseconds("desktop.mac-onboarding-start", 1_200_000)
        self.next = milliseconds("desktop.mac-onboarding-next", 1_200_000)
        self.cancel = milliseconds("desktop.mac-onboarding-cancel", 10_000)
        self.cancelReconnect = milliseconds("desktop.mac-onboarding-cancel-reconnect", 5000)
    }
}

extension GatewayConnection {
    func desktopSetupTimeouts(on lease: ServerLease) async -> DesktopOnboardingTimeouts? {
        guard await self.supportsDesktopSetup(on: lease) else { return nil }
        return DesktopOnboardingTimeouts(self.lastSnapshot?.policy["desktopOnboardingTimeouts"])
    }

    func supportsDesktopSetup(on lease: ServerLease) async -> Bool {
        guard await self.isCurrentServerLease(lease), self.grantsScope("operator.admin"),
              let capabilities = self.lastSnapshot?.features["capabilities"]?.value as? [AnyCodable]
        else { return false }
        return capabilities.contains { ($0.value as? String) == "computer-desktop-setup-v1" }
    }
}

@MainActor
@Observable
final class OnboardingDesktopSetup {
    struct Desktop: Decodable {
        let hostName: String
        let platform: String
        let target: String
        let selection: String
        let approval: String
        let availability: String
        let actions: [String]
        let lastTest: TestResult?
        var pendingApplication: Bool?

        struct TestResult: Decodable {
            let outcome: String
        }

        var waitingForDesktop: Bool {
            self.selection == "on" &&
                (self.pendingApplication == true || (self.target == "none" && self.approval == "valid"))
        }

        var canOffer: Bool {
            self.platform == "darwin" && !self.hostName.isEmpty && self.selection == "unset" &&
                self.approval != "valid" && ["interactive", "none"].contains(self.target) &&
                self.actions.contains("setup")
        }
    }

    private struct Status: Decodable {
        let desktop: Desktop?
    }

    private struct Reply: Decodable {
        let sessionId: String?
        let done: Bool
        let status: String?
        let step: WizardStep?
        let desktopOutcome: String?
    }

    private let gateway: GatewayConnection
    private var lease: GatewayConnection.ServerLease
    private(set) var timeouts = DesktopOnboardingTimeouts()
    private var sessionID: String?
    private var terminalReceipt: String?
    private var turningOff = false
    private var savedGrant = false
    private var generation = 0
    private var closed = false
    private(set) var desktop: Desktop?
    private(set) var step: WizardStep?
    private(set) var busy = true
    private(set) var cancelling = false
    private(set) var introductoryNote = false
    private(set) var outcome: String?
    private(set) var operationFailed = false
    private(set) var finished = false

    init(gateway: GatewayConnection, lease: GatewayConnection.ServerLease) {
        self.gateway = gateway
        self.lease = lease
    }

    func begin() async -> Bool {
        guard let desktop = try? await self.readStatus(), desktop.canOffer, !self.closed,
              self.generation == 0, self.desktop == nil else { return false }
        self.desktop = desktop
        self.busy = false
        await self.start("setup")
        return true
    }

    private func readStatus() async throws -> Desktop? {
        guard !self.closed, let timeouts = await self.gateway.desktopSetupTimeouts(on: self.lease),
              !self.closed else { return nil }
        self.timeouts = timeouts
        let data = try await self.gateway.request(
            method: "computer.status",
            params: ["probe": AnyCodable(false), "includeDesktop": AnyCodable(true)],
            timeoutMs: timeouts.status,
            ifCurrentServerLease: self.lease)
        return try JSONDecoder().decode(Status.self, from: data).desktop
    }

    var offConfirmed: Bool {
        guard let desktop = self.desktop else { return false }
        return desktop.selection == "off" && desktop.target == "none" &&
            desktop.approval == "missing" && desktop.availability == "unavailable" && !desktop.actions.contains("off")
    }

    var canTurnOff: Bool {
        guard !self.closed, self.gateway.serverLeaseMatchesCurrentState(self.lease) else { return false }
        if self.outcome == "cleared" { return false }
        let offered = self.desktop?.actions.contains("off") == true
        if self.outcome == "off" { return self.desktop?.selection == "off" && offered }
        return self.savedGrant || offered
    }

    func start(_ action: String) async {
        let offered = action == "off" ? self.canTurnOff : self.desktop?.actions.contains(action) == true
        guard !self.closed, !self.busy, self.sessionID == nil, offered else { return }
        self.busy = true
        let attempt = self.generation
        let authorized = await self.gateway.supportsDesktopSetup(on: self.lease)
        guard !self.closed, attempt == self.generation else { return }
        guard authorized else {
            self.savedGrant = false
            self.desktop = nil
            self.outcome = "unknown"
            self.busy = false
            return
        }
        self.operationFailed = false
        self.terminalReceipt = nil
        self.outcome = nil
        self.introductoryNote = action == "setup"
        self.turningOff = action == "off"
        await self.run(
            method: "wizard.start",
            params: ["flow": AnyCodable("desktop"), "desktopAction": AnyCodable(action)])
    }

    func answer(_ step: WizardStep, value: AnyCodable? = nil) async {
        guard !self.closed, !self.busy, self.step?.id == step.id, let sessionID = self.sessionID else { return }
        self.introductoryNote = false
        var answer = ["stepId": AnyCodable(step.id)]
        answer["value"] = value
        await self.run(
            method: "wizard.next",
            params: ["sessionId": AnyCodable(sessionID), "answer": AnyCodable(answer)])
        if !self.operationFailed, self.outcome == "unchanged", anyCodableString(value) == "skip" {
            self.finished = true
        }
    }

    private func run(method: String, params: [String: AnyCodable]) async {
        let attempt = self.generation
        self.busy = true
        self.step = nil
        var method = method
        var params = params
        do {
            while !self.closed, self.generation == attempt {
                let data = try await self.gateway.request(
                    method: method,
                    params: params,
                    timeoutMs: method == "wizard.start" ? self.timeouts.start : self.timeouts.next,
                    ifCurrentServerLease: self.lease)
                let reply = try JSONDecoder().decode(Reply.self, from: data)
                guard !self.closed, self.generation == attempt else {
                    if method == "wizard.start", !reply.done, let id = reply.sessionId {
                        _ = await self.cancelSession(id)
                    }
                    return
                }
                if reply.done {
                    self.sessionID = nil
                    self.operationFailed = reply.status == "error"
                    self.turningOff = self.turningOff && self.operationFailed
                    self.terminalReceipt = reply.desktopOutcome
                    await self.reconcile()
                    return
                }
                guard let id = self.sessionID ?? reply.sessionId, !id.isEmpty else { throw CancellationError() }
                self.sessionID = id
                self.step = reply.step
                if let step = reply.step, wizardStepExecutor(step) != "gateway", wizardStepType(step) != "progress" {
                    self.introductoryNote = self.introductoryNote && wizardStepType(step) == "note"
                    self.busy = false
                    return
                }
                guard reply.step != nil || reply.status == "running" else { throw CancellationError() }
                method = "wizard.next"
                params = ["sessionId": AnyCodable(id)]
            }
        } catch {
            guard !self.closed, self.generation == attempt else { return }
            await self.cancel(failed: true)
        }
    }

    private func cancelSession(_ id: String) async -> String? {
        let result = await self.gateway.cancelWizardSessionWithReceipt(
            id, on: self.lease, timeoutMs: self.timeouts.cancel, reconnectTimeoutMs: self.timeouts.cancelReconnect)
        return result.desktopOutcome
    }

    func cancel() async {
        await self.cancel(failed: false)
    }

    private func cancel(failed: Bool) async {
        guard !self.closed, !self.cancelling else { return }
        self.operationFailed = failed
        self.turningOff = self.turningOff && failed
        self.cancelling = true
        defer { self.cancelling = false }
        self.generation += 1
        self.busy = true
        self.step = nil
        if let id = self.sessionID {
            self.sessionID = nil
            self.terminalReceipt = await self.cancelSession(id)
        }
        await self.reconcile()
    }

    var turnOffFailed: Bool {
        self.turningOff && self.operationFailed && self.outcome != "unknown" &&
            (self.terminalReceipt == nil || self.terminalReceipt == "unchanged") && self.outcome != "off"
    }

    var needsRefresh: Bool {
        self.outcome == "unknown" || (self.outcome == "off" && !self.offConfirmed) ||
            (self.outcome == "saved" && (self.terminalReceipt == "saved" || self.desktop?.waitingForDesktop == true)) ||
            self.turnOffFailed
    }

    func refresh() async {
        guard !self.closed, !self.busy, self.needsRefresh else { return }
        self.busy = true
        await self.reconcile(refreshing: true)
    }

    private func reconcile(refreshing: Bool = false) async {
        let attempt = self.generation
        if !self.closed, await !(self.gateway.isCurrentServerLease(self.lease)),
           let replacement = try? await self.gateway.acquireServerLease(
               ifSameRouteAs: self.lease, timeoutMs: self.timeouts.reconnect)
        {
            self.lease = replacement
        }
        let current = try? await self.readStatus()
        guard !self.closed, attempt == self.generation else { return }
        let authorized = await self.gateway.supportsDesktopSetup(on: self.lease)
        guard !self.closed, attempt == self.generation else { return }
        self.desktop = authorized ? current : nil
        self.step = nil
        self.busy = false
        guard authorized else {
            self.savedGrant = false
            self.outcome = "unknown"
            return
        }
        let verifiedOn = current?.selection == "on" && current?.approval == "valid"
        if refreshing, verifiedOn || self.offConfirmed {
            self.turningOff = false
            self.terminalReceipt = nil
            self.operationFailed = false
        }
        if self.terminalReceipt == "cleared" {
            self.savedGrant = false
            self.outcome = "cleared"
        } else if current?.selection == "off" || self.terminalReceipt == "off" {
            self.savedGrant = false
            self.outcome = "off"
        } else if self.terminalReceipt == "unknown" {
            self.outcome = "unknown"
        } else if self.savedGrant || self.terminalReceipt == "saved" || verifiedOn {
            self.savedGrant = true
            self.outcome = "saved"
            if current?.lastTest?.outcome == "failed" { self.operationFailed = true }
        } else {
            self.outcome = self.terminalReceipt ?? "unknown"
        }
    }

    var routeMatches: Bool {
        self.gateway.serverLeaseMatchesCurrentRoute(self.lease)
    }

    func close() {
        self.closed = true
        if let id = self.sessionID {
            self.sessionID = nil
            Task { _ = await self.cancelSession(id) }
        }
    }
}

struct OnboardingDesktopSetupView: View {
    let model: OnboardingDesktopSetup
    let complete: () -> Void

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 44))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)
            Text("Gateway computer control")
                .font(.largeTitle.weight(.semibold))
            if let desktop = self.model.desktop {
                Text(verbatim: desktop.hostName).font(.headline)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let step = self.model.step {
                        if let title = step.title { Text(verbatim: title).font(.headline) }
                        if let message = step.message { Text(verbatim: message).textSelection(.enabled) }
                        if !self.model.busy { self.controls(step) }
                    } else if let outcome = self.model.outcome {
                        self.result(outcome)
                    }
                    if self.model.busy { ProgressView().controlSize(.small) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(18)
                .background(OnboardingSurface(cornerRadius: 12))
            }
            Text("You can change this later in Settings → Gateway → Computer Control.")
                .font(.callout)
                .foregroundStyle(.secondary)
            if self.model.outcome != nil {
                Button("Continue", action: self.complete).keyboardShortcut(.defaultAction)
            } else if self.model.introductoryNote, !self.model.busy {
                Button("Skip for now") {
                    Task {
                        await self.model.cancel()
                        if self.model.outcome == "unchanged" { self.complete() }
                    }
                }
                .keyboardShortcut(.defaultAction)
            } else if self.model.desktop != nil || self.model.step != nil {
                Button("Cancel") { Task { await self.model.cancel() } }
                    .keyboardShortcut(.cancelAction)
                    .disabled(self.model.cancelling)
            }
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onChange(of: self.model.finished) { _, finished in
            if finished { self.complete() }
        }
    }

    @ViewBuilder
    private func controls(_ step: WizardStep) -> some View {
        switch wizardStepType(step) {
        case "note":
            Button("Continue") { Task { await self.model.answer(step) } }
        case "select":
            let choices = parseWizardOptions(step.options)
            if choices.contains(where: { anyCodableString($0.value) == "allow" }) {
                Text("Agents can see private content on this Mac, open apps, click and type from another device.")
                Text("Stay here to approve macOS prompts and watch the temporary test.")
            }
            ForEach(Array(choices.enumerated()), id: \.offset) { _, choice in
                Button(choice.label) { Task { await self.model.answer(step, value: choice.value) } }
                    .keyboardShortcut(anyCodableString(choice.value) == "skip" ? .defaultAction : nil)
                if let hint = choice.hint { Text(verbatim: hint).foregroundStyle(.secondary) }
            }
        case "confirm":
            HStack {
                Button("Not now") { Task { await self.model.answer(step, value: AnyCodable(false)) } }
                    .keyboardShortcut(.defaultAction)
                Button("Confirm") { Task { await self.model.answer(step, value: AnyCodable(true)) } }
            }
        default:
            Text("Finish computer setup in Settings → Gateway → Computer Control.")
        }
    }

    @ViewBuilder
    private func result(_ outcome: String) -> some View {
        if self.model.operationFailed, outcome != "unknown", outcome != "cleared",
           outcome != "off" || self.model.canTurnOff
        {
            Text("The Gateway couldn’t complete this operation.").font(.headline)
            if self.model.turnOffFailed {
                Text("Couldn’t turn off Gateway computer control. Refresh Computer Control and try again.")
            } else if outcome != "off" {
                Text("Try again or review access in Settings → Gateway → Computer Control.")
            }
        }
        switch outcome {
        case "cleared":
            Text("Local desktop approval cleared.").font(.headline)
            Text("Other desktop settings are unchanged.")
        case "saved":
            if !self.model.operationFailed {
                Text("Gateway computer access was saved.").font(.headline)
                if self.model.desktop?.lastTest?.outcome == "passed" {
                    Text("The desktop test passed.")
                } else {
                    Text("Desktop control has not been verified.")
                }
            }
            if let desktop = self.model.desktop, desktop.waitingForDesktop {
                if desktop.approval == "missing" {
                    Text("This Mac needs approval.")
                } else if desktop.approval != "valid" {
                    Text("Approval not verified.")
                }
                if desktop.target == "interactive" || self.model.operationFailed {
                    Text("Gateway computer access may still be enabled.")
                }
                Text("Wait for the Gateway to apply the change. If automatic reload is off, restart the Gateway.")
            } else if self.model.operationFailed {
                Text("Gateway computer access may still be enabled.")
            } else if let desktop = self.model.desktop, desktop.selection == "on", desktop.approval == "valid",
                      desktop.target == "interactive", desktop.availability != "unavailable",
                      desktop.lastTest?.outcome == "passed"
            {
                if desktop.availability == "unknown" {
                    Text("The Gateway checks desktop availability when an agent connects.")
                }
                Text("Ask an agent with vision and the computer tool to use this desktop.")
            } else {
                Text("Check the current desktop status in Settings → Gateway → Computer Control.")
            }
        case "off" where self.model.offConfirmed:
            Text("Gateway computer control is off. macOS permissions are unchanged.")
        case "off" where self.model.desktop?.approval == "unknown":
            Text("Couldn’t verify local approval cleanup. Check Settings → Gateway → Computer Control.")
        case "off" where self.model.canTurnOff:
            Text("Off was saved, but the previous approval still needs to be cleared.")
        case "off" where self.model.desktop?.target == "managed":
            Text("Off was saved. This desktop is managed separately and may still be active.")
        case "off":
            if let desktop = self.model.desktop, desktop.selection == "off", desktop.target != "none" {
                Text(
                    "Off was saved, but access may still be active. Restart the Gateway to finish turning off control.")
            } else {
                Text("Off was saved. Access may still be active. Check Settings → Gateway → Computer Control.")
            }
        case "unchanged": Text("Computer settings are unchanged.")
        default:
            Text("Could not confirm computer access. Check Settings → Gateway → Computer Control before trying again.")
        }
        if self.model.needsRefresh {
            Button("Refresh Computer Control") { Task { await self.model.refresh() } }
                .disabled(self.model.busy)
        }
        if let desktop = self.model.desktop, outcome != "off", outcome != "cleared" {
            if desktop.actions.contains("test") {
                Button("Test again") { Task { await self.model.start("test") } }
            } else if outcome != "saved", desktop.canOffer {
                Button("Retry") { Task { await self.model.start("setup") } }
            }
            if desktop.actions.contains("repair") {
                Button("Repair and test") { Task { await self.model.start("repair") } }
            }
        }
        if self.model.canTurnOff {
            Button {
                Task { await self.model.start("off") }
            } label: {
                if outcome == "off" {
                    Text("Finish clearing approval")
                } else {
                    Text("Turn off Gateway computer control")
                }
            }
        }
    }
}
