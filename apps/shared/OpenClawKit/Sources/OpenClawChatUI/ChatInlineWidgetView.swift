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
            if let title = self.preview.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                Text(title)
                    .font(OpenClawChatTypography.footnote)
                    .fontWeight(.semibold)
                    .foregroundStyle(OpenClawChatTheme.muted)
            }

            #if canImport(WebKit) && (os(iOS) || os(macOS))
            if let browserUnavailableReason {
                Text(browserUnavailableReason)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.muted)
            } else if let resolvedResource {
                self.renderedWidget(resource: resolvedResource)
            } else if self.unavailable {
                Text("Widget unavailable")
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.muted)
            } else {
                ProgressView()
                    .controlSize(.small)
                    .frame(maxWidth: .infinity, minHeight: 44)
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
    private func renderedWidget(resource: OpenClawChatWidgetResource) -> some View {
        ChatInlineWidgetWebView(
            widgetID: self.widgetID,
            resource: resource,
            loadGeneration: self.loadGeneration,
            allowsScripts: self.preview.sandbox == "scripts",
            snapshotRequest: self.snapshotRequest,
            onFailure: { self.handleLoadFailure(resource: resource) },
            onSnapshot: self.handleSnapshot)
            .id([
                resource.url.absoluteString,
                resource.tlsFingerprintSHA256 ?? "",
                self.preview.sandbox ?? "",
            ].joined(separator: "\u{0}"))
            .frame(height: self.preview.inlineWidgetHeight)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(OpenClawChatTheme.muted.opacity(0.24), lineWidth: 1)
            }
            .contentShape(Rectangle())
            .chatActionContextMenu {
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
private final class ChatInlineWidgetNavigationDelegate: NSObject, WKNavigationDelegate {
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
            webView.load(URLRequest(url: self.resource.url, cachePolicy: .reloadIgnoringLocalCacheData))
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
        webView.load(URLRequest(url: self.resource.url, cachePolicy: .reloadIgnoringLocalCacheData))
        return webView
    }

    func updateWebView(_ webView: WKWebView, coordinator: ChatInlineWidgetNavigationDelegate) {
        coordinator.onFailure = self.onFailure
        coordinator.onSnapshot = self.onSnapshot
        let needsNavigation = coordinator.resource != self.resource
        coordinator.resource = self.resource
        if needsNavigation {
            webView.load(URLRequest(url: self.resource.url, cachePolicy: .reloadIgnoringLocalCacheData))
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
    private var entries: [ChatInlineWidgetPage] = []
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
        guard page.webView.superview == nil else { return false }
        switch page.delegate.documentState {
        case .failed: return true
        case .provisional: return false
        case .committed:
            // Keep the neighboring screenful on either side. Beyond two viewport heights from
            // the last mount the reader has passed the intervening screenful entirely.
            return abs(self.reader.distanceFromEnd - page.mountedDistanceFromEnd) > 2 * self.reader.viewportHeight
        }
    }

    var scope: ChatInlineWidgetScope? {
        didSet {
            guard self.scope != oldValue else { return }
            for page in self.entries {
                page.retireIfDetached()
            }
            self.entries.removeAll()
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
            existing.retireIfDetached()
        }
        if self.entries.count == Self.capacity { self.entries.removeFirst().retireIfDetached() }
        let page = ChatInlineWidgetPage(widget)
        page.delegate.pageRegistry = self
        page.mountedDistanceFromEnd = self.reader.distanceFromEnd
        self.entries.append(page)
        return page
    }

    fileprivate func remove(_ id: ChatInlineWidgetID) {
        guard let index = self.entries.firstIndex(where: { $0.id == id }) else { return }
        self.entries.remove(at: index).retireIfDetached()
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
private final class ChatInlineWidgetPage {
    var mountedDistanceFromEnd: CGFloat = 0
    let id: ChatInlineWidgetID
    let allowsScripts: Bool
    let webView: WKWebView
    let delegate: ChatInlineWidgetNavigationDelegate

    init(_ widget: ChatInlineWidgetWebView) {
        self.id = widget.widgetID
        self.allowsScripts = widget.allowsScripts
        self.delegate = widget.makeNavigationDelegate()
        self.webView = widget.makeWebView(coordinator: self.delegate)
    }

    func retireIfDetached() {
        guard self.webView.superview == nil else { return }
        ChatInlineWidgetWebView.dismantleWebView(self.webView, coordinator: self.delegate)
    }
}

/// Each representable owns its container. SwiftUI can dismantle the old container after the page
/// has moved into its replacement; that teardown must not cancel the new host's navigation.
@MainActor
private final class ChatInlineWidgetHost: UIView {
    let page: ChatInlineWidgetPage
    weak var registry: ChatInlineWidgetPageRegistry?

    init(page: ChatInlineWidgetPage, registry: ChatInlineWidgetPageRegistry?) {
        self.page = page
        self.registry = registry
        super.init(frame: .zero)
        page.webView.frame = self.bounds
        page.webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.addSubview(page.webView)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
        nil
    }
}

extension ChatInlineWidgetWebView: UIViewRepresentable {
    func makeUIView(context _: Context) -> ChatInlineWidgetHost {
        let page = self.pages?.page(for: self) ?? ChatInlineWidgetPage(self)
        page.delegate.snapshotCapture.invalidate()
        return ChatInlineWidgetHost(page: page, registry: self.pages)
    }

    func updateUIView(_ host: ChatInlineWidgetHost, context _: Context) {
        guard host.page.webView.superview === host else { return }
        self.updateWebView(host.page.webView, coordinator: host.page.delegate)
    }

    static func dismantleUIView(_ host: ChatInlineWidgetHost, coordinator _: Void) {
        let page = host.page
        guard page.webView.superview === host else { return }
        page.webView.removeFromSuperview()
        page.delegate.snapshotCapture.invalidate()
        page.delegate.onFailure = {}
        page.delegate.onSnapshot = { _ in }
        if let registry = host.registry { registry.detached(page) } else { page.retireIfDetached() }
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
private struct ChatInlineWidgetSharedImage: Identifiable {
    let id = UUID()
    let image: UIImage
}

private struct ChatInlineWidgetShareSheet: UIViewControllerRepresentable {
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
