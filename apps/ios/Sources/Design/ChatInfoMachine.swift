import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct ChatInfoMachine: Equatable {
    let sessionKey: String
    let agentID: String?
    let deviceID: String
    let runtimeID: String?
    let online: Bool
    let generation: Int
    let running: Bool

    init?(session: OpenClawChatSessionEntry?, pendingRuns: Int = 0) {
        guard let session, let placement = session.placement,
              ![.local, .reclaimed].contains(placement.state),
              !(placement.state == .failed && placement.recoveryAction == "restart"),
              let runner = placement.runner?.value as? [String: AnyCodable],
              runner["kind"]?.value as? String == "device",
              let deviceID = (runner["deviceId"]?.value as? String)?.trimmedNonEmpty
        else { return nil }
        self.sessionKey = session.key
        self.agentID = session.agentId
        self.deviceID = deviceID
        self.runtimeID = session.agentRuntime?.id
        self.online = runner["status"]?.value as? String != "offline"
        self.generation = placement.generation
        self.running = session.hasActiveRun == true || pendingRuns > 0
    }

    @MainActor func name(in app: NodeAppModel, gatewayID: String?) async -> String? {
        struct Catalog: Decodable {
            struct Environment: Decodable {
                let id: String
                let label: String?
            }

            let environments: [Environment]
        }
        guard app.isOperatorGatewayConnected,
              let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID),
              let data = try? await app.operatorSession.request(
                  method: "environments.list", paramsJSON: "{}", ifCurrentRoute: route),
              let catalog = try? await GatewayPayloadDecoding.decode(Catalog.self, from: data)
        else { return nil }
        return catalog.environments.first { $0.id == "node:" + self.deviceID }?.label?.trimmedNonEmpty
    }

    @MainActor func stop(in app: NodeAppModel, route: GatewayNodeSessionRoute) async throws {
        var params: [String: AnyCodable] = ["key": AnyCodable(self.sessionKey)]
        if let agentID { params["agentId"] = AnyCodable(agentID) }
        _ = try await app.operatorSession.request(
            method: "sessions.reclaim",
            params: params,
            timeoutMs: 0,
            ifCurrentRoute: route,
            reportSocketLoss: true)
    }

    @MainActor static func reclaim(
        _ machine: ChatInfoMachine,
        route: GatewayNodeSessionRoute,
        target: ChatInfoMachineTarget,
        in app: NodeAppModel) async
    {
        do {
            try await machine.stop(in: app, route: route)
            app.toasts.post(OpenClawToast(String(localized: "Session stopped on device"), systemImage: "stop.circle"))
        } catch {
            let failure = Self.failure(error)
            guard failure.retries, await app.operatorSession.currentRoute() == route else {
                app.toasts.post(.failure(failure.message))
                return
            }
            app.toasts.post(.failure(failure.message, retry: {
                if let now = target.current(),
                   now.deviceID != machine.deviceID || now.generation != machine.generation || now.running
                {
                    app.toasts.post(.failure(String(localized: "This session changed. Try again.")))
                    return
                }
                Task { await Self.reclaim(machine, route: route, target: target, in: app) }
            }))
        }
    }

    static func failure(_ error: Error) -> (message: String, retries: Bool) {
        if let refusal = error as? GatewayResponseError, refusal.missingScope != nil || refusal.code == "FORBIDDEN" {
            return (String(localized: "This account can’t stop sessions on this device"), false)
        }
        return (String(localized: "Couldn’t stop this session. Try again."), true)
    }
}

@MainActor
final class ChatInfoMachineTarget {
    let current: () -> ChatInfoMachine?

    init(_ current: @escaping () -> ChatInfoMachine?) {
        self.current = current
    }
}

struct ChatInfoMachineRow: View {
    private struct NameKey: Hashable {
        let deviceID: String
        let gatewayID: String?
        let connected: Bool
    }

    private var nameKey: NameKey {
        NameKey(
            deviceID: self.machine.deviceID,
            gatewayID: self.gatewayID,
            connected: self.app.isOperatorGatewayConnected)
    }

    private var shownName: String? {
        guard let name, name.key.deviceID == self.machine.deviceID, name.key.gatewayID == self.gatewayID else {
            return nil
        }
        return name.value
    }

    private struct Selection {
        let machine: ChatInfoMachine
        let route: GatewayNodeSessionRoute
        let name: String?
    }

    let machine: ChatInfoMachine
    let gatewayID: String?
    let current: () -> ChatInfoMachine?
    let disabled: Bool
    @Environment(NodeAppModel.self) private var app
    @State private var name: (key: NameKey, value: String)?
    @State private var selection: Selection?
    @State private var confirms = false
    @State private var stopping = false
    @ScaledMetric(relativeTo: .body) private var mark: CGFloat = 19

    private var status: String {
        if self.stopping { return String(localized: "Stopping…") }
        return self.machine.online ? String(localized: "Connected") : String(localized: "Device disconnected")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: "desktopcomputer").foregroundStyle(OpenClawBrand.textSecondary)
                    .frame(width: self.mark).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: self.shownName ?? String(localized: "Device")).font(OpenClawType.body)
                    Text(verbatim: self.status).font(OpenClawType.footnote)
                        .foregroundStyle(OpenClawBrand.textSecondary)
                }
                .accessibilityElement(children: .combine)
                Spacer(minLength: 8)
                if self.stopping {
                    ProgressView().controlSize(.small)
                } else {
                    self.menu
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            if !self.machine.online {
                Text("Waiting for the device to reconnect.").font(OpenClawType.footnote)
                    .foregroundStyle(OpenClawBrand.textSecondary)
                    .padding(.horizontal, 16).padding(.bottom, 12)
            } else if self.machine.running {
                Text("Stop the current reply in the chat to stop this session.").font(OpenClawType.footnote)
                    .foregroundStyle(OpenClawBrand.textSecondary)
                    .padding(.horizontal, 16).padding(.bottom, 12)
            }
        }
        .task(id: self.nameKey) {
            let key = self.nameKey
            guard self.app.isOperatorGatewayConnected,
                  let name = await self.machine.name(in: self.app, gatewayID: self.gatewayID),
                  !Task.isCancelled, key == self.nameKey else { return }
            self.name = (key, name)
        }
    }

    private var menu: some View {
        Menu {
            Button(role: .destructive) { self.select() } label: {
                Label("Stop Session on Device…", systemImage: "stop.fill")
            }
            .disabled(self.disabled || !self.machine.online || self.machine.running)
        } label: {
            Image(systemName: "ellipsis").font(OpenClawType.body).foregroundStyle(OpenClawBrand.textStrong)
                .frame(width: 44, height: 44).contentShape(.rect)
        }
        .accessibilityLabel(Text("Device actions"))
        .accessibilityIdentifier("chat-info-machine-menu")
        .confirmationDialog(self.title, isPresented: self.$confirms, titleVisibility: .visible) {
            Button(role: .destructive) { self.stop() } label: { Text("Stop session").font(OpenClawType.body) }
            Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
        } message: {
            Text(verbatim: self.message).font(OpenClawType.body)
        }
    }

    private var confirmedName: String? {
        if let selection { return selection.name }
        return self.shownName
    }

    private var title: Text {
        guard let name = self.confirmedName else { return Text("Stop this session on the device?") }
        return Text(verbatim: String(format: String(localized: "Stop this session on %@?"), name))
    }

    private var message: String {
        guard let name = self.confirmedName else {
            return String(localized: "Workspace changes are saved first. Other sessions on the device keep running.")
        }
        return String(
            format: String(localized: "Workspace changes are saved first. Other sessions on %@ keep running."), name)
    }

    private func select() {
        let machine = self.machine
        Task {
            guard let route = await self.app.operatorSession.currentRoute(ifGatewayID: self.gatewayID) else {
                self.app.toasts.post(.failure(String(localized: "Couldn’t stop this session. Try again.")))
                return
            }
            self.selection = Selection(machine: machine, route: route, name: self.shownName)
            self.confirms = true
        }
    }

    private func stop() {
        guard !self.stopping, let selection else { return }
        self.selection = nil
        guard let now = self.current() else {
            self.app.toasts.post(.failure(String(localized: "Reopen this chat’s details to stop the session")))
            return
        }
        guard !now.running else {
            self.app.toasts.post(.failure(String(localized: "Stop the current reply in the chat first")))
            return
        }
        guard !self.disabled, now == selection.machine, now.online else {
            self.app.toasts.post(.failure(String(localized: "This session changed. Try again.")))
            return
        }
        self.stopping = true
        Task {
            await ChatInfoMachine.reclaim(
                selection.machine,
                route: selection.route,
                target: ChatInfoMachineTarget(self.current),
                in: self.app)
            self.stopping = false
        }
    }
}
