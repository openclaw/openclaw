import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct ChatPluginRecommendationTile: View {
    let id: String
    let fallbackName: String
    @Environment(NodeAppModel.self) private var appModel
    @State private var source: ChatPluginCatalogConnection?
    @State private var listing: ChatPluginListing?
    @State private var artwork: UIImage?
    @State private var showsDetail = false
    @State private var confirmsInstall = false
    @State private var installing = false
    /// The Gateway's install receipt; it holds even if the next catalog read fails.
    @State private var installedByReceipt = false
    @State private var reviewsInPlugins = false
    @State private var notice: String?
    @State private var failure: String?

    private var identity: String {
        "\(self.appModel.chatViewModelIdentityID)|\(self.appModel.isOperatorGatewayConnected)|\(self.id)"
    }

    private var name: String {
        self.listing?.plugin.catalog.name ?? self.fallbackName
    }

    private var official: Bool {
        self.listing?.plugin.catalog.official == true
    }

    private var installed: Bool {
        self.installedByReceipt || self.listing?.plugin.local.installed == true
    }

    private var canInstall: Bool {
        !self.installedByReceipt && (self.listing.map { self.source?.allowsInstall($0) == true } ?? false)
    }

    private var subtitle: String {
        let status = self.installing ? String(localized: "Installing…") : self.installed
            ? String(localized: "Installed") : nil
        let publisher = self.listing?.plugin.catalog.author
        return [publisher, status].compactMap(\.self).joined(separator: " · ").trimmedNonEmpty ?? "ClawHub"
    }

    var body: some View {
        ZStack(alignment: .trailing) {
            Button { self.showsDetail = true } label: {
                ChatResourceTile(name: self.name, official: self.official) {
                    self.icon
                } detail: {
                    Text(verbatim: self.subtitle).lineLimit(1)
                } trailing: {
                    if self.canInstall || self.installing { self.installLabel.hidden() }
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("chat-plugin-detail-" + self.id)
            if self.installing {
                ProgressView().controlSize(.small).padding(.trailing, 24)
                    .accessibilityLabel("Installing…")
            } else if self.canInstall {
                Button { self.confirmsInstall = true } label: {
                    self.installLabel.frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 10)
                .accessibilityIdentifier("chat-plugin-install-" + self.id)
            }
        }
        .confirmationDialog(
            String(format: String(localized: "Install %@?"), self.name),
            isPresented: self.$confirmsInstall,
            titleVisibility: .visible)
        {
            Button("Install") { Task { await self.install() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This installs the plugin on your Gateway.")
        }
        .sheet(isPresented: self.$showsDetail) { self.detail }
            .sheet(isPresented: self.$reviewsInPlugins, onDismiss: self.refreshAfterReview) {
                DashboardPageScreen(
                    path: "/plugins/" + self.id,
                    title: String(localized: "Plugins"),
                    queryItems: [URLQueryItem(name: "action", value: "install")],
                    onClose: { self.reviewsInPlugins = false })
            }
            .task(id: self.identity) {
                self.listing = nil
                self.artwork = nil
                self.source = nil
                self.failure = nil
                self.notice = nil
                self.confirmsInstall = false
                self.installing = false
                self.installedByReceipt = false
                self.reviewsInPlugins = false
                guard let source = await self.appModel.chatPluginCatalogConnection(), !Task.isCancelled else { return }
                self.source = source
                await self.load(source)
            }
    }

    private var installLabel: some View {
        Text("Install")
            .font(OpenClawType.caption.weight(.semibold))
            .padding(.horizontal, 12).padding(.vertical, 5)
            .foregroundStyle(OpenClawNativePalette.primaryForeground)
            .background(OpenClawBrand.accentFill, in: Capsule())
    }

    @ViewBuilder private var icon: some View {
        if let artwork {
            Image(uiImage: artwork).resizable().scaledToFit().clipShape(.rect(cornerRadius: 7))
                .accessibilityHidden(true)
        } else {
            Image(systemName: "shippingbox").accessibilityHidden(true)
        }
    }

    private var detail: some View {
        NavigationStack {
            List {
                HStack(spacing: 12) {
                    self.icon.frame(width: 44, height: 44)
                    VStack(alignment: .leading) {
                        Text(verbatim: self.name).font(OpenClawType.headline)
                        Text(verbatim: self.subtitle).font(OpenClawType.caption).foregroundStyle(.secondary)
                    }
                }
                if let summary = self.listing?.plugin.catalog
                    .summary { Text(verbatim: summary).font(OpenClawType.body) }
                if let notice { Text(verbatim: notice).font(OpenClawType.body) }
                if let failure { Text(verbatim: failure).font(OpenClawType.body) }
                if self.listing == nil,
                   self.failure == nil { Text("Plugin details are unavailable.").font(OpenClawType.body) }
                if let source, self.listing == nil || self.failure != nil {
                    Button("Refresh") { Task { await self.load(source) } }
                }
            }
            .navigationTitle("Plugin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { self.showsDetail = false } }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func load(_ source: ChatPluginCatalogConnection, reportsFailure: Bool = true) async {
        do {
            let listing = try await source.listing(id: self.id)
            guard !Task.isCancelled, source.connection.isCurrent() else { return }
            self.listing = listing
            self.failure = nil
            let image = await source.artwork(listing)
            guard !Task.isCancelled, source.connection.isCurrent() else { return }
            self.artwork = image
        } catch {
            guard reportsFailure, !Task.isCancelled, source.connection.isCurrent() else { return }
            self.failure = error.localizedDescription
        }
    }

    /// The review may or may not have installed the plugin; ask the same Gateway again.
    private func refreshAfterReview() {
        guard let source, source.connection.isCurrent() else { return }
        Task { await self.load(source, reportsFailure: false) }
    }

    private func install() async {
        guard let source, let listing, !self.installing, source.allowsInstall(listing) else { return }
        self.installing = true
        defer { if source.connection.isCurrent() { self.installing = false } }
        do {
            let result = try await source.install(listing)
            guard source.connection.isCurrent() else { return }
            self.installedByReceipt = true
            self.failure = nil
            await self.load(source, reportsFailure: false)
            guard source.connection.isCurrent() else { return }
            let warnings = (result.warnings ?? []) +
                (result.restartRequired ? [String(localized: "Restart required")] : [])
            if !warnings.isEmpty { self.notice = warnings.joined(separator: "\n")
                self.showsDetail = true
            }
        } catch {
            guard source.connection.isCurrent() else { return }
            if ChatPluginListing.needsGatewayReview(error) {
                self.reviewsInPlugins = true
                return
            }
            self.failure = error.localizedDescription
            self.showsDetail = true
        }
    }
}
