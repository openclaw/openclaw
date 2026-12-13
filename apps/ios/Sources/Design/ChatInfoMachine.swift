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

    init?(session: OpenClawChatSessionEntry?) {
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
    }

    @MainActor func name(in app: NodeAppModel) async -> String? {
        struct Params: Encodable {
            let runtimeId: String?
        }
        struct Catalog: Decodable {
            struct Environment: Decodable {
                let id: String
                let label: String?
            }

            let environments: [Environment]
        }
        guard app.isOperatorGatewayConnected,
              let json = try? String(bytes: JSONEncoder().encode(Params(runtimeId: self.runtimeID)), encoding: .utf8),
              let data = try? await app.operatorSession.request(method: "environments.list", paramsJSON: json),
              let catalog = try? await GatewayPayloadDecoding.decode(Catalog.self, from: data)
        else { return nil }
        return catalog.environments.first { $0.id == "node:" + self.deviceID }?.label?.trimmedNonEmpty
    }

    @MainActor func stop(in app: NodeAppModel) async throws {
        struct Params: Encodable {
            let key: String
            let agentId: String?
        }
        guard app.isOperatorGatewayConnected,
              let json = try String(
                  bytes: JSONEncoder().encode(Params(key: self.sessionKey, agentId: self.agentID)),
                  encoding: .utf8)
        else { throw CancellationError() }
        _ = try await app.operatorSession.request(method: "sessions.reclaim", paramsJSON: json, timeoutSeconds: 120)
    }
}

struct ChatInfoMachineRow: View {
    let machine: ChatInfoMachine
    let current: () -> ChatInfoMachine?
    let disabled: Bool
    @Environment(NodeAppModel.self) private var app
    @State private var name: String?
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
                    Text(verbatim: self.name ?? String(localized: "Device")).font(OpenClawType.body)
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
            }
        }
        .task(id: self.machine.deviceID) { self.name = await self.machine.name(in: self.app) }
    }

    private var menu: some View {
        Menu {
            Button(role: .destructive) { self.confirms = true } label: {
                Label("Stop Session on Device…", systemImage: "stop.fill")
            }
            .disabled(self.disabled || !self.machine.online)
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

    private var title: Text {
        guard let name else { return Text("Stop this session on the device?") }
        return Text(verbatim: String(format: String(localized: "Stop this session on %@?"), name))
    }

    private var message: String {
        guard let name else {
            return String(localized: "Workspace changes are saved first. Other sessions on the device keep running.")
        }
        return String(
            format: String(localized: "Workspace changes are saved first. Other sessions on %@ keep running."), name)
    }

    private func stop() {
        guard !self.stopping else { return }
        guard let now = self.current(), now.deviceID == self.machine.deviceID,
              now.generation == self.machine.generation, now.online
        else {
            self.app.toasts.post(.failure(String(localized: "This session changed. Try again.")))
            return
        }
        self.stopping = true
        Task {
            do {
                try await now.stop(in: self.app)
                self.app.toasts.post(OpenClawToast(
                    String(localized: "Session stopped on device"),
                    systemImage: "stop.circle"))
            } catch {
                self.app.toasts.post(.failure(
                    String(localized: "Couldn’t stop this session. Try again."),
                    retry: { self.confirms = true }))
            }
            self.stopping = false
        }
    }
}
