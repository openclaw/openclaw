import OpenClawKit
import SwiftUI

/// What a tools request lets the claw do with this Mac, in plain words.
struct OpenClawIDToolsAccess: Equatable {
    enum Group: CaseIterable {
        case run, approvals, control, screen, camera, location, files, browser, notifications, localModels
        case mcp, sessions, workspace, canvas, apps, googleSignIn

        /// Access that reaches the whole Mac, or changes what may.
        var isElevated: Bool {
            self == .run || self == .approvals || self == .control
        }

        var symbol: String {
            switch self {
            case .run: "exclamationmark.shield"
            case .approvals: "checkmark.shield"
            case .control: "cursorarrow.click"
            case .screen: "rectangle.inset.filled.badge.record"
            case .camera: "camera"
            case .location: "location"
            case .files: "folder"
            case .browser: "globe"
            case .notifications: "bell"
            case .localModels: "cpu"
            case .mcp: "puzzlepiece.extension"
            case .sessions: "rectangle.stack"
            case .workspace: "brain"
            case .canvas: "paintbrush"
            case .apps: "square.grid.2x2"
            case .googleSignIn: "person.badge.key"
            }
        }

        var label: String {
            switch self {
            case .run: String(localized: "Can run system commands")
            case .approvals: String(localized: "Can change which commands need your approval")
            case .control: String(localized: "Can control the screen, mouse and keyboard")
            case .screen: String(localized: "See and record the screen")
            case .camera: String(localized: "Camera")
            case .location: String(localized: "Location")
            case .files: String(localized: "Read and change files")
            case .browser: String(localized: "Browser")
            case .notifications: String(localized: "Notifications")
            case .localModels: String(localized: "Local models")
            case .mcp: String(localized: "MCP tools")
            case .sessions: String(localized: "Coding sessions")
            case .workspace: String(localized: "Workspace memory and skills")
            case .canvas: String(localized: "Canvas display")
            case .apps: String(localized: "Installed apps")
            case .googleSignIn: String(localized: "Google sign-in")
            }
        }

        init?(command: String) {
            switch command {
            case "system.which", "agent.cli.claude.run.v1", "anthropic.claude.terminal.start.v1",
                 "anthropic.claude.terminal.resume.v1": self = .run
            case OpenClawComputerCommand.act.rawValue: self = .control
            case "desktop.stream": self = .screen
            case OpenClawSystemCommand.notify.rawValue: self = .notifications
            case "terminal.upload": self = .files
            case "mcp.tools.call.v1": self = .mcp
            case "device.apps": self = .apps
            case "google.oauth.loopback": self = .googleSignIn
            case "workspace.memory", "workspace.skills": self = .workspace
            case _ where MacNodeCodexThreadCatalogContract.commands.contains(command) ||
                MacNodeClaudeSessionCatalogContract.commands.contains(command): self = .sessions
            default:
                let prefixes: [(String, Self)] = [
                    ("system.run", .run), ("system.execApprovals.", .approvals), ("screen.", .screen),
                    ("camera.", .camera), ("location.", .location), ("file.", .files), ("dir.", .files),
                    ("fs.", .files), ("browser.", .browser), ("ollama.", .localModels), ("canvas.", .canvas),
                ]
                guard let match = prefixes.first(where: { command.hasPrefix($0.0) }) else { return nil }
                self = match.1
            }
        }
    }

    let commands: [String]
    let groups: [Group]
    /// Commands without a plain description; they are named as they are, never left out.
    let other: [String]

    init(commands: [String]) {
        self.commands = commands.sorted()
        let found = Set(commands.compactMap(Group.init(command:)))
        self.groups = Group.allCases.filter(found.contains)
        self.other = self.commands.filter { Group(command: $0) == nil }
    }
}

/// The access rows of a tools request, laid out like the node pairing approval.
struct OpenClawIDToolsAccessView: View {
    let access: OpenClawIDToolsAccess
    @State var showsCommands = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("REQUESTED ACCESS")
                .font(.system(size: 10, weight: .semibold))
                .tracking(1.2)
                .foregroundStyle(.secondary)
            ForEach(self.access.groups.filter(\.isElevated), id: \.self) { group in
                self.row(group.label, symbol: group.symbol)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            }
            LazyVGrid(
                columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)],
                alignment: .leading,
                spacing: 6)
            {
                ForEach(self.access.groups.filter { !$0.isElevated }, id: \.self) { group in
                    self.row(group.label, symbol: group.symbol)
                }
            }
            if !self.access.other.isEmpty {
                self.row(
                    String(
                        format: String(localized: "Other commands: %@"),
                        self.access.other.map(PairingCardPresentation.display).joined(separator: ", ")),
                    symbol: "terminal")
            }
            Text("Your claw’s settings may still block some of these.")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
            DisclosureGroup(isExpanded: self.$showsCommands) {
                self.commandList
            } label: {
                Text(verbatim: String(
                    format: String(localized: "Exact commands (%lld)"), self.access.commands.count))
                    .font(.system(size: 12))
            }
        }
        .multilineTextAlignment(.leading)
    }

    private func row(_ text: String, symbol: String) -> some View {
        Label { Text(verbatim: text) } icon: { Image(systemName: symbol) }
            .font(.system(size: 12))
            .fixedSize(horizontal: false, vertical: true)
    }

    private var commandList: some View {
        VStack(alignment: .leading, spacing: 4) {
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(self.access.commands, id: \.self) { command in
                        Text(verbatim: PairingCardPresentation.display(command))
                            .font(.system(size: 11, design: .monospaced))
                            .textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
            }
            .scrollIndicators(.visible)
            .scrollIndicatorsFlash(onAppear: true)
            .frame(height: 132)
            .background(.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.primary.opacity(0.1)))
            if self.access.commands.count > 7 {
                Label("Scroll to see all commands", systemImage: "arrow.down")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.top, 4)
    }
}

/// Approves a tools request this Mac made for itself. The app checks that the claw lists exactly
/// that request, so there is no code for the person to compare.
struct OpenClawIDToolsReview: View {
    let claw: String
    let device: String
    let access: OpenClawIDToolsAccess
    var busy = false
    var showsCommands = false
    let onApprove: () -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 24))
                    .foregroundStyle(.secondary)
                    .frame(width: 40, height: 40)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: self.device).font(.system(size: 17, weight: .semibold)).lineLimit(2)
                    Text(verbatim: String(format: String(localized: "This Mac · tools for %@"), self.claw))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            OpenClawIDToolsAccessView(access: self.access, showsCommands: self.showsCommands)
            Divider()
            HStack(spacing: 10) {
                Spacer()
                Button("Cancel Request", action: self.onCancel)
                Button("Approve Tools", action: self.onApprove).buttonStyle(.borderedProminent)
            }
            .controlSize(.large)
            .disabled(self.busy)
        }
        .padding(16)
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.primary.opacity(0.1)))
    }
}
