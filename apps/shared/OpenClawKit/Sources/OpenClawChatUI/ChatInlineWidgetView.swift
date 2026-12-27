import CryptoKit
import Foundation
import OpenClawKit
import SwiftUI

#if canImport(WebKit) && (os(iOS) || os(macOS))
import Security
import WebKit

#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
import UniformTypeIdentifiers
#endif
#endif

enum OpenClawChatWidgetSurfaceRole: Sendable, Hashable {
    case node
    case operatorSurface
    case legacy
}

public struct OpenClawChatWidgetResource: Sendable, Equatable {
    public let url: URL
    public let tlsFingerprintSHA256: String?
    let surfaceRole: OpenClawChatWidgetSurfaceRole
    let attemptedSurfaceRoles: Set<OpenClawChatWidgetSurfaceRole>

    fileprivate var navigationRequest: URLRequest {
        var request = URLRequest(url: self.url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.timeoutInterval = NativeTimeouts.seconds("chat.widgetNavigation", default: request.timeoutInterval)
        return request
    }

    public init(url: URL, tlsFingerprintSHA256: String? = nil) {
        self.url = url
        self.tlsFingerprintSHA256 = tlsFingerprintSHA256
        self.surfaceRole = .legacy
        self.attemptedSurfaceRoles = []
    }

    init(
        url: URL,
        tlsFingerprintSHA256: String?,
        surfaceRole: OpenClawChatWidgetSurfaceRole,
        attemptedSurfaceRoles: Set<OpenClawChatWidgetSurfaceRole>)
    {
        self.url = url
        self.tlsFingerprintSHA256 = tlsFingerprintSHA256
        self.surfaceRole = surfaceRole
        self.attemptedSurfaceRoles = attemptedSurfaceRoles
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.url == rhs.url && lhs.tlsFingerprintSHA256 == rhs.tlsFingerprintSHA256
    }
}

public enum OpenClawChatWidgetURLResolver {
    private static let documentsPath = "/__openclaw__/canvas/documents"

    public static func resolve(surfaceURL rawSurfaceURL: String?, target rawTarget: String) -> URL? {
        guard let target = self.relativeWidgetTarget(rawTarget) else { return nil }
        return GatewayPluginSurfaceURL.appendingTarget(target, toCapabilitySurface: rawSurfaceURL)
    }

    public static func supportsTarget(_ rawTarget: String) -> Bool {
        self.relativeWidgetTarget(rawTarget) != nil
    }

    public static func resolveResource(
        target: String,
        replacing failedResource: OpenClawChatWidgetResource?,
        currentSurfaceRoutes: @Sendable () async -> (
            node: GatewayCanvasHostRoute?,
            operatorSurface: GatewayCanvasHostRoute?),
        refreshNodeSurfaceRoute: @Sendable (GatewayCanvasHostRoute?) async -> GatewayCanvasHostRoute?,
        refreshOperatorSurfaceRoute: @Sendable (GatewayCanvasHostRoute?) async -> GatewayCanvasHostRoute?) async
        -> OpenClawChatWidgetResource?
    {
        let observed = await currentSurfaceRoutes()
        guard let failedResource else {
            return self.resolvePreferred(
                surfaces: observed,
                target: target,
                excluding: nil,
                blockedRoles: [],
                attemptedRoles: [])
        }
        let blockedRoles = failedResource.attemptedSurfaceRoles
        if failedResource.surfaceRole == .legacy,
           blockedRoles.contains(.legacy)
        {
            return nil
        }
        let attemptedRoles = blockedRoles.union([failedResource.surfaceRole])
        if !blockedRoles.contains(.node),
           let nodeSurface = observed.node,
           let currentNode = self.resolve(
               surface: nodeSurface,
               role: .node,
               target: target,
               attemptedRoles: attemptedRoles),
           self.isReplacement(currentNode, for: failedResource)
        {
            return currentNode
        }

        if !blockedRoles.contains(.node),
           let refreshedSurface = await refreshNodeSurfaceRoute(observed.node),
           let refreshed = resolve(
               surface: refreshedSurface,
               role: .node,
               target: target,
               attemptedRoles: attemptedRoles),
           self.isReplacement(refreshed, for: failedResource)
        {
            return refreshed
        }

        // A nil refresh can mean its route lease lost a reconnect race. Re-read
        // both roles so a replacement connection and its TLS pin win together.
        let afterNodeRefresh = await currentSurfaceRoutes()
        if let replacement = self.resolvePreferred(
            surfaces: afterNodeRefresh,
            target: target,
            excluding: failedResource,
            blockedRoles: blockedRoles,
            attemptedRoles: attemptedRoles)
        {
            return replacement
        }

        if !blockedRoles.contains(.operatorSurface),
           let refreshedSurface = await refreshOperatorSurfaceRoute(afterNodeRefresh.operatorSurface),
           let refreshed = resolve(
               surface: refreshedSurface,
               role: .operatorSurface,
               target: target,
               attemptedRoles: attemptedRoles),
           self.isReplacement(refreshed, for: failedResource)
        {
            return refreshed
        }

        return await self.resolvePreferred(
            surfaces: currentSurfaceRoutes(),
            target: target,
            excluding: failedResource,
            blockedRoles: blockedRoles,
            attemptedRoles: attemptedRoles)
    }

    private static func relativeWidgetTarget(_ rawTarget: String) -> URLComponents? {
        let target = rawTarget.trimmingCharacters(in: .whitespacesAndNewlines)
        guard target.hasPrefix("/"),
              let components = URLComponents(string: target),
              components.scheme == nil,
              components.host == nil,
              components.user == nil,
              components.password == nil,
              self.isCanonicalPath(components.percentEncodedPath),
              components.percentEncodedPath.hasPrefix("\(self.documentsPath)/")
        else { return nil }
        return components
    }

    private static func resolve(
        surface: GatewayCanvasHostRoute,
        role: OpenClawChatWidgetSurfaceRole,
        target: String,
        attemptedRoles: Set<OpenClawChatWidgetSurfaceRole>) -> OpenClawChatWidgetResource?
    {
        guard let url = resolve(surfaceURL: surface.url, target: target) else { return nil }
        let resource = OpenClawChatWidgetResource(
            url: url,
            tlsFingerprintSHA256: surface.tlsFingerprintSHA256,
            surfaceRole: role,
            attemptedSurfaceRoles: attemptedRoles)
        return resource.hasValidTLSBinding ? resource : nil
    }

    private static func resolvePreferred(
        surfaces: (node: GatewayCanvasHostRoute?, operatorSurface: GatewayCanvasHostRoute?),
        target: String,
        excluding failedResource: OpenClawChatWidgetResource?,
        blockedRoles: Set<OpenClawChatWidgetSurfaceRole>,
        attemptedRoles: Set<OpenClawChatWidgetSurfaceRole>) -> OpenClawChatWidgetResource?
    {
        [
            (role: OpenClawChatWidgetSurfaceRole.node, surface: surfaces.node),
            (role: OpenClawChatWidgetSurfaceRole.operatorSurface, surface: surfaces.operatorSurface),
        ]
            .lazy
            .filter { !blockedRoles.contains($0.role) }
            .compactMap { candidate in
                candidate.surface.flatMap {
                    self.resolve(
                        surface: $0,
                        role: candidate.role,
                        target: target,
                        attemptedRoles: attemptedRoles)
                }
            }
            .first { self.isReplacement($0, for: failedResource) }
    }

    private static func isReplacement(
        _ candidate: OpenClawChatWidgetResource,
        for failedResource: OpenClawChatWidgetResource?) -> Bool
    {
        guard let failedResource else { return true }
        // Legacy URL-only callers cannot express trust identity, so retain
        // their URL-only exclusion while resource-aware callers compare both.
        if failedResource.surfaceRole == .legacy,
           failedResource.tlsFingerprintSHA256 == nil
        {
            return candidate.url != failedResource.url
        }
        return candidate.url != failedResource.url ||
            candidate.tlsFingerprintSHA256 != failedResource.tlsFingerprintSHA256
    }

    private static func isCanonicalPath(_ path: String) -> Bool {
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.first?.isEmpty == true else { return false }
        for (index, encodedSegment) in segments.enumerated() {
            if index == 0 || (index == segments.count - 1 && encodedSegment.isEmpty) {
                continue
            }
            guard !encodedSegment.isEmpty else { return false }
            guard let segment = self.decodeRepeatedly(String(encodedSegment)) else { return false }
            if segment == "." || segment == ".." || segment.contains("/") || segment.contains("\\") {
                return false
            }
        }
        return true
    }

    private static func decodeRepeatedly(_ encoded: String) -> String? {
        var value = encoded
        for _ in 0..<8 {
            guard let decoded = value.removingPercentEncoding else { return nil }
            if decoded == value { return decoded }
            value = decoded
        }
        return nil
    }
}

enum ChatInlineWidgetExport {
    static func filename(title: String?) -> String {
        var name = title ?? ""
        name.removeAll { character in
            character == "/" ||
                character == "\\" ||
                character.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        }
        name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(name.isEmpty ? "widget" : name).png"
    }
}

extension EnvironmentValues {
    /// Apps can retire embedded browser content while native transport remains usable.
    @Entry public var openClawEmbeddedBrowserUnavailableReason: String?
}

struct ChatInlineWidgetScope: Hashable {
    let modelID: ObjectIdentifier
    let sessionTarget: OpenClawChatSessionTarget
    let sessionGeneration: UInt64
}

struct ChatInlineWidgetID: Hashable {
    let scope: ChatInlineWidgetScope
    let row: UUID
    let index: Int
    let viewID: String?
}

/// Resource equality describes navigation identity, not the latest recovery route.
/// SwiftUI must also deliver role/attempt changes to a retained coordinator.
private struct ChatInlineWidgetResolution: Equatable {
    let resource: OpenClawChatWidgetResource

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.resource == rhs.resource &&
            lhs.resource.surfaceRole == rhs.resource.surfaceRole &&
            lhs.resource.attemptedSurfaceRoles == rhs.resource.attemptedSurfaceRoles
    }
}

@MainActor
struct ChatInlineWidgetView: View {
    @Environment(\.openClawEmbeddedBrowserUnavailableReason) private var browserUnavailableReason
    /// Read here rather than passed in, so a health flip restarts this widget's load without
    /// changing the row that holds it.
    @Environment(\.openClawChatGateway) private var gateway
    @Environment(\.openClawToastPresenter) private var toastPresenter
    let preview: OpenClawChatCanvasPreview
    let widgetID: ChatInlineWidgetID
    #if os(iOS)
    @Environment(\.chatWidgetPages) private var widgetPages
    @Environment(\.chatArtifactStage) private var sharedStage
    @State private var ownStage = OpenClawChatArtifactStage(coversChat: true)
    @State private var presentation = ChatInlineWidgetPresentation()
    @ScaledMetric(relativeTo: .body) private var stagedHeight: CGFloat = 60

    private var stage: OpenClawChatArtifactStage {
        self.sharedStage ?? self.ownStage
    }

    private var isStaged: Bool {
        self.stage.artifact?.widgetID == self.widgetID
    }

    private var widgetHeight: CGFloat {
        let height = self.preview.inlineWidgetHeight
        return self.isStaged && !self.stage.coversChat ? min(self.stagedHeight, height) : height
    }
    #else
    private var widgetHeight: CGFloat {
        self.preview.inlineWidgetHeight
    }
    #endif

    private var resolverReady: Bool {
        self.gateway?.isResolverReady() == true
    }

    @State private var resolution: ChatInlineWidgetResolution?
    @State private var recoveryAttempts = 0
    @State private var resolutionInFlight = false
    @State private var pendingFailure: OpenClawChatWidgetResource?
    @State private var unavailable = false
    @State private var activePath: String?
    /// Each revalidation retires earlier resolver and snapshot completions, even when the browser stays mounted.
    @State private var loadGeneration = UUID()

    private var resolvedResource: OpenClawChatWidgetResource? {
        self.resolution?.resource
    }

    #if canImport(WebKit) && (os(iOS) || os(macOS))
    @State private var snapshotRequest: ChatInlineWidgetSnapshotRequest?
    @State private var exportErrorMessage: String?

    #if os(iOS)
    @State private var sharedImage: ChatInlineWidgetSharedImage?
    #endif

    private var isPresentingExportError: Binding<Bool> {
        Binding(
            get: { self.exportErrorMessage != nil },
            set: { if !$0 { self.exportErrorMessage = nil } })
    }
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            #if !os(iOS)
            if let title = self.preview.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                Text(title)
                    .font(OpenClawChatTypography.footnote)
                    .fontWeight(.semibold)
                    .foregroundStyle(OpenClawChatTheme.muted)
            }

            #endif
            #if canImport(WebKit) && (os(iOS) || os(macOS))
            if let browserUnavailableReason {
                Text(browserUnavailableReason)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.muted)
            } else if let resolvedResource {
                #if os(iOS)
                self.interactiveWidget(resource: resolvedResource)
                #else
                self.renderedWidget(resource: resolvedResource)
                #endif
            } else if self.unavailable {
                #if os(iOS)
                self.unavailableLine
                #else
                Text("Widget unavailable")
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.muted)
                #endif
            } else {
                ProgressView()
                    .controlSize(.small)
                    #if os(iOS)
                    .frame(maxWidth: .infinity)
                    .frame(height: self.preview.inlineWidgetHeight)
                    .overlay {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(OpenClawChatTheme.muted.opacity(0.24))
                            .allowsHitTesting(false)
                    }
                    #else
                    .frame(maxWidth: .infinity, minHeight: 44)
                    #endif
            }
            #else
            Text("Widget unavailable")
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(OpenClawChatTheme.muted)
            #endif
        }
        .task(id: LoadID(
            path: self.preview.inlineWidgetPath,
            resolverReady: self.resolverReady,
            browserAvailable: self.browserUnavailableReason == nil))
        {
            let path = self.preview.inlineWidgetPath
            self.reset(
                path: path,
                preservingResource: self.activePath == path && self.browserUnavailableReason == nil)
            guard self.resolverReady, self.browserUnavailableReason == nil else { return }
            guard let path else {
                self.unavailable = true
                return
            }
            await self.load(path: path, replacing: nil, generation: self.loadGeneration)
        }
        #if canImport(WebKit) && (os(iOS) || os(macOS))
        .alert("Widget export failed", isPresented: self.isPresentingExportError) {
                Button(role: .cancel) {
                    self.exportErrorMessage = nil
                } label: {
                    Text("OK")
                        .font(OpenClawChatTypography.body)
                }
            } message: {
                if let exportErrorMessage {
                    Text(exportErrorMessage)
                        .font(OpenClawChatTypography.body)
                }
            }
            #if os(iOS)
            .sheet(item: self.$sharedImage) { item in
                ChatInlineWidgetShareSheet(image: item.image)
            }
            #endif
        #endif
    }

    #if canImport(WebKit) && (os(iOS) || os(macOS))
    #if os(iOS)
    private var widgetTitle: String? {
        let title = self.preview.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        return title?.isEmpty == false ? title : nil
    }

    /// A failed preview leaves one quiet line in its place, named by the widget when it has a name.
    private var unavailableLine: some View {
        HStack(spacing: 8) {
            Image(systemName: "square.grid.2x2")
                .font(OpenClawChatTypography.footnote)
                .accessibilityHidden(true)
            if let widgetTitle {
                Text(verbatim: widgetTitle)
                    .font(OpenClawChatTypography.footnote)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text("Unavailable")
                    .font(OpenClawChatTypography.footnote)
            } else {
                Text("Widget unavailable")
                    .font(OpenClawChatTypography.footnote)
                Spacer(minLength: 0)
            }
        }
        .foregroundStyle(OpenClawChatTheme.muted)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-widget-unavailable")
    }

    /// The preview is the widget's own content. The expand control floats over its corner so the
    /// document keeps the full row width; everything else in the preview stays interactive.
    private func interactiveWidget(resource: OpenClawChatWidgetResource) -> some View {
        self.renderedWidget(resource: resource)
            .overlay(alignment: .topTrailing) {
                if !self.isStaged {
                    Button(action: self.expand) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(OpenClawChatTypography.captionSemiBold)
                            .frame(width: 28, height: 28)
                            .modifier(ChatImageViewerGlass())
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(OpenClawChatTheme.assistantText)
                    .accessibilityLabel("Expand widget")
                    .accessibilityValue(Text(verbatim: self.widgetTitle ?? ""))
                    .accessibilityIdentifier("chat-widget-expand")
                }
            }
            .overlay {
                if self.isStaged { self.stagedPlaceholder }
            }
            .openClawChatArtifactCover(self.ownStage)
    }

    private var stagedPlaceholder: some View {
        Button(action: self.stage.reveal) {
            HStack(spacing: 12) {
                Image(systemName: "rectangle.split.2x1")
                    .font(OpenClawChatTypography.body)
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    if let widgetTitle {
                        Text(verbatim: widgetTitle)
                            .font(OpenClawChatTypography.footnote)
                            .fontWeight(.semibold)
                            .foregroundStyle(OpenClawChatTheme.assistantText)
                            .lineLimit(1)
                    }
                    Text("Already open")
                        .font(OpenClawChatTypography.footnote)
                        .foregroundStyle(OpenClawChatTheme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("chat-widget-staged")
    }

    private func expand() {
        guard let page = self.presentation.host?.page else { return }
        self.stage.present(ChatArtifact(title: self.widgetTitle, content: .widget(page)))
    }
    #endif

    private func renderedWidget(resource: OpenClawChatWidgetResource) -> some View {
        ChatInlineWidgetWebView(
            widgetID: self.widgetID,
            resource: resource,
            loadGeneration: self.loadGeneration,
            allowsScripts: self.preview.sandbox == "scripts",
            snapshotRequest: self.snapshotRequest,
            onFailure: { self.handleLoadFailure(resource: resource) },
            onSnapshot: self.handleSnapshot)
            #if os(iOS)
                .environment(\.chatWidgetPresentation, self.presentation)
            #endif
            .id([
                resource.url.absoluteString,
                resource.tlsFingerprintSHA256 ?? "",
                self.preview.sandbox ?? "",
            ].joined(separator: "\u{0}"))
            .frame(height: self.widgetHeight)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(OpenClawChatTheme.muted.opacity(0.24), lineWidth: 1)
                    .allowsHitTesting(false)
            }
            .contentShape(Rectangle())
            .chatActionContextMenu { self.exportActions }
    }

    @ViewBuilder
    private var exportActions: some View {
        Button {
            self.requestSnapshot(for: .copy)
        } label: {
            Text("Copy image")
                .font(OpenClawChatTypography.body)
        }

        Button {
            self.requestSnapshot(for: .save)
        } label: {
            #if os(macOS)
            Text("Save image…")
                .font(OpenClawChatTypography.body)
            #else
            Text("Save image")
                .font(OpenClawChatTypography.body)
            #endif
        }
    }

    private func requestSnapshot(for action: ChatInlineWidgetSnapshotRequest.Action) {
        guard let resource = self.resolvedResource else { return }
        self.snapshotRequest = ChatInlineWidgetSnapshotRequest(
            action: action,
            generation: self.loadGeneration,
            resource: resource)
    }

    private func handleSnapshot(_ outcome: ChatInlineWidgetSnapshotOutcome) {
        switch outcome {
        case let .failure(request):
            guard self.consumeSnapshotRequest(request) else { return }
            if let toastPresenter {
                let text = request.action == .copy
                    ? String(localized: "Couldn’t copy the image.")
                    : String(localized: "Couldn’t save the image.")
                toastPresenter.post(.failure(text, retry: { self.requestSnapshot(for: request.action) }))
            } else {
                self.exportErrorMessage = String(localized: "The widget image could not be captured.")
            }
        case let .success(request, image):
            guard self.consumeSnapshotRequest(request) else { return }
            switch request.action {
            case .copy:
                self.copySnapshot(image)
            case .save:
                self.saveSnapshot(image)
            }
        }
    }

    private func consumeSnapshotRequest(_ request: ChatInlineWidgetSnapshotRequest) -> Bool {
        guard self.snapshotRequest == request,
              request.generation == self.loadGeneration,
              request.resource == self.resolvedResource
        else { return false }
        self.snapshotRequest = nil
        return true
    }

    #if os(iOS)
    private func copySnapshot(_ image: OpenClawPlatformImage) {
        UIPasteboard.general.image = image
        self.toastPresenter?.post(.copied(String(localized: "Image copied")))
    }

    private func saveSnapshot(_ image: OpenClawPlatformImage) {
        self.sharedImage = ChatInlineWidgetSharedImage(image: image)
    }
    #elseif os(macOS)
    private func copySnapshot(_ image: OpenClawPlatformImage) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        guard pasteboard.writeObjects([image]) else {
            self.exportErrorMessage = String(localized: "The widget image could not be copied.")
            return
        }
    }

    private func saveSnapshot(_ image: OpenClawPlatformImage) {
        guard let pngData = image.chatInlineWidgetPNGData else {
            self.exportErrorMessage = String(localized: "The widget image could not be encoded as PNG.")
            return
        }

        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = ChatInlineWidgetExport.filename(title: self.preview.title)
        panel.begin { response in
            guard response == .OK, let url = panel.url else { return }
            do {
                try pngData.write(to: url, options: .atomic)
            } catch {
                self.exportErrorMessage = String(localized: "The widget image could not be saved.")
            }
        }
    }
    #endif
    #endif

    private struct LoadID: Hashable {
        let path: String?
        let resolverReady: Bool
        let browserAvailable: Bool
    }

    private func reset(path: String?, preservingResource: Bool) {
        self.loadGeneration = UUID()
        self.activePath = path
        #if canImport(WebKit) && (os(iOS) || os(macOS))
        self.snapshotRequest = nil
        #endif
        if !preservingResource {
            self.setResolvedResource(nil)
            self.pendingFailure = nil
        }
        self.recoveryAttempts = 0
        self.resolutionInFlight = false
        self.unavailable = false
    }

    private func load(
        path: String,
        replacing failedResource: OpenClawChatWidgetResource?,
        generation: UUID) async
    {
        guard self.browserUnavailableReason == nil, !Task.isCancelled,
              self.activePath == path, self.loadGeneration == generation
        else { return }
        self.resolutionInFlight = true
        let candidate = await self.gateway?.resolveWidgetResource(path, failedResource)
        guard self.activePath == path,
              self.loadGeneration == generation
        else { return }
        self.resolutionInFlight = false
        guard !Task.isCancelled else { return }
        // A recovery must replace the failed navigation, not leave its dead page mounted.
        let resource = candidate?.hasValidTLSBinding == true && candidate != failedResource ? candidate : nil
        #if os(iOS)
        if resource == nil { self.widgetPages?.remove(self.widgetID) }
        #endif
        self.setResolvedResource(resource)
        self.unavailable = resource == nil
        let pendingFailure = self.pendingFailure
        self.pendingFailure = nil
        if let resource, resource == pendingFailure {
            // A retained browser can fail while ordinary revalidation is suspended.
            // Recover afterward using the resolver result's latest role/attempt metadata.
            self.handleLoadFailure(resource: resource)
        }
    }

    private func setResolvedResource(_ resource: OpenClawChatWidgetResource?) {
        #if canImport(WebKit) && (os(iOS) || os(macOS))
        if self.resolvedResource != resource || resource == nil {
            self.snapshotRequest = nil
        }
        #endif
        self.resolution = resource.map(ChatInlineWidgetResolution.init)
    }

    private func handleLoadFailure(resource: OpenClawChatWidgetResource) {
        guard let currentResource = self.resolvedResource, currentResource == resource,
              let path = self.activePath
        else { return }
        if self.resolutionInFlight {
            self.pendingFailure = currentResource
            return
        }
        guard self.recoveryAttempts < 3 else {
            self.setResolvedResource(nil)
            self.unavailable = true
            return
        }
        self.recoveryAttempts += 1
        self.resolutionInFlight = true
        let generation = self.loadGeneration
        Task { @MainActor in
            await self.load(path: path, replacing: currentResource, generation: generation)
        }
    }
}

extension OpenClawChatWidgetResource {
    fileprivate var hasValidTLSBinding: Bool {
        self.tlsFingerprintSHA256 == nil || self.url.scheme?.lowercased() == "https"
    }
}

#if canImport(WebKit) && (os(iOS) || os(macOS))
enum ChatInlineWidgetResourcePolicy {
    static func allowsStaticResources(contentSecurityPolicy: String?) -> Bool {
        guard let contentSecurityPolicy else { return false }
        let directives = contentSecurityPolicy.split(separator: ";").map { directive in
            directive.split(whereSeparator: \.isWhitespace).map { $0.lowercased() }
        }
        let defaultSource = directives.first { $0.first == "default-src" }?.dropFirst()
        let sandbox = directives.first { $0.first == "sandbox" }?.dropFirst()
        return defaultSource == ["'none'"] && sandbox == ["allow-scripts"]
    }
}

enum ChatInlineWidgetTLSPin {
    static func normalize(_ raw: String) -> String? {
        let stripped = raw.replacingOccurrences(
            of: #"(?i)^sha-?256\s*:?\s*"#,
            with: "",
            options: .regularExpression)
        let normalized = stripped.lowercased().filter(\.isHexDigit)
        return normalized.count == 64 ? normalized : nil
    }

    static func fingerprint(certificateData: Data) -> String {
        SHA256.hash(data: certificateData).map { String(format: "%02x", $0) }.joined()
    }

    static func matches(_ expected: String, trust: SecTrust) -> Bool {
        guard let expected = normalize(expected),
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let certificate = chain.first
        else { return false }
        return self.fingerprint(certificateData: SecCertificateCopyData(certificate) as Data) == expected
    }
}

struct ChatInlineWidgetContentProcessRecovery {
    enum Action: Equatable {
        case reload
        case fail
    }

    private var didReload = false

    mutating func nextAction() -> Action {
        guard !self.didReload else { return .fail }
        self.didReload = true
        return .reload
    }

    mutating func reset() {
        self.didReload = false
    }
}

@MainActor
final class ChatInlineWidgetNavigationDelegate: NSObject, WKNavigationDelegate {
    var resource: OpenClawChatWidgetResource {
        didSet {
            if self.resource != oldValue {
                self.allowsStaticResources = false
                self.contentProcessRecovery.reset()
                self.snapshotCapture.invalidate()
            }
        }
    }

    #if os(iOS)
    fileprivate enum DocumentState { case provisional, committed, failed }
    weak var pageRegistry: ChatInlineWidgetPageRegistry?
    var closeStage: (() -> Void)?
    fileprivate var documentState = DocumentState.provisional {
        // A detached navigation can finish after the reader has stopped scrolling.
        didSet { self.pageRegistry?.retireIneligiblePages() }
    }

    func webView(_: WKWebView, didCommit _: WKNavigation?) {
        self.documentState = .committed
    }
    #endif

    var onFailure: @MainActor @Sendable () -> Void
    var onSnapshot: @MainActor @Sendable (ChatInlineWidgetSnapshotOutcome) -> Void
    private var contentProcessRecovery = ChatInlineWidgetContentProcessRecovery()
    private var allowsStaticResources = false
    let snapshotCapture = ChatInlineWidgetSnapshotCapture()

    init(
        resource: OpenClawChatWidgetResource,
        onFailure: @escaping @MainActor @Sendable () -> Void,
        onSnapshot: @escaping @MainActor @Sendable (ChatInlineWidgetSnapshotOutcome) -> Void)
    {
        self.resource = resource
        self.onFailure = onFailure
        self.onSnapshot = onSnapshot
    }

    private func failNavigation() {
        #if os(iOS)
        self.documentState = .failed
        self.closeStage?()
        #endif
        self.onFailure()
    }

    func webView(
        _: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        guard navigationAction.targetFrame?.isMainFrame != false,
              navigationAction.request.httpMethod?.caseInsensitiveCompare("GET") == .orderedSame,
              let url = navigationAction.request.url,
              self.matchesExpectedDocument(url)
        else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        if navigationResponse.isForMainFrame {
            let response = navigationResponse.response as? HTTPURLResponse
            self.allowsStaticResources = ChatInlineWidgetResourcePolicy.allowsStaticResources(
                contentSecurityPolicy: response?.value(forHTTPHeaderField: "Content-Security-Policy"))
            if let response, response.statusCode >= 400 {
                self.failNavigation()
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation?, withError _: any Error) {
        self.failNavigation()
    }

    func webView(_: WKWebView, didFail _: WKNavigation?, withError _: any Error) {
        self.failNavigation()
    }

    func webView(
        _: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @MainActor @Sendable (
            URLSession.AuthChallengeDisposition,
            URLCredential?) -> Void)
    {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let expectedFingerprint = resource.tlsFingerprintSHA256
        else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        if !self.matchesExpectedProtectionSpace(challenge.protectionSpace), self.allowsStaticResources {
            // The Gateway's response CSP owns static origins; its certificate pin does not cover CDN hosts.
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard self.matchesExpectedProtectionSpace(challenge.protectionSpace),
              let trust = challenge.protectionSpace.serverTrust,
              ChatInlineWidgetTLSPin.matches(expectedFingerprint, trust: trust)
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            self.failNavigation()
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // One same-document recovery handles incidental process loss. A second
        // termination enters the view's bounded capability-refresh/failure path.
        switch self.contentProcessRecovery.nextAction() {
        case .reload:
            webView.load(self.resource.navigationRequest)
        case .fail:
            self.failNavigation()
        }
    }

    private func matchesExpectedDocument(_ candidate: URL) -> Bool {
        guard var expected = URLComponents(url: self.resource.url, resolvingAgainstBaseURL: false),
              var candidate = URLComponents(url: candidate, resolvingAgainstBaseURL: false)
        else { return false }
        expected.fragment = nil
        candidate.fragment = nil
        return expected == candidate
    }

    private func matchesExpectedProtectionSpace(_ protectionSpace: URLProtectionSpace) -> Bool {
        GatewayTLSAuthority(url: self.resource.url)?.matches(
            host: protectionSpace.host,
            port: protectionSpace.port) == true
    }
}

@MainActor
private struct ChatInlineWidgetWebView {
    let widgetID: ChatInlineWidgetID
    #if os(iOS)
    @Environment(\.chatWidgetPages) var pages
    @Environment(\.chatWidgetPresentation) var presentation
    #endif
    let resource: OpenClawChatWidgetResource
    let loadGeneration: UUID
    let allowsScripts: Bool
    let snapshotRequest: ChatInlineWidgetSnapshotRequest?
    let onFailure: @MainActor @Sendable () -> Void
    let onSnapshot: @MainActor @Sendable (ChatInlineWidgetSnapshotOutcome) -> Void

    func makeNavigationDelegate() -> ChatInlineWidgetNavigationDelegate {
        ChatInlineWidgetNavigationDelegate(
            resource: self.resource,
            onFailure: self.onFailure,
            onSnapshot: self.onSnapshot)
    }

    func makeWebView(coordinator: ChatInlineWidgetNavigationDelegate) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = self.allowsScripts
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = coordinator
        webView.allowsLinkPreview = false
        webView.load(self.resource.navigationRequest)
        return webView
    }

    func updateWebView(_ webView: WKWebView, coordinator: ChatInlineWidgetNavigationDelegate) {
        coordinator.onFailure = self.onFailure
        coordinator.onSnapshot = self.onSnapshot
        let needsNavigation = coordinator.resource != self.resource
        coordinator.resource = self.resource
        if needsNavigation {
            webView.load(self.resource.navigationRequest)
        }
        coordinator.snapshotCapture.capture(
            self.snapshotRequest,
            from: webView,
            generation: self.loadGeneration,
            resource: self.resource,
            onSnapshot: coordinator.onSnapshot)
    }

    static func dismantleWebView(_ webView: WKWebView, coordinator: ChatInlineWidgetNavigationDelegate) {
        coordinator.snapshotCapture.invalidate()
        webView.stopLoading()
        webView.navigationDelegate = nil
    }
}

#if os(iOS)
extension EnvironmentValues {
    @Entry var chatWidgetPages: ChatInlineWidgetPageRegistry?
    @Entry fileprivate var chatWidgetPresentation: ChatInlineWidgetPresentation?
}

struct ChatWidgetReaderPosition: Equatable {
    let distanceFromEnd: CGFloat
    let viewportHeight: CGFloat
}

@MainActor
final class ChatInlineWidgetPageRegistry {
    // Two entries cover adjacent cells being replaced in a single List update, without keeping
    // browser history. A completed page stays near its last host for a short scroll back.
    private static let capacity = 2
    private(set) var entries: [ChatInlineWidgetPage] = []
    private var reader = ChatWidgetReaderPosition(distanceFromEnd: 0, viewportHeight: 0)

    func readerMoved(to position: ChatWidgetReaderPosition) {
        self.reader = position
        self.retireIneligiblePages()
    }

    fileprivate func retireIneligiblePages() {
        for index in self.entries.indices.reversed() where self.shouldRetire(self.entries[index]) {
            self.entries.remove(at: index).retireIfDetached()
        }
    }

    private func shouldRetire(_ page: ChatInlineWidgetPage) -> Bool {
        guard !page.isStaged, page.webView.superview == nil else { return false }
        switch page.delegate.documentState {
        case .failed: return true
        case .provisional: return false
        case .committed:
            // Keep the neighboring screenful on either side. Beyond two viewport heights from
            // the last mount the reader has passed the intervening screenful entirely.
            return !page.awaitsRow &&
                abs(self.reader.distanceFromEnd - page.mountedDistanceFromEnd) > 2 * self.reader.viewportHeight
        }
    }

    var scope: ChatInlineWidgetScope? {
        didSet {
            guard self.scope != oldValue else { return }
            self.retirePages { page in
                (page.isStaged || page.awaitsRow) && (self.scope == nil || page.id.scope == self.scope)
            }
        }
    }

    func removeAll() {
        self.retirePages { _ in false }
    }

    private func retirePages(keeping isKept: (ChatInlineWidgetPage) -> Bool) {
        let retired = self.entries.filter { !isKept($0) }
        self.entries.removeAll { !isKept($0) }
        for page in retired {
            page.retireIfDetached()
        }
    }

    fileprivate func page(for widget: ChatInlineWidgetWebView) -> ChatInlineWidgetPage {
        guard widget.widgetID.scope == self.scope else { return ChatInlineWidgetPage(widget) }
        if let index = self.entries.firstIndex(where: { $0.id == widget.widgetID }) {
            let existing = self.entries.remove(at: index)
            if existing.delegate.resource == widget.resource, existing.allowsScripts == widget.allowsScripts,
               existing.delegate.documentState != .failed
            {
                existing.mountedDistanceFromEnd = self.reader.distanceFromEnd
                self.entries.append(existing)
                return existing
            }
            existing.abandon()
        }
        self.trim(to: Self.capacity - 1)
        let page = ChatInlineWidgetPage(widget)
        page.delegate.pageRegistry = self
        page.mountedDistanceFromEnd = self.reader.distanceFromEnd
        self.entries.append(page)
        return page
    }

    fileprivate func remove(_ id: ChatInlineWidgetID) {
        guard let index = self.entries.firstIndex(where: { $0.id == id }) else { return }
        self.entries.remove(at: index).abandon()
    }

    fileprivate func claim(_ page: ChatInlineWidgetPage) {
        guard page.id.scope == self.scope, !self.entries.contains(where: { $0.id == page.id }) else { return }
        self.entries.append(page)
    }

    fileprivate func returned(_ page: ChatInlineWidgetPage) {
        guard let index = self.entries.firstIndex(where: { $0 === page }) else { return }
        self.entries.append(self.entries.remove(at: index))
        self.trim(to: Self.capacity)
    }

    private func trim(to limit: Int) {
        while self.entries.count(where: { !$0.isStaged }) > limit,
              let oldest = self.entries.firstIndex(where: { !$0.isStaged })
        {
            self.entries.remove(at: oldest).retireIfDetached()
        }
    }

    fileprivate func detached(_ page: ChatInlineWidgetPage) {
        if let index = self.entries.firstIndex(where: { $0 === page }) {
            if !self.shouldRetire(page) { return }
            self.entries.remove(at: index)
        }
        page.retireIfDetached()
    }
}

@MainActor
final class ChatInlineWidgetPage {
    var mountedDistanceFromEnd: CGFloat = 0
    private(set) var isStaged = false
    private(set) var awaitsRow = false
    fileprivate(set) weak var inlineHost: ChatInlineWidgetContainer?
    let id: ChatInlineWidgetID
    let allowsScripts: Bool
    let webView: WKWebView
    let delegate: ChatInlineWidgetNavigationDelegate

    fileprivate init(_ widget: ChatInlineWidgetWebView) {
        self.id = widget.widgetID
        self.allowsScripts = widget.allowsScripts
        self.delegate = widget.makeNavigationDelegate()
        self.webView = widget.makeWebView(coordinator: self.delegate)
    }

    private var closeStage: (() -> Void)? {
        get { self.delegate.closeStage }
        set { self.delegate.closeStage = newValue }
    }

    func capture(
        _ action: ChatInlineWidgetSnapshotRequest.Action,
        onSnapshot: @escaping @MainActor @Sendable (ChatInlineWidgetSnapshotOutcome) -> Void)
    {
        let request = ChatInlineWidgetSnapshotRequest(
            action: action,
            generation: UUID(),
            resource: self.delegate.resource)
        self.delegate.snapshotCapture.capture(
            request,
            from: self.webView,
            generation: request.generation,
            resource: request.resource,
            onSnapshot: onSnapshot)
    }

    func attach(to container: ChatInlineWidgetContainer) {
        self.awaitsRow = false
        container.addSubview(self.webView)
        container.setNeedsLayout()
    }

    func stage(onClose close: @escaping () -> Void) {
        self.isStaged = true
        self.closeStage = close
        self.delegate.pageRegistry?.claim(self)
    }

    func returnInline() {
        self.isStaged = false
        self.closeStage = nil
        self.delegate.snapshotCapture.invalidate()
        if let inlineHost {
            self.attach(to: inlineHost)
        } else {
            self.awaitsRow = true
            self.webView.removeFromSuperview()
            self.detach()
        }
        self.delegate.pageRegistry?.returned(self)
    }

    fileprivate func abandon() {
        guard self.isStaged else { return self.retireIfDetached() }
        Task { self.closeStage?() }
    }

    fileprivate func detach() {
        self.delegate.snapshotCapture.invalidate()
        self.delegate.onFailure = {}
        self.delegate.onSnapshot = { _ in }
        if let registry = self.delegate.pageRegistry { registry.detached(self) } else { self.retireIfDetached() }
    }

    func retireIfDetached() {
        guard !self.isStaged, self.webView.superview == nil else { return }
        ChatInlineWidgetWebView.dismantleWebView(self.webView, coordinator: self.delegate)
    }
}

class ChatInlineWidgetContainer: UIView {
    override func layoutSubviews() {
        super.layoutSubviews()
        guard !self.bounds.isEmpty else { return }
        for case let webView as WKWebView in self.subviews {
            webView.frame = self.bounds
        }
    }
}

/// Each representable owns its container. SwiftUI can dismantle the old container after the page
/// has moved into its replacement; that teardown must not cancel the new host's navigation.
@MainActor
private final class ChatInlineWidgetHost: ChatInlineWidgetContainer {
    let page: ChatInlineWidgetPage

    init(page: ChatInlineWidgetPage) {
        self.page = page
        super.init(frame: .zero)
        page.inlineHost = self
        if !page.isStaged { page.attach(to: self) }
    }

    func dismantle() {
        if self.page.inlineHost === self { self.page.inlineHost = nil }
        guard self.page.webView.superview === self else { return }
        self.page.webView.removeFromSuperview()
        self.page.detach()
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
        nil
    }
}

@MainActor
private final class ChatInlineWidgetPresentation {
    weak var host: ChatInlineWidgetHost?
}

extension ChatInlineWidgetWebView: UIViewRepresentable {
    func makeUIView(context _: Context) -> ChatInlineWidgetHost {
        let page = self.pages?.page(for: self) ?? ChatInlineWidgetPage(self)
        if !page.isStaged { page.delegate.snapshotCapture.invalidate() }
        let host = ChatInlineWidgetHost(page: page)
        self.presentation?.host = host
        return host
    }

    func updateUIView(_ host: ChatInlineWidgetHost, context _: Context) {
        if host.page.inlineHost === host { host.page.delegate.onFailure = self.onFailure }
        guard host.page.webView.superview === host else { return }
        self.updateWebView(host.page.webView, coordinator: host.page.delegate)
    }

    static func dismantleUIView(_ host: ChatInlineWidgetHost, coordinator _: Void) {
        host.dismantle()
    }
}
#elseif os(macOS)
extension ChatInlineWidgetWebView: NSViewRepresentable {
    func makeCoordinator() -> ChatInlineWidgetNavigationDelegate {
        self.makeNavigationDelegate()
    }

    func makeNSView(context: Context) -> WKWebView {
        self.makeWebView(coordinator: context.coordinator)
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        self.updateWebView(webView, coordinator: context.coordinator)
    }

    static func dismantleNSView(_ webView: WKWebView, coordinator: ChatInlineWidgetNavigationDelegate) {
        self.dismantleWebView(webView, coordinator: coordinator)
    }
}
#endif

#if os(iOS)
struct ChatInlineWidgetSharedImage: Identifiable {
    let id = UUID()
    let image: UIImage
}

struct ChatInlineWidgetShareSheet: UIViewControllerRepresentable {
    let image: UIImage

    func makeUIViewController(context _: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [self.image], applicationActivities: nil)
    }

    func updateUIViewController(_: UIActivityViewController, context _: Context) {}
}
#elseif os(macOS)
extension NSImage {
    fileprivate var chatInlineWidgetPNGData: Data? {
        guard let tiffRepresentation,
              let representation = NSBitmapImageRep(data: tiffRepresentation)
        else { return nil }
        return representation.representation(using: .png, properties: [:])
    }
}
#endif
#endif
