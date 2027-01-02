import Foundation
import OpenClawKit

// NOTE: keep this file lightweight; decode must be resilient to varying transcript formats.

#if canImport(AppKit)
import AppKit

public typealias OpenClawPlatformImage = NSImage
#elseif canImport(UIKit)
import UIKit

public typealias OpenClawPlatformImage = UIImage
#endif

public enum OpenClawChatCommandFilter: String, CaseIterable, Sendable {
    case all = "All"
    case commands = "Commands"
    case skills = "Skills"
}

public struct OpenClawChatCommandChoice: Identifiable, Hashable, Sendable {
    public enum Source: String, Sendable {
        case command
        case skill
        case plugin
        case unknown
    }

    public let id: String
    public let name: String
    public let textAliases: [String]
    public let description: String
    public let source: Source
    public let acceptsArgs: Bool

    public init(
        id: String,
        name: String,
        textAliases: [String],
        description: String,
        source: Source,
        acceptsArgs: Bool)
    {
        self.id = id
        self.name = name
        self.textAliases = textAliases
        self.description = description
        self.source = source
        self.acceptsArgs = acceptsArgs
    }

    public var preferredInvocation: String {
        self.textAliases.first { $0.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") }
            ?? "/\(self.name)"
    }

    public var displayInvocation: String {
        self.preferredInvocation.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct OpenClawChatUsageCost: Codable, Hashable, Sendable {
    public let input: Double?
    public let output: Double?
    public let cacheRead: Double?
    public let cacheWrite: Double?
    public let total: Double?
}

/// Latest model call's context snapshot. Only an available marker decodes; an
/// unavailable or unknown state reads as no marker.
public struct OpenClawChatUsageContextSnapshot: Codable, Hashable, Sendable {
    public enum State: String, Codable, Sendable {
        case available
    }

    public let state: State
    public let promptTokens: Int
    public let totalTokens: Int
}

public struct OpenClawChatUsage: Codable, Hashable, Sendable {
    public let input: Int?
    public let output: Int?
    public let cacheRead: Int?
    public let cacheWrite: Int?
    public let cost: OpenClawChatUsageCost?
    public let total: Int?
    /// Counters can cover a whole multi-call turn; context readers size the window from this.
    public let contextUsage: OpenClawChatUsageContextSnapshot?

    private enum DecodingKeys: String, CodingKey {
        case input
        case output
        case cacheRead
        case cacheWrite
        case cost
        case total
        case totalTokens
        case contextUsage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DecodingKeys.self)
        self.input = try container.decodeIfPresent(Int.self, forKey: .input)
        self.output = try container.decodeIfPresent(Int.self, forKey: .output)
        self.cacheRead = try container.decodeIfPresent(Int.self, forKey: .cacheRead)
        self.cacheWrite = try container.decodeIfPresent(Int.self, forKey: .cacheWrite)
        self.cost = try container.decodeIfPresent(OpenClawChatUsageCost.self, forKey: .cost)
        self.total =
            try container.decodeIfPresent(Int.self, forKey: .total) ??
            container.decodeIfPresent(Int.self, forKey: .totalTokens)
        // A malformed marker must not fail the message; readers fall back to the counters.
        self.contextUsage = try? container.decodeIfPresent(
            OpenClawChatUsageContextSnapshot.self,
            forKey: .contextUsage)
    }
}

public enum OpenClawChatPlaybackMode: String, Codable, Hashable, Sendable {
    case native
    case transcode
}

public struct OpenClawChatMessageContent: Codable, Hashable, Sendable {
    public let type: String?
    public internal(set) var text: String?
    public let textSignature: String?
    public let thinking: String?
    public internal(set) var thinkingSignature: String?
    public let mimeType: String?
    public let fileName: String?
    private(set) var attachmentErrorCode: String?
    public let artifactId: String?
    public internal(set) var url: String?
    public internal(set) var openUrl: String?
    public let alt: String?
    public let width: Int?
    public let height: Int?
    public let sizeBytes: Int?
    public internal(set) var durationSeconds: Double?
    public internal(set) var playback: OpenClawChatPlaybackMode?
    #if os(iOS)
    private(set) var pluginId: String?
    private(set) var packageName: String?
    private(set) var displayName: String?
    private(set) var status: String?
    private(set) var error: String?
    #endif
    private var payload: ContentPayload?
    public internal(set) var content: AnyCodable? {
        get { self.payload?.wireValue }
        set { self.payload = newValue.map(ContentPayload.wire) }
    }

    public internal(set) var preview: OpenClawChatCanvasPreview?

    private enum ContentPayload: Encodable, Hashable, Sendable {
        case wire(AnyCodable)
        #if os(iOS)
        case localImage(Data)
        case localFile(Data)

        static func == (lhs: Self, rhs: Self) -> Bool {
            switch (lhs, rhs) {
            case let (.localImage(a), .localImage(b)), let (.localFile(a), .localFile(b)): a == b
            case (.localImage, _), (_, .localImage): false
            default: lhs.wireValue == rhs.wireValue
            }
        }

        func hash(into hasher: inout Hasher) {
            if case let .localImage(bytes) = self {
                hasher.combine(bytes)
            } else {
                hasher.combine(self.wireValue)
            }
        }
        #endif

        var wireValue: AnyCodable {
            switch self {
            case let .wire(value): value
            #if os(iOS)
            case let .localImage(bytes), let .localFile(bytes): AnyCodable(bytes.base64EncodedString())
            #endif
            }
        }

        func encode(to encoder: Encoder) throws {
            try self.wireValue.encode(to: encoder)
        }
    }

    #if os(iOS)
    var photoPreviewID: String?

    var localImageData: Data? {
        if case let .localImage(bytes) = self.payload { return bytes }
        return nil
    }

    var hasInlineImagePayload: Bool {
        switch self.payload {
        case .localImage: true
        case .localFile: false
        case let .wire(value): value.stringValue?.isEmpty == false
        case nil: false
        }
    }

    fileprivate mutating func prepareLocalImage() {
        guard self.mediaKind == .image, OpenClawChatInboundMedia.canonicalSource(self.url) == nil,
              case let .wire(value) = self.payload, let text = value.stringValue, !text.isEmpty,
              let bytes = Data(base64Encoded: text)
        else { return }
        self.payload = .localImage(bytes)
        self.photoPreviewID = UUID().uuidString
    }
    #endif

    mutating func restorePendingImage(from photo: Self) {
        if OpenClawChatInboundMedia.canonicalSource(self.url) == nil {
            self = photo
        } else if self.payload == nil {
            self.payload = photo.payload
            #if os(iOS)
            self.photoPreviewID = photo.photoPreviewID
            #endif
        }
    }

    static func sentAttachment(
        type: String,
        mimeType: String,
        fileName: String,
        data: Data,
        durationSeconds: Double?,
        encoded: String? = nil,
        attachmentID: UUID = UUID()) -> Self
    {
        var block = Self(
            type: type,
            mimeType: mimeType,
            fileName: fileName,
            sizeBytes: data.count,
            durationSeconds: durationSeconds)
        #if os(iOS)
        if !data.isEmpty {
            if block.mediaKind == .image { block.photoPreviewID = attachmentID.uuidString }
            block.payload = block.mediaKind == .image ? .localImage(data) : .localFile(data)
            return block
        }
        #endif
        block.payload = .wire(AnyCodable(encoded ?? data.base64EncodedString()))
        return block
    }

    // Tool-call fields (when `type == "toolCall"` or similar)
    public internal(set) var runId: String?
    public let id: String?
    public let name: String?
    public internal(set) var arguments: AnyCodable?
    public internal(set) var details: AnyCodable?
    public let isError: Bool?
    /// Exec outcome from the block's own `exitCode`/`exit_code`, else its `details` (web `tool-cards.ts:132-141`).
    public internal(set) var exitCode: Int?
    /// The dispatcher call a nested tool row carries (`openclaw.nested-tool.v1`): both record one invocation.
    public internal(set) var parentToolCallId: String?

    private var kind: String?

    var pluginRecommendation: (id: String, name: String)? {
        #if os(iOS)
        guard self.type == "clawhub", self.kind == "plugin", let id, id.hasPrefix("ch_"),
              (4...512).contains(id.utf8.count), id.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45
              }), let name, (1...120).contains(name.count) else { return nil }
        return (id, name)
        #else
        return nil
        #endif
    }

    var isToolCall: Bool {
        ["toolcall", "tool_call", "tooluse", "tool_use"].contains(self.type?.lowercased() ?? "") ||
            (self.name != nil && self.arguments != nil)
    }

    var isToolResult: Bool {
        ["toolresult", "tool_result"].contains(self.type?.lowercased() ?? "")
    }

    /// Gateway media and historical file attachments must stay visible in both chat and exports.
    var isInlineAttachment: Bool {
        switch self.type?.lowercased() {
        case "file", "attachment", "attachment_error", "image", "audio", "video":
            true
        default:
            false
        }
    }

    var attachmentFailureReason: String? {
        switch self.attachmentErrorCode {
        case nil: nil
        case "file-not-found": String(localized: "File not found")
        case "file-too-large": String(localized: "File too large")
        case "unsupported-format": String(localized: "Unsupported format")
        case "invalid-reference": String(localized: "Invalid path or URL")
        default: String(localized: "Not sent")
        }
    }

    var mediaKind: OpenClawChatMediaKind? {
        let normalizedType = self.type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalizedType == "attachment_error" { return nil }
        switch normalizedType {
        case "image": return .image
        case "audio": return .audio
        case "video": return .video
        default: break
        }
        let normalizedMIME = self.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalizedMIME?.hasPrefix("image/") == true { return .image }
        if normalizedMIME?.hasPrefix("audio/") == true { return .audio }
        if normalizedMIME?.hasPrefix("video/") == true { return .video }
        return self.isInlineAttachment ? .file : nil
    }

    public init(
        type: String?,
        text: String? = nil,
        textSignature: String? = nil,
        thinking: String? = nil,
        thinkingSignature: String? = nil,
        mimeType: String? = nil,
        fileName: String? = nil,
        artifactId: String? = nil,
        url: String? = nil,
        openUrl: String? = nil,
        alt: String? = nil,
        width: Int? = nil,
        height: Int? = nil,
        sizeBytes: Int? = nil,
        durationSeconds: Double? = nil,
        playback: OpenClawChatPlaybackMode? = nil,
        content: AnyCodable? = nil,
        preview: OpenClawChatCanvasPreview? = nil,
        id: String? = nil,
        name: String? = nil,
        arguments: AnyCodable? = nil,
        details: AnyCodable? = nil,
        isError: Bool? = nil,
        runId: String? = nil,
        exitCode: Int? = nil)
    {
        self.runId = runId
        self.type = type
        self.text = text
        self.textSignature = textSignature
        self.thinking = thinking
        self.thinkingSignature = thinkingSignature
        self.mimeType = mimeType
        self.fileName = fileName
        self.artifactId = artifactId
        self.url = url
        self.openUrl = openUrl
        self.alt = alt
        self.width = width
        self.height = height
        self.sizeBytes = sizeBytes
        self.durationSeconds = durationSeconds
        self.playback = playback
        self.payload = content.map(ContentPayload.wire)
        self.preview = preview
        self.id = id
        self.name = name
        self.arguments = arguments
        self.details = details
        self.isError = isError
        self.exitCode = exitCode
    }

    private struct AttachmentEnvelope: Decodable {
        let code: String?
        let artifactId: String?
        let label: String?
        let mimeType: String?
        let sizeBytes: Int?
        let url: String?
    }

    private enum CodingKeys: String, CodingKey {
        case type, text, textSignature, thinking, thinkingSignature, mimeType, fileName, artifactId, url, openUrl
        case alt, width, height, sizeBytes, durationSeconds, playback, preview, runId, id, name, arguments, details
        case isError, exitCode, parentToolCallId, kind, attachmentErrorCode
        #if os(iOS)
        case pluginId, packageName, displayName, status, error
        #endif
        case payload = "content"
    }

    private enum DecodingKeys: String, CodingKey {
        case attachment, kind, attachmentErrorCode
        #if os(iOS)
        case pluginId, packageName, displayName, status, error, registryId, iconUrl, official
        #endif
        case type
        case text
        case textSignature
        case thinking
        case thinkingSignature
        case mimeType
        case fileName
        case artifactId
        case url
        case openUrl
        case alt
        case width
        case height
        case sizeBytes
        case durationSeconds
        case durationMs
        case playback
        case content
        case preview
        case id
        case name
        case arguments
        case args
        case input
        case runId
        case toolUseId
        case tool_use_id
        case toolCallId
        case tool_call_id
        case details
        case isError
        case is_error
        case exitCode
        case exit_code
        case parentToolCallId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DecodingKeys.self)
        self.type = try container.decodeIfPresent(String.self, forKey: .type)
        self.kind = self.type == "clawhub" ? try? container.decode(String.self, forKey: .kind) : nil
        self.text = try container.decodeIfPresent(String.self, forKey: .text)
        self.textSignature = try container.decodeIfPresent(String.self, forKey: .textSignature)
        self.thinking = try container.decodeIfPresent(String.self, forKey: .thinking)
        self.thinkingSignature = try container.decodeIfPresent(String.self, forKey: .thinkingSignature)
        let attachment = self.type == "attachment" || self.type == "attachment_error"
            ? try container.decodeIfPresent(AttachmentEnvelope.self, forKey: .attachment) : nil
        if self.type == "attachment_error" {
            self.attachmentErrorCode = try attachment?.code ?? container.decodeIfPresent(
                String.self, forKey: .attachmentErrorCode) ?? "delivery-failed"
        }
        self.mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType) ?? attachment?.mimeType
        self.fileName = try container.decodeIfPresent(String.self, forKey: .fileName) ?? attachment?.label
        let decodedURL = try container.decodeIfPresent(String.self, forKey: .url) ?? attachment?.url
        self.url = decodedURL
        self.openUrl = try container.decodeIfPresent(String.self, forKey: .openUrl)
        self.artifactId = try container.decodeIfPresent(String.self, forKey: .artifactId)
            ?? attachment?.artifactId
            ?? Self.managedArtifactId(
                from: decodedURL,
                type: self.type,
                mimeType: self.mimeType)
        self.alt = try container.decodeIfPresent(String.self, forKey: .alt)
        self.width = try container.decodeIfPresent(Int.self, forKey: .width)
        self.height = try container.decodeIfPresent(Int.self, forKey: .height)
        self.sizeBytes = try container.decodeIfPresent(Int.self, forKey: .sizeBytes) ?? attachment?.sizeBytes
        self.durationSeconds = try container.decodeIfPresent(Double.self, forKey: .durationSeconds)
            ?? container.decodeIfPresent(Double.self, forKey: .durationMs).map { $0 / 1000 }
        self.playback = try container.decodeIfPresent(OpenClawChatPlaybackMode.self, forKey: .playback)
        self.runId = try container.decodeIfPresent(String.self, forKey: .runId)
        self.id = try [DecodingKeys.id, .tool_call_id, .toolCallId, .tool_use_id, .toolUseId]
            .compactMap { key in
                try container.decodeIfPresent(String.self, forKey: key)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
            }
            .first { !$0.isEmpty }
        self.name = try container.decodeIfPresent(String.self, forKey: .name)
        self.arguments = try container.decodeIfPresent(AnyCodable.self, forKey: .arguments)
            ?? container.decodeIfPresent(AnyCodable.self, forKey: .args)
            ?? container.decodeIfPresent(AnyCodable.self, forKey: .input)
        self.details = try container.decodeIfPresent(AnyCodable.self, forKey: .details)
        self.isError = try container.decodeIfPresent(Bool.self, forKey: .isError) ??
            container.decodeIfPresent(Bool.self, forKey: .is_error)
        self.exitCode = (try? container.decodeIfPresent(AnyCodable.self, forKey: .exitCode))?.intValue
            ?? (try? container.decodeIfPresent(AnyCodable.self, forKey: .exit_code))?.intValue
            ?? Self.exitCode(in: self.details)
        self.preview = try container.decodeIfPresent(OpenClawChatCanvasPreview.self, forKey: .preview)
        self.parentToolCallId = ChatPayloadDecoding.trimmedNonEmptyString(
            try? container.decodeIfPresent(String.self, forKey: .parentToolCallId))

        self.payload = try container.decodeIfPresent(AnyCodable.self, forKey: .content).map(ContentPayload.wire)
        #if os(iOS)
        if self.type == "template_plugin_install" {
            try? self.decodeTemplatePlugin(from: container)
        }
        #endif
    }

    #if os(iOS)
    private mutating func decodeTemplatePlugin(from container: KeyedDecodingContainer<DecodingKeys>) throws {
        func required(_ key: DecodingKeys) throws -> String? {
            try ChatPayloadDecoding.trimmedNonEmptyString(container.decode(String.self, forKey: key))
        }
        let status = try container.decode(String.self, forKey: .status)
        guard let pluginId = try required(.pluginId), let packageName = try required(.packageName),
              let name = try required(.displayName),
              status == "installed" || status == "error" else { return }
        for key in [DecodingKeys.registryId, .iconUrl] where container.contains(key) {
            _ = try container.decode(String.self, forKey: key)
        }
        if container.contains(.official) { _ = try container.decode(Bool.self, forKey: .official) }
        let error = container.contains(.error) ? try container.decode(String.self, forKey: .error) : nil
        self.pluginId = pluginId
        self.packageName = packageName
        self.displayName = name
        self.status = status
        self.error = ChatPayloadDecoding.trimmedNonEmptyString(error)
    }
    #endif

    /// Integer `exitCode`/`exit_code` of a tool result's details record.
    static func exitCode(in details: AnyCodable?) -> Int? {
        guard let record = details?.dictionaryValue else { return nil }
        return (record["exitCode"] ?? record["exit_code"])?.intValue
    }

    private static func managedArtifactId(
        from rawURL: String?,
        type: String?,
        mimeType: String?) -> String?
    {
        guard let rawURL,
              let components = URLComponents(string: rawURL),
              components.scheme == nil,
              components.host == nil
        else { return nil }
        let segments = components.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true)
        guard segments.count == 7,
              segments[0...3] == ["api", "chat", "media", "outgoing"],
              segments[6] == "full",
              let attachmentId = UUID(uuidString: String(segments[5]))?.uuidString.lowercased()
        else { return nil }
        let normalizedType = type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedMIME = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isImage = normalizedType == "image" || normalizedMIME?.hasPrefix("image/") == true
        let prefix = if !isImage,
                        ["audio", "video", "file", "attachment"].contains(normalizedType ?? "") ||
                        normalizedMIME?.hasPrefix("audio/") == true ||
                        normalizedMIME?.hasPrefix("video/") == true
        {
            "artifact_managed_media_"
        } else {
            "artifact_managed_image_"
        }
        return prefix + attachmentId
    }
}

public struct OpenClawChatCanvasPreview: Codable, Hashable, Sendable {
    public let kind: String?
    public let surface: String?
    public let render: String?
    public let title: String?
    public let preferredHeight: Double?
    public let url: String?
    public let viewId: String?
    public let sandbox: String?
    var mcpApp: AnyCodable?

    public var inlineWidgetPath: String? {
        guard self.kind == "canvas",
              self.surface == "assistant_message",
              self.render == "url",
              self.sandbox == "scripts" || self.sandbox == "strict",
              let url = self.url?.trimmingCharacters(in: .whitespacesAndNewlines),
              OpenClawChatWidgetURLResolver.supportsTarget(url)
        else { return nil }
        return url
    }

    public var inlineWidgetHeight: Double {
        min(max(self.preferredHeight ?? 320, 160), 1200)
    }
}

public struct OpenClawChatInputProvenance: Codable, Hashable, Sendable {
    public let kind: String
    public let originSessionId: String?
    public let sourceSessionKey: String?
    public let sourceChannel: String?
    public let sourceTool: String?
    public let jobId: String?
    public let runId: String?

    // periphery:ignore - package tests construct provenance fixtures; app consumers decode this payload.
    public init(
        kind: String,
        originSessionId: String? = nil,
        sourceSessionKey: String? = nil,
        sourceChannel: String? = nil,
        sourceTool: String? = nil,
        jobId: String? = nil,
        runId: String? = nil)
    {
        self.jobId = jobId
        self.runId = runId
        self.kind = kind
        self.originSessionId = originSessionId
        self.sourceSessionKey = sourceSessionKey
        self.sourceChannel = sourceChannel
        self.sourceTool = sourceTool
    }
}

public struct OpenClawChatHistoryMarker: Codable, Hashable, Sendable {
    public let kind: String
    public let id: String?
    public let tokensBefore: Double?
    public let tokensAfter: Double?

    var idle: Bool?

    public init(kind: String, id: String? = nil, tokensBefore: Double? = nil, tokensAfter: Double? = nil) {
        self.kind = kind
        self.id = id
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
    }
}

public struct OpenClawChatStreamFallback: Codable, Hashable, Sendable {
    public let source: String?
    public let itemId: String?
    public let runId: String?

    init(source: String, itemId: String, runId: String) {
        self.source = source
        self.itemId = itemId
        self.runId = runId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.source = try? container.decodeIfPresent(String.self, forKey: .source)
        self.itemId = try? container.decodeIfPresent(String.self, forKey: .itemId)
        self.runId = try? container.decodeIfPresent(String.self, forKey: .runId)
    }
}

public struct OpenClawChatMessage: Codable, Hashable, Identifiable, Sendable {
    struct MediaFact: Codable, Hashable, Sendable {
        let path: String?
        let url: String?
        let contentType: String?
        let kind: String?
        let fileName: String?
        let sizeBytes: Int?
        let durationMs: Double?
        let width: Int?
        let height: Int?

        var attachment: OpenClawChatMessageContent? {
            guard let source = self.path ?? self.url, !source.isEmpty else { return nil }
            return OpenClawChatMessageContent(
                type: ["image", "audio", "video"].contains(self.kind ?? "") ? self.kind : "file",
                mimeType: self.contentType,
                fileName: self.fileName ?? URL(string: source)?.lastPathComponent,
                url: source,
                width: self.width,
                height: self.height,
                sizeBytes: self.sizeBytes,
                durationSeconds: self.durationMs.map { $0 / 1000 })
        }
    }

    struct MediaImageLayout: Codable, Hashable, Sendable {
        struct Slot: Codable, Hashable, Sendable {
            let kind: String
            let factIndex: Int?
        }

        let slots: [Slot]
    }

    struct OpenClawMetadata: Codable, Hashable, Sendable {
        let kind: String?
        let id: String?
        let runId: String?
        let turnBoundary: Bool?
        let steerTargetRunId: String?
        let idempotencyKey: String?
        let truncated: Bool?
        let reason: String?
        let tokensBefore: Double?
        let tokensAfter: Double?
        struct TranscriptPosition: Codable, Hashable, Sendable {
            let inherited: Bool?
        }

        var transcriptPosition: TranscriptPosition?
        var catalogSource: Bool?
        var catalogTruncated: Bool?
        var importedFrom: String?
        var senderIdentity: AnyCodable?
        var senderId: String?
        var senderName: String?
        var senderUsername: String?
        var senderProfileAvatarUrl: String?
        var transport: AnyCodable?
        var media: [MediaFact?]?
        var mediaImageLayout: MediaImageLayout?
        /// Transcript sequence: the fallback history row identity when `id` is absent
        /// (web `lib/chat/history-message-identity.ts:57-73`).
        var seq: Int?
        /// When the Gateway recorded the row; run durations end here (web `chat-turn-presentation.ts:198-249`).
        var recordTimestampMs: Double?
        /// What woke a row that resumes this session's own work (web `chat-turn-boundary.ts:91-99`).
        var continuation: Continuation?
        var contextHandoff: ContextHandoff?
        var lateMedia: Bool?
        var idle: Bool?
        /// People this message names, as the sender picked them (`chat.send` `mentions`).
        var humanMentions: [OpenClawChatHumanMention]?
        var appContext: [AppContextItem]?

        struct AppContextItem: Codable, Hashable, Sendable {
            let title: String
            let icon: String?
        }

        /// The message this one answers, as `chat.send` recorded it (web `message-normalizer.ts`).
        var replyToId: String?
        /// What the Gateway knew about that message when it recorded the reply.
        var replyToPreview: ReplyPreview?
        var replyToMessage: ReplyToMessage?

        struct ReplyToMessage: Codable, Hashable, Sendable {
            let ok: Bool
            let message: Original

            struct Original: Codable, Hashable, Sendable {
                let role: String
                let metadata: ChatReplyAuthor

                enum CodingKeys: String, CodingKey {
                    case role
                    case metadata = "__openclaw"
                }
            }
        }

        struct Continuation: Codable, Hashable, Sendable {
            let source: String?
        }

        struct ContextHandoff: Codable, Hashable, Sendable {
            let idle: Bool?
            let promptTokensBefore: Double?
        }

        struct ReplyPreview: Codable, Hashable, Sendable {
            let text: String?
            let senderLabel: String?
        }
    }

    @dynamicMemberLookup
    indirect enum SourceMetadata: Hashable, Sendable {
        case fields(OpenClawMetadata)

        subscript<Value>(dynamicMember path: KeyPath<OpenClawMetadata, Value>) -> Value {
            switch self {
            case let .fields(metadata): metadata[keyPath: path]
            }
        }
    }

    let sourceMetadata: SourceMetadata?
    var isInheritedContext: Bool {
        self.sourceMetadata?.transcriptPosition?.inherited == true
    }

    var isCatalogTruncated: Bool {
        self.sourceMetadata?.catalogSource == true && self.sourceMetadata?.catalogTruncated == true
    }

    var isOversizedPlaceholder: Bool {
        self.isTruncated && self.sourceMetadata?.reason == "oversized"
    }

    var senderLabel: String?
    var senderSession: AnyCodable?

    struct Automation: Codable, Hashable, Sendable {
        let kind: String
        let jobId: String
        let runId: String
    }

    private(set) var openclawAutomation: Automation?
    public internal(set) var model: String?
    /// Which provider and served model answered, as the Gateway recorded them (web isRecordedOpenAIModel).
    var provider: String?
    var responseModel: String?
    private(set) var modelFallback: ChatModelFallback?

    /// Connection-owned display. Encoding always uses the canonical redacted content.
    var privateCommandRedactedContent: [OpenClawChatMessageContent]?

    var retiringPrivateCommandDisplay: Self {
        guard let canonical = self.privateCommandRedactedContent else { return self }
        var result = self
        result.content = canonical
        result.privateCommandRedactedContent = nil
        return result
    }

    // Transient projection fields; deliberately absent from CodingKeys.
    var presentationHasLiveRefusedReview = false
    var presentationBlockIndex: Int?
    var presentationOwnsFooter = true
    var isTransientNarration = false
    var presentationCompletedReply: Bool?
    var presentationRecordedToolResults: [OpenClawChatMessageContent] = []
    /// Saved text an older Gateway's stop repeated and this row leaves out.
    var removedSavedText: [String]?
    public var id: UUID = .init()
    public var transcriptMessageID: String?
    public var activity: [OpenClawAgentActivityItem]?
    public internal(set) var transcriptRunID: String?
    /// Children a settle receipt recorded as finished (top-level `subagentCompletions`).
    var subagentCompletions: [ChatSubagentCompletion]?
    public var isTruncated = false
    public internal(set) var role: String
    #if os(iOS)
    var presentationHidesWork = false
    var installerAutomationReceipt: ChatAutomationReceipt?
    var createdAutomations: [OpenClawCreatedAutomation]?
    var presentationMCPConnectActions: [ChatMCPConnectAction] = []
    private var decodedNestedToolActivity = false
    #endif

    var isNestedToolActivity: Bool {
        #if os(iOS)
        self.role == "custom" && self.decodedNestedToolActivity
        #else
        false
        #endif
    }

    public let phase: String?
    public internal(set) var turnBoundary: Bool?
    public let steerTargetRunID: String?
    public let streamFallback: OpenClawChatStreamFallback?
    public internal(set) var content: [OpenClawChatMessageContent]
    public internal(set) var timestamp: Double?
    public internal(set) var idempotencyKey: String?
    public internal(set) var toolCallId: String?
    public internal(set) var toolName: String?
    public let usage: OpenClawChatUsage?
    public let stopReason: String?
    public let errorMessage: String?
    public internal(set) var details: AnyCodable?
    private(set) var runFailureNotice: AnyCodable?
    #if os(macOS)

    var desktopFailureSummary: String? {
        guard self.role == "custom",
              let notice = self.runFailureNotice?.dictionaryValue,
              ChatPayloadDecoding.trimmedNonEmptyString(notice["runId"]?.stringValue) != nil,
              ChatPayloadDecoding.trimmedNonEmptyString(notice["summary"]?.stringValue) != nil
        else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(notice["desktopSummary"]?.stringValue)
    }
    #endif
    public internal(set) var isError: Bool?
    public internal(set) var provenance: OpenClawChatInputProvenance?
    public internal(set) var historyMarker: OpenClawChatHistoryMarker?
    /// Top-level marker of `role: "custom"` rows, e.g. `run-failed-before-reply`.
    public internal(set) var customType: String?
    /// The owner stopped this reply: top-level `openclawAbort.aborted == true` (web `chat-assistant-reply.ts:35-44`).
    public internal(set) var isOwnerAborted = false

    var isToolResult: Bool {
        ["toolresult", "tool_result"].contains(self.role.lowercased())
    }

    var footerSourceIdentity: [AnyCodable] {
        let source = self.sourceMetadata
        let label = ChatPayloadDecoding.trimmedNonEmptyString(self.senderLabel)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderName)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderUsername)
            ?? ChatPayloadDecoding.trimmedNonEmptyString(source?.senderId)
        let session = self.senderSession?.dictionaryValue
        var identity = [
            (self.role.lowercased() == "user" && source?.senderIdentity != nil ? nil : label)
                .map(AnyCodable.init) ?? AnyCodable(NSNull()),
            session?["sessionKey"] ?? AnyCodable(NSNull()),
            session?["label"] ?? AnyCodable(NSNull()),
        ]
        if self.role.lowercased() == "user" {
            identity += [
                source?.senderIdentity ?? AnyCodable([
                    source?.senderId, source?.senderName, source?.senderUsername, source?.senderProfileAvatarUrl,
                ].map { $0.map(AnyCodable.init) ?? AnyCodable(NSNull()) }),
                source?.transport?.dictionaryValue?["clients"] ?? AnyCodable(NSNull()),
            ]
        }
        return identity
    }

    var streamSegmentID: String? {
        guard let itemID = self.streamFallback?.itemId,
              self.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "assistant"
        else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(itemID)
    }

    private struct PrivateCommandDisplay: Decodable {
        let content: [OpenClawChatMessageContent]
    }

    enum CodingKeys: String, CodingKey {
        case role
        case model
        case provider
        case responseModel
        case senderLabel
        case senderSession
        case openclawAutomation
        case subagentCompletions
        case phase
        case activity
        case streamFallback = "openclawStreamFallback"
        case privateCommand = "openclawPrivateCommand"
        case content
        case timestamp
        case idempotencyKey
        case openClaw = "__openclaw"
        case provenance
        case toolCallId
        case tool_call_id
        case toolName
        case tool_name
        case usage
        case stopReason
        case errorMessage
        case details
        case runFailureNotice = "openclawRunError"
        case isError
        case is_error
        case customType
        case openclawAbort
        case openclawDeliveryMirror
        case mediaPath = "MediaPath"
        case mediaPaths = "MediaPaths"
        case mediaType = "MediaType"
        case mediaTypes = "MediaTypes"
    }

    public init(
        id: UUID = .init(),
        role: String,
        content: [OpenClawChatMessageContent],
        timestamp: Double?,
        transcriptMessageID: String? = nil,
        transcriptRunID: String? = nil,
        isTruncated: Bool = false,
        idempotencyKey: String? = nil,
        toolCallId: String? = nil,
        toolName: String? = nil,
        usage: OpenClawChatUsage? = nil,
        model: String? = nil,
        stopReason: String? = nil,
        errorMessage: String? = nil,
        details: AnyCodable? = nil,
        isError: Bool? = nil,
        provenance: OpenClawChatInputProvenance? = nil,
        historyMarker: OpenClawChatHistoryMarker? = nil,
        phase: String? = nil,
        turnBoundary: Bool? = nil,
        steerTargetRunID: String? = nil,
        streamFallback: OpenClawChatStreamFallback? = nil,
        activity: [OpenClawAgentActivityItem]? = nil,
        customType: String? = nil)
    {
        self.id = id
        self.transcriptMessageID = transcriptMessageID
        self.transcriptRunID = transcriptRunID
        self.isTruncated = isTruncated
        self.role = role
        self.phase = phase
        self.turnBoundary = turnBoundary
        self.steerTargetRunID = steerTargetRunID
        self.streamFallback = streamFallback
        self.activity = activity
        self.content = Self.preparingLocalImages(content, for: role)
        self.timestamp = timestamp
        self.idempotencyKey = idempotencyKey
        self.toolCallId = toolCallId
        self.toolName = toolName
        self.usage = usage
        self.sourceMetadata = nil
        self.model = model
        self.stopReason = stopReason
        self.errorMessage = errorMessage
        self.details = details
        self.isError = isError
        self.provenance = provenance
        self.historyMarker = historyMarker
        self.customType = customType
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.role = try container.decode(String.self, forKey: .role)
        self.privateCommandRedactedContent = try container.decodeIfPresent(
            PrivateCommandDisplay.self, forKey: .privateCommand)?.content
        let wireCustomType = try? container.decodeIfPresent(String.self, forKey: .customType)
        #if os(iOS)
        self.decodedNestedToolActivity = self.role == "custom" && wireCustomType == "openclaw.nested-tool.v1"
        #endif
        self.timestamp = try container.decodeIfPresent(Double.self, forKey: .timestamp)
        let decodedOpenClaw = try container.decodeIfPresent(OpenClawMetadata.self, forKey: .openClaw)
        self.idempotencyKey = try decodedOpenClaw?.idempotencyKey ??
            container.decodeIfPresent(String.self, forKey: .idempotencyKey)
        self.toolCallId =
            try container.decodeIfPresent(String.self, forKey: .toolCallId) ??
            container.decodeIfPresent(String.self, forKey: .tool_call_id)
        self.toolName =
            try container.decodeIfPresent(String.self, forKey: .toolName) ??
            container.decodeIfPresent(String.self, forKey: .tool_name)
        self.usage = try container.decodeIfPresent(OpenClawChatUsage.self, forKey: .usage)
        self.stopReason = try container.decodeIfPresent(String.self, forKey: .stopReason)
        self.errorMessage = try container.decodeIfPresent(String.self, forKey: .errorMessage)
        self.details = try container.decodeIfPresent(AnyCodable.self, forKey: .details)
        self.runFailureNotice = try? container.decode(AnyCodable.self, forKey: .runFailureNotice)
        self.isError = try container.decodeIfPresent(Bool.self, forKey: .isError) ??
            container.decodeIfPresent(Bool.self, forKey: .is_error)
        self.provenance = try? container.decodeIfPresent(
            OpenClawChatInputProvenance.self,
            forKey: .provenance)

        self.model = try? container.decodeIfPresent(String.self, forKey: .model)
        self.provider = try? container.decodeIfPresent(String.self, forKey: .provider)
        self.responseModel = try? container.decodeIfPresent(String.self, forKey: .responseModel)
        self.senderLabel = try? container.decodeIfPresent(String.self, forKey: .senderLabel)
        self.senderSession = try? container.decode(AnyCodable.self, forKey: .senderSession)
        self.openclawAutomation = try? container.decode(Automation.self, forKey: .openclawAutomation)
        self.sourceMetadata = decodedOpenClaw.map(SourceMetadata.fields)
        self.phase = try container.decodeIfPresent(String.self, forKey: .phase)
        self.customType = wireCustomType
        let abort = try? container.nestedContainer(keyedBy: AbortKeys.self, forKey: .openclawAbort)
        self.isOwnerAborted = (try? abort?.decode(Bool.self, forKey: .aborted)) == true
        self.activity = try? container.decodeIfPresent([OpenClawAgentActivityItem].self, forKey: .activity)
        var completions = (try? container.decodeIfPresent(
            [ChatLossySubagentCompletion].self,
            forKey: .subagentCompletions))?.compactMap(\.value)
        if completions == nil, wireCustomType == ChatTaskNotice.customType {
            completions = (try? container.nestedContainer(keyedBy: TaskNoticeKeys.self, forKey: .details)
                .decode([ChatLossySubagentCompletion].self, forKey: .completions))?
                            .compactMap(\.value).filter { $0.outcome != "update" }
        }
        self.subagentCompletions = completions?.isEmpty == false ? completions : nil
        self.turnBoundary = decodedOpenClaw?.turnBoundary
        self.steerTargetRunID = decodedOpenClaw?.steerTargetRunId
        self.streamFallback = try? container.decodeIfPresent(OpenClawChatStreamFallback.self, forKey: .streamFallback)
        self.transcriptMessageID = decodedOpenClaw?.id
        self.transcriptRunID = decodedOpenClaw?.runId
        #if os(iOS)
        if self.transcriptRunID == nil, self.isOwnerAborted {
            self.transcriptRunID = try? abort?.decode(String.self, forKey: .runId)
        }
        #endif
        self.historyMarker = decodedOpenClaw?.kind.map {
            OpenClawChatHistoryMarker(
                kind: $0,
                id: decodedOpenClaw?.id,
                tokensBefore: decodedOpenClaw?.tokensBefore,
                tokensAfter: decodedOpenClaw?.tokensAfter)
        }
        self.historyMarker?.idle = decodedOpenClaw?.idle

        let decodedContent: [OpenClawChatMessageContent] = if let decoded = try? container.decode(
            [OpenClawChatMessageContent].self,
            forKey: .content)
        {
            decoded
        } else if let text = try? container.decode(String.self, forKey: .content) {
            // Some session log formats store `content` as a plain string.
            [
                OpenClawChatMessageContent(type: "text", text: text),
            ]
        } else {
            []
        }

        let mediaPaths =
            (try? container.decodeIfPresent([String].self, forKey: .mediaPaths))
            ?? (try? container.decodeIfPresent(String.self, forKey: .mediaPath)).map { [$0] }
            ?? []
        let mediaTypes =
            (try? container.decodeIfPresent([String].self, forKey: .mediaTypes))
            ?? (try? container.decodeIfPresent(String.self, forKey: .mediaType)).map { [$0] }
            ?? []
        let representedSources = Set(decodedContent.compactMap(\.url))
        let inlineImageCount = decodedContent.filter { $0.mediaKind == .image && $0.url == nil }.count
        // Inline image blocks and media facts describe the same uploads. Their
        // persisted slots identify which facts already have a content row.
        let inlineFactIndexes = Set((decodedOpenClaw?.mediaImageLayout?.slots ?? [])
            .filter { $0.kind == "inline" }.prefix(inlineImageCount).compactMap(\.factIndex))
        let mediaAttachments: [OpenClawChatMessageContent] = (decodedOpenClaw?.media ?? []).enumerated()
            .compactMap { index, fact in
                guard !inlineFactIndexes.contains(index),
                      let attachment = fact?.attachment,
                      !representedSources.contains(attachment.url ?? "")
                else { return nil }
                return attachment
            }
        let alreadyContainsAudio = (decodedContent + mediaAttachments).contains { content in
            content.mimeType?.lowercased().hasPrefix("audio/") == true
        }
        let audioAttachments: [OpenClawChatMessageContent] = alreadyContainsAudio ? [] : mediaPaths
            .enumerated()
            .compactMap { index, mediaPath in
                guard mediaTypes.indices.contains(index) else { return nil }
                let mimeType = mediaTypes[index].trimmingCharacters(in: .whitespacesAndNewlines)
                guard mimeType.lowercased().hasPrefix("audio/") else { return nil }
                return OpenClawChatMessageContent(
                    type: "file",
                    mimeType: mimeType,
                    fileName: (mediaPath as NSString).lastPathComponent)
            }
        #if os(iOS)
        if self.role == "assistant", self.provider == "openclaw", self.model == "gateway-injected",
           decodedContent.count == 1, let type = decodedContent.first?.type,
           ["automation_creation_plan", "automation_creation_result"].contains(type)
        {
            self.installerAutomationReceipt = (try? container.decode([ChatAutomationReceipt].self, forKey: .content))?
                .first
        }
        #endif
        self.content = Self.preparingLocalImages(decodedContent + mediaAttachments + audioAttachments, for: self.role)
        #if os(iOS)
        if self.role == "assistant", self.content.count == 1, self.content.first?.type == "text",
           let notice = try? container.decodeIfPresent(ChatModelFallback.self, forKey: .openclawDeliveryMirror),
           notice.isValid, self.transcriptRunID == nil || self.transcriptRunID == notice.runId
        {
            self.modelFallback = notice
        }
        #endif
        self.isTruncated = decodedOpenClaw?.truncated == true || decodedContent.contains { content in
            content.text?.contains(Self.transcriptTruncationMarker) == true
        }
    }

    private static func preparingLocalImages(
        _ content: [OpenClawChatMessageContent], for role: String) -> [OpenClawChatMessageContent]
    {
        #if os(iOS)
        if role.lowercased() == "user" {
            return content.map { item in
                var item = item
                item.prepareLocalImage()
                return item
            }
        }
        #endif
        return content
    }

    static func displayText(
        contentText: String,
        role: String,
        stopReason: String?,
        errorMessage: String?) -> String
    {
        let text = contentText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.isEmpty || text == Self.streamErrorFallbackText else { return text }
        return Self.errorDisplayText(
            role: role,
            stopReason: stopReason,
            errorMessage: errorMessage) ?? text
    }

    static func errorDisplayText(role: String, stopReason: String?, errorMessage: String?) -> String? {
        let normalizedRole = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedStopReason = stopReason?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normalizedRole == "assistant",
              normalizedStopReason == "error",
              let text = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty
        else {
            return nil
        }
        return text
    }

    private static let streamErrorFallbackText = "[assistant turn failed before producing content]"
    private static let transcriptTruncationMarker = "\n...(truncated)..."

    var branchEntryID: String? {
        guard self.sourceMetadata?.transcriptPosition != nil || self.sourceMetadata?.importedFrom == nil else {
            return nil
        }
        return ChatPayloadDecoding.trimmedNonEmptyString(self.transcriptMessageID)
    }

    var inlinePreviewID: String? {
        guard self.isTruncated, self.role.lowercased() == "assistant" else { return nil }
        if self.presentationBlockIndex != nil,
           !self.content.contains(where: { $0.text?.hasSuffix(Self.transcriptTruncationMarker) == true })
        { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(self.transcriptMessageID)
    }

    func inlinePreview() -> Self {
        var preview = self
        for index in preview.content.indices {
            if let text = preview.content[index].text, text.hasSuffix(Self.transcriptTruncationMarker) {
                preview.content[index].text = String(text.dropLast(Self.transcriptTruncationMarker.count))
            }
        }
        return preview
    }

    func expandingPreview(with full: Self) -> Self? {
        guard let id = self.inlinePreviewID, full.role.lowercased() == "assistant", !full.isTruncated,
              full.transcriptMessageID == nil || full.transcriptMessageID == id else { return nil }
        var expanded = self.inlinePreview()
        let truncated = self.content.indices.filter {
            self.content[$0].text?.hasSuffix(Self.transcriptTruncationMarker) == true
        }
        if truncated.isEmpty {
            guard self.streamSegmentID == nil, self.presentationBlockIndex == nil else { return nil }
            expanded.content = full.content
        }
        for index in truncated {
            guard let prefix = expanded.content[index].text else { return nil }
            let matches = full.content.filter {
                ChatMessageVisibleText.isVisibleContentType($0.type, role: full.role) &&
                    $0.text?.hasPrefix(prefix) == true
            }
            guard matches.count == 1, let text = matches.first?.text, text != prefix else { return nil }
            expanded.content[index].text = text
        }
        expanded.isTruncated = false
        guard !ChatMessageVisibleText.visibleText(in: expanded).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return expanded
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.role, forKey: .role)
        try container.encodeIfPresent(self.model, forKey: .model)
        try container.encodeIfPresent(self.provider, forKey: .provider)
        try container.encodeIfPresent(self.responseModel, forKey: .responseModel)
        try container.encodeIfPresent(self.modelFallback, forKey: .openclawDeliveryMirror)
        try container.encodeIfPresent(self.senderLabel, forKey: .senderLabel)
        try container.encodeIfPresent(self.senderSession, forKey: .senderSession)
        try container.encodeIfPresent(self.openclawAutomation, forKey: .openclawAutomation)
        try container.encodeIfPresent(self.subagentCompletions, forKey: .subagentCompletions)
        try container.encodeIfPresent(self.phase, forKey: .phase)
        try container.encodeIfPresent(self.activity, forKey: .activity)
        try container.encodeIfPresent(self.streamFallback, forKey: .streamFallback)
        try container.encodeIfPresent(self.timestamp, forKey: .timestamp)
        if self.transcriptMessageID != nil || self.transcriptRunID != nil || self.isTruncated || self
            .historyMarker != nil || self.turnBoundary != nil || self.steerTargetRunID != nil || self
            .sourceMetadata != nil
        {
            try container.encode(
                OpenClawMetadata(
                    kind: self.historyMarker?.kind,
                    id: self.historyMarker?.id ?? self.transcriptMessageID,
                    runId: self.transcriptRunID,
                    turnBoundary: self.turnBoundary,
                    steerTargetRunId: self.steerTargetRunID,
                    idempotencyKey: nil,
                    truncated: self.isTruncated ? true : nil,
                    reason: self.isTruncated ? self.sourceMetadata?.reason : nil,
                    tokensBefore: self.historyMarker?.tokensBefore,
                    tokensAfter: self.historyMarker?.tokensAfter,
                    transcriptPosition: self.sourceMetadata?.transcriptPosition,
                    catalogSource: self.sourceMetadata?.catalogSource,
                    catalogTruncated: self.sourceMetadata?.catalogTruncated,
                    importedFrom: self.sourceMetadata?.importedFrom,
                    senderIdentity: self.sourceMetadata?.senderIdentity,
                    senderId: self.sourceMetadata?.senderId,
                    senderName: self.sourceMetadata?.senderName,
                    senderUsername: self.sourceMetadata?.senderUsername,
                    senderProfileAvatarUrl: self.sourceMetadata?.senderProfileAvatarUrl,
                    transport: self.sourceMetadata?.transport,
                    seq: self.sourceMetadata?.seq,
                    recordTimestampMs: self.sourceMetadata?.recordTimestampMs,
                    continuation: self.sourceMetadata?.continuation,
                    contextHandoff: self.sourceMetadata?.contextHandoff,
                    lateMedia: self.sourceMetadata?.lateMedia,
                    idle: self.historyMarker?.idle,
                    humanMentions: self.sourceMetadata?.humanMentions,
                    appContext: self.sourceMetadata?.appContext,
                    replyToId: self.sourceMetadata?.replyToId,
                    replyToPreview: self.sourceMetadata?.replyToPreview,
                    replyToMessage: self.sourceMetadata?.replyToMessage),
                forKey: .openClaw)
        }
        try container.encodeIfPresent(self.provenance, forKey: .provenance)
        try container.encodeIfPresent(self.idempotencyKey, forKey: .idempotencyKey)
        try container.encodeIfPresent(self.toolCallId, forKey: .toolCallId)
        try container.encodeIfPresent(self.toolName, forKey: .toolName)
        try container.encodeIfPresent(self.usage, forKey: .usage)
        try container.encodeIfPresent(self.stopReason, forKey: .stopReason)
        try container.encodeIfPresent(self.errorMessage, forKey: .errorMessage)
        try container.encodeIfPresent(self.details, forKey: .details)
        try container.encodeIfPresent(self.runFailureNotice, forKey: .runFailureNotice)
        try container.encodeIfPresent(self.isError, forKey: .isError)
        if self.isNestedToolActivity {
            try container.encode("openclaw.nested-tool.v1", forKey: .customType)
        } else if self.role == "custom" {
            try container.encodeIfPresent(self.customType, forKey: .customType)
        }
        if self.isOwnerAborted {
            var abort = container.nestedContainer(keyedBy: AbortKeys.self, forKey: .openclawAbort)
            try abort.encode(true, forKey: .aborted)
        }
        #if os(iOS)
        if let receipt = self.installerAutomationReceipt {
            try container.encode([receipt], forKey: .content)
            return
        }
        #endif
        try container.encode(self.privateCommandRedactedContent ?? self.content, forKey: .content)
    }

    private enum TaskNoticeKeys: String, CodingKey {
        case completions
    }

    private enum AbortKeys: String, CodingKey {
        case aborted, runId
    }
}

extension OpenClawChatMessage.OpenClawMetadata {
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try container.decodeIfPresent(String.self, forKey: .kind)
        self.id = try container.decodeIfPresent(String.self, forKey: .id)
        self.runId = try container.decodeIfPresent(String.self, forKey: .runId)
        self.turnBoundary = try container.decodeIfPresent(Bool.self, forKey: .turnBoundary)
        self.steerTargetRunId = try container.decodeIfPresent(String.self, forKey: .steerTargetRunId)
        self.idempotencyKey = try container.decodeIfPresent(String.self, forKey: .idempotencyKey)
        self.truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated)
        self.reason = try? container.decodeIfPresent(String.self, forKey: .reason)
        self.tokensBefore = try container.decodeIfPresent(Double.self, forKey: .tokensBefore)
        self.tokensAfter = try container.decodeIfPresent(Double.self, forKey: .tokensAfter)
        self.transcriptPosition = try? container.decodeIfPresent(TranscriptPosition.self, forKey: .transcriptPosition)
        self.catalogSource = try? container.decodeIfPresent(Bool.self, forKey: .catalogSource)
        self.catalogTruncated = try? container.decodeIfPresent(Bool.self, forKey: .catalogTruncated)
        self.importedFrom = try? container.decodeIfPresent(String.self, forKey: .importedFrom)
        self.senderIdentity = try container.decodeIfPresent(AnyCodable.self, forKey: .senderIdentity)
        // Optional attribution must not make an otherwise readable history or cache row fail decoding.
        self.senderId = try? container.decodeIfPresent(String.self, forKey: .senderId)
        self.senderName = try? container.decodeIfPresent(String.self, forKey: .senderName)
        self.senderUsername = try? container.decodeIfPresent(String.self, forKey: .senderUsername)
        self.senderProfileAvatarUrl = try? container.decodeIfPresent(String.self, forKey: .senderProfileAvatarUrl)
        self.transport = try container.decodeIfPresent(AnyCodable.self, forKey: .transport)
        // Optional media must not invalidate a history/cache row. Keep nil holes
        // so inline-image layout indices still identify the original media facts.
        self.media = (try? container.decodeIfPresent([AnyCodable].self, forKey: .media))?.map {
            try? GatewayPayloadDecoding.decode($0, as: OpenClawChatMessage.MediaFact.self)
        }
        self.mediaImageLayout = try? container.decodeIfPresent(
            OpenClawChatMessage.MediaImageLayout.self,
            forKey: .mediaImageLayout)
        self.seq = (try? container.decodeIfPresent(AnyCodable.self, forKey: .seq))?.intValue
        self.recordTimestampMs = (try? container.decodeIfPresent(AnyCodable.self, forKey: .recordTimestampMs))?
            .doubleValue
        self.continuation = try? container.decodeIfPresent(Continuation.self, forKey: .continuation)
        self.contextHandoff = try? container.decodeIfPresent(ContextHandoff.self, forKey: .contextHandoff)
        self.lateMedia = try? container.decodeIfPresent(Bool.self, forKey: .lateMedia)
        self.idle = try? container.decodeIfPresent(Bool.self, forKey: .idle)
        self.humanMentions = try? container.decodeIfPresent([OpenClawChatHumanMention].self, forKey: .humanMentions)
        if let items = try? container.decodeIfPresent([AppContextItem].self, forKey: .appContext),
           (1...16).contains(items.count),
           items.allSatisfy({
               !$0.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                   $0.title.utf16.count <= 200 && ($0.icon?.utf16.count ?? 0) <= 8192
           })
        {
            self.appContext = items
        }
        self.replyToId = ChatPayloadDecoding.trimmedNonEmptyString(
            try? container.decodeIfPresent(String.self, forKey: .replyToId))
        self.replyToPreview = try? container.decodeIfPresent(ReplyPreview.self, forKey: .replyToPreview)
        if let id = self.replyToId,
           let reply = try? container.decode(ReplyToMessage.self, forKey: .replyToMessage),
           reply.ok, reply.message.role == "user",
           reply.message.metadata.id == nil || reply.message.metadata.id == id
        {
            self.replyToMessage = reply
        }
    }
}

public struct OpenClawChatInFlightRun: Codable, Sendable {
    public let runId: String
    public let text: String
    public let events: [OpenClawAgentEventPayload]?
    private let textFromMessage: AnyCodable?

    // periphery:ignore - package tests construct history fixtures; app consumers decode this payload.
    public init(runId: String, text: String, events: [OpenClawAgentEventPayload]? = nil) {
        self.runId = runId
        self.text = text
        self.events = events
        self.textFromMessage = nil
    }

    func savedPrefix(in messages: [AnyCodable]?) -> String? {
        guard let textFromMessage, let messages else { return nil }
        var parts: [String] = []
        for reference in textFromMessage.arrayValue ?? [textFromMessage] {
            guard let index = reference.intValue, messages.indices.contains(index),
                  let row = messages[index].dictionaryValue, row["role"]?.stringValue == "assistant",
                  let content = row["text"] ?? row["content"]
            else { return nil }
            let text = content.stringValue ?? content.arrayValue?.compactMap { block -> String? in
                guard let part = block.dictionaryValue,
                      ChatMessageVisibleText.isVisibleContentType(part["type"]?.stringValue, role: "assistant"),
                      let value = part["text"]?.stringValue, ChatPayloadDecoding.trimmedNonEmptyString(value) != nil
                else { return nil }
                return value
            }.joined(separator: "\n")
            guard let text, !text.isEmpty else { return nil }
            parts.append(text)
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }
}

public struct OpenClawChatSessionInfo: Codable, Sendable {
    public let key: String?
    public let agentId: String?
    public let hasActiveRun: Bool?
    public let activeRunIds: [String]?
    public let reasoningLevel: String?

    // periphery:ignore - package tests construct history fixtures; app consumers decode this payload.
    public init(hasActiveRun: Bool?, activeRunIds: [String]? = nil, key: String? = nil, agentId: String? = nil) {
        self.key = key
        self.agentId = agentId
        self.hasActiveRun = hasActiveRun
        self.activeRunIds = activeRunIds
        self.reasoningLevel = nil
    }

    fileprivate init(sessionRow: OpenClawChatSessionEntry) {
        self.key = sessionRow.key
        self.agentId = sessionRow.agentId
        self.hasActiveRun = sessionRow.hasActiveRun
        self.activeRunIds = sessionRow.activeRunIds
        self.reasoningLevel = sessionRow.reasoningLevel
    }
}

public struct OpenClawAgentActivityItem: Codable, Hashable, Sendable {
    public let itemId: String
    public let toolCallId: String?
    public let kind: String
    public let phase: String
    public let title: String
    public let name: String?
    public let status: String?
    public let hideFromChannelProgress: Bool?
    public let suppressChannelProgress: Bool?

    var isVisible: Bool {
        self.hideFromChannelProgress != true && self.suppressChannelProgress != true
    }

    /// The Gateway's title, unless it is the fallback for a call whose outcome it never saw: that one
    /// names only the raw tool ("Mcp Openclaw Exec — outcome unknown") and says less than the call itself.
    var preparedTitle: String? {
        self.phase == "end" && self.status == nil ? nil : self.title
    }
}

public struct OpenClawChatHistoryActivity: Codable, Sendable {
    public let messageId: String
    public let items: [OpenClawAgentActivityItem]
}

public struct OpenClawChatHistoryPayload: Codable, Sendable {
    private struct PendingInput: Codable, Sendable {
        let runId: String?
        let state: String
        let cancelled: Bool?
        let queued: Bool?
        let endCause: String?
    }

    private struct PendingInputs: Codable, Sendable {
        let items: [PendingInput]
    }

    private var pendingInputs: PendingInputs?
    private var inputReceipts: [PendingInput]?

    /// Display pages can omit older pending inputs. Exact receipts cover the requested outbox IDs.
    var cancelledInputs: [String: ChatDroppedInput?] {
        let shown = (self.pendingInputs?.items ?? []).filter { $0.state == "cancelled" }
        let receipts = (self.inputReceipts ?? []).filter { $0.state == "pending" && $0.cancelled == true }
        return Dictionary(
            (shown + receipts).compactMap { item in
                item.runId.map { ($0, item.endCause.flatMap(ChatDroppedInput.init(rawValue:))) }
            },
            uniquingKeysWith: { first, second in first ?? second })
    }

    /// Inputs the Gateway queued for a later turn, whatever queue mode they were sent with. A pending input
    /// without the queue mark (a steer staged for the current turn) is not one of them.
    var heldInputRunIDs: Set<String> {
        let receipts = self.inputReceipts ?? []
        let exact = Set(receipts.compactMap(\.runId))
        var ids = Set(receipts.compactMap {
            $0.state == "pending" && $0.cancelled != true && $0.queued == true ? $0.runId : nil
        })
        ids.formUnion((self.pendingInputs?.items ?? []).compactMap {
            guard let run = $0.runId, !exact.contains(run), $0.state == "queued" else { return nil }
            return run
        })
        return ids
    }

    /// Inputs a turn already took, alone or merged with others, keyed to the transcript row that carries them.
    var consumedInputEventIDs: [String: String] {
        Dictionary(
            (self.inputConsumptions ?? []).map { ($0.runId, $0.consumedByEventId) },
            uniquingKeysWith: { first, _ in first })
    }

    /// The runs replying now, out of the given ones. Inputs still waiting for their turn are left out.
    func replyingRunIDs(among runIDs: [String], includingUnlisted: Bool = false) -> [String] {
        if let run = ChatPayloadDecoding.trimmedNonEmptyString(self.inFlightRun?.runId) {
            return includingUnlisted || runIDs.contains(run) ? [run] : []
        }
        let held = self.heldInputRunIDs
        return runIDs.filter { !held.contains($0) }
    }

    var answersInputReceipts: Bool {
        self.inputReceipts != nil
    }

    func hasInputReceipt(for runID: String) -> Bool {
        self.inputReceipts?.contains { $0.runId == runID && ($0.state == "pending" || $0.state == "consumed") } == true
    }

    public struct InputConsumption: Codable, Sendable {
        public let runId: String
        public let consumedByEventId: String
    }

    public let sessionKey: String
    public let sessionId: String?
    public internal(set) var messages: [AnyCodable]? {
        didSet { self.decodedMessages = nil }
    }

    private(set) var decodedMessages: [OpenClawChatMessage]?
    private(set) var stateRevision: StateRevision?
    public let thinkingLevel: String?
    public let sessionInfo: OpenClawChatSessionInfo?
    /// The same `sessionInfo` object read as a full row, so a chat outside the capped roster keeps its title.
    public let sessionRow: OpenClawChatSessionEntry?
    public let inFlightRun: OpenClawChatInFlightRun?
    public let inFlightRunUnclipped: Bool?
    public let inputConsumptions: [InputConsumption]?
    public let activity: [OpenClawChatHistoryActivity]?
    public let kind: String?
    public let deltaCursor: String?
    /// Page cursor for the rows before this page; absent once the session start is loaded.
    public let olderCursor: String?
    public let hasMore: Bool?
    public let windowReset: Bool?

    public init(
        sessionKey: String,
        sessionId: String?,
        messages: [AnyCodable]?,
        thinkingLevel: String?,
        sessionInfo: OpenClawChatSessionInfo? = nil,
        inFlightRun: OpenClawChatInFlightRun? = nil,
        inputConsumptions: [InputConsumption]? = nil,
        activity: [OpenClawChatHistoryActivity]? = nil,
        kind: String? = nil,
        deltaCursor: String? = nil,
        olderCursor: String? = nil,
        hasMore: Bool? = nil,
        windowReset: Bool? = nil)
    {
        self.sessionKey = sessionKey
        self.sessionId = sessionId
        self.messages = messages
        self.thinkingLevel = thinkingLevel
        self.sessionInfo = sessionInfo
        self.sessionRow = nil
        self.inFlightRun = inFlightRun
        self.inFlightRunUnclipped = nil
        self.inputConsumptions = inputConsumptions
        self.activity = activity
        self.kind = kind
        self.deltaCursor = deltaCursor
        self.olderCursor = olderCursor
        self.hasMore = hasMore
        self.windowReset = windowReset
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try values.decodeIfPresent(String.self, forKey: .kind)
        self.sessionKey = if self.kind == "delta" || self.kind == "reset" {
            try values.decodeIfPresent(String.self, forKey: .sessionKey) ?? ""
        } else {
            try values.decode(String.self, forKey: .sessionKey)
        }
        self.sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        self.messages = try values.decodeIfPresent([AnyCodable].self, forKey: .messages)
        if self.kind != "delta", self.kind != "reset", let messages = self.messages,
           !messages.isEmpty, !messages.contains(where: { $0.intValue != nil })
        {
            self.decodedMessages = try? values.decode([OpenClawChatMessage].self, forKey: .messages)
        }
        self.stateRevision = try values.decodeIfPresent(StateRevision.self, forKey: .stateRevision)
        self.thinkingLevel = try values.decodeIfPresent(String.self, forKey: .thinkingLevel)
        self.sessionRow = try? values.decodeIfPresent(OpenClawChatSessionEntry.self, forKey: .sessionInfo)
        self.sessionInfo = if let sessionRow = self.sessionRow {
            OpenClawChatSessionInfo(sessionRow: sessionRow)
        } else {
            try values.decodeIfPresent(OpenClawChatSessionInfo.self, forKey: .sessionInfo)
        }
        self.inFlightRun = try values.decodeIfPresent(OpenClawChatInFlightRun.self, forKey: .inFlightRun)
        self.inFlightRunUnclipped = try? values.decode(Bool.self, forKey: .inFlightRunUnclipped)
        self.inputConsumptions = try values.decodeIfPresent([InputConsumption].self, forKey: .inputConsumptions)
        self.pendingInputs = try? values.decode(PendingInputs.self, forKey: .pendingInputs)
        self.inputReceipts = try? values.decode([PendingInput].self, forKey: .inputReceipts)
        self.activity = try values.decodeIfPresent([OpenClawChatHistoryActivity].self, forKey: .activity)
        self.deltaCursor = try values.decodeIfPresent(String.self, forKey: .deltaCursor)
        self.olderCursor = ChatPayloadDecoding.trimmedNonEmptyString(
            try? values.decode(String.self, forKey: .olderCursor))
        self.hasMore = try? values.decode(Bool.self, forKey: .hasMore)
        self.windowReset = try values.decodeIfPresent(Bool.self, forKey: .windowReset)
    }

    private enum CodingKeys: String, CodingKey {
        case sessionKey, sessionId, messages, stateRevision, thinkingLevel, sessionInfo, inFlightRun, inputConsumptions
        case inFlightRunUnclipped
        case pendingInputs, inputReceipts, activity, kind, deltaCursor, olderCursor, hasMore, windowReset
    }
}

public struct OpenClawSessionPreviewItem: Codable, Hashable, Sendable {
    public let role: String
    public let text: String
}

public struct OpenClawSessionPreviewEntry: Codable, Sendable {
    public let key: String
    public let status: String
    public let items: [OpenClawSessionPreviewItem]
}

public struct OpenClawSessionsPreviewPayload: Codable, Sendable {
    public let ts: Int
    public let previews: [OpenClawSessionPreviewEntry]

    public init(ts: Int, previews: [OpenClawSessionPreviewEntry]) {
        self.ts = ts
        self.previews = previews
    }
}

public struct OpenClawChatSendResponse: Codable, Sendable {
    public let runId: String
    public let status: String

    public init(runId: String, status: String) {
        self.runId = runId
        self.status = status
    }
}

public struct OpenClawChatCreateSessionResponse: Codable, Sendable {
    /// Why the created session refused the first message sent with it.
    public struct RunError: Codable, Sendable {
        public let code: String?
        public let message: String?
    }

    public let ok: Bool?
    public let key: String
    public let sessionId: String?
    /// The first message sent with the request started a run.
    public let runStarted: Bool?
    public let runId: String?
    public let runError: RunError?
    /// Answered from the stored creation record, which doesn't say what became of the first message.
    public let creationReplayed: Bool?

    public init(
        ok: Bool?,
        key: String,
        sessionId: String?,
        runStarted: Bool? = nil,
        runId: String? = nil,
        runError: RunError? = nil)
    {
        self.ok = ok
        self.key = key
        self.sessionId = sessionId
        self.runStarted = runStarted
        self.runId = runId
        self.runError = runError
        self.creationReplayed = nil
    }
}

public struct OpenClawChatEditorAttachment: Codable, Sendable {
    public let mimeType: String
    public let data: String
    public var fileName: String?
}

public struct OpenClawChatRewindResponse: Codable, Sendable {
    public let editorText: String?
    public let editorAttachments: [OpenClawChatEditorAttachment]?
    public var editorAttachmentsIncomplete: Bool?
}

public struct OpenClawChatForkAtMessageResponse: Codable, Sendable {
    public let sessionKey: String
    public let editorText: String?
    public let editorAttachments: [OpenClawChatEditorAttachment]?
    public var editorAttachmentsIncomplete: Bool?
}

public struct OpenClawChatSessionBranch: Codable, Sendable, Equatable, Identifiable {
    public let leafEntryId: String
    public let headline: String
    public let messageCount: Int
    public let updatedAt: String?
    public let active: Bool

    public var id: String {
        self.leafEntryId
    }

    // periphery:ignore - package tests construct branch fixtures; app consumers decode them.
    public init(
        leafEntryId: String,
        headline: String,
        messageCount: Int,
        updatedAt: String?,
        active: Bool)
    {
        self.leafEntryId = leafEntryId
        self.headline = headline
        self.messageCount = messageCount
        self.updatedAt = updatedAt
        self.active = active
    }
}

public struct OpenClawChatSessionBranchesResponse: Codable, Sendable {
    public let branches: [OpenClawChatSessionBranch]

    // periphery:ignore - package tests construct branch fixtures; app consumers decode them.
    public init(branches: [OpenClawChatSessionBranch]) {
        self.branches = branches
    }
}

public struct OpenClawChatEventPayload: Codable, Sendable {
    public let runId: String?
    public let sessionKey: String?
    public let agentId: String?
    public let state: String?
    public let message: AnyCodable?
    public var replace: Bool?
    public let errorMessage: String?
    /// With `state == "status"`: what the run is doing before it produces anything.
    public var phase: String?
    public var stopReason: String?
    public var retry: Retry?
    public var seq: Int?
    /// With `state == "error"`: the Gateway's kind for the failure, such as `state_contention`.
    public var errorKind: String?
    /// With `state == "error"`: what the provider reported about the failure.
    public var errorDetail: ErrorDetail?

    public struct Retry: Codable, Sendable {
        public let attempt: Int
        public let maxAttempts: Int
    }

    /// The provider facts of a failed run that the chat acts on; the Gateway sends more.
    public struct ErrorDetail: Codable, Sendable {
        public let provider: String?
        public let httpStatus: Int?
        public let providerErrorCode: String?
    }

    // periphery:ignore - package tests construct transport events; app consumers decode them.
    public init(
        runId: String?,
        sessionKey: String?,
        agentId: String? = nil,
        state: String?,
        message: AnyCodable?,
        errorMessage: String?)
    {
        self.runId = runId
        self.sessionKey = sessionKey
        self.agentId = agentId
        self.state = state
        self.message = message
        self.errorMessage = errorMessage
    }
}

public struct OpenClawSessionMessageEventPayload: Codable, Sendable {
    public let sessionKey: String?
    public let agentId: String?
    public let message: OpenClawChatMessage?
    public let messageId: String?
    public let messageSeq: Int?
    public let hasActiveRun: Bool?
    public let activeRunIds: [String]?
    let activeRunIdsPresent: Bool

    // periphery:ignore - package tests construct transport events; app consumers decode them.
    public init(
        sessionKey: String?,
        agentId: String? = nil,
        message: OpenClawChatMessage?,
        messageId: String?,
        messageSeq: Int?,
        hasActiveRun: Bool? = nil,
        activeRunIds: [String]? = nil,
        activeRunIdsPresent: Bool? = nil)
    {
        self.sessionKey = sessionKey
        self.agentId = agentId
        self.message = message
        self.messageId = messageId
        self.messageSeq = messageSeq
        self.hasActiveRun = hasActiveRun
        self.activeRunIds = activeRunIds
        self.activeRunIdsPresent = activeRunIdsPresent ?? (activeRunIds != nil)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let nested = try? container.nestedContainer(keyedBy: CodingKeys.self, forKey: .session)

        func decode<T: Decodable>(_ type: T.Type, forKey key: CodingKeys) throws -> T? {
            if container.contains(key) {
                return try container.decodeIfPresent(type, forKey: key)
            }
            return try nested?.decodeIfPresent(type, forKey: key)
        }

        self.sessionKey = try decode(String.self, forKey: .sessionKey)
        self.agentId = try decode(String.self, forKey: .agentId)
        self.message = try container.decodeIfPresent(OpenClawChatMessage.self, forKey: .message)
        self.messageId = try container.decodeIfPresent(String.self, forKey: .messageId)
        self.messageSeq = try container.decodeIfPresent(Int.self, forKey: .messageSeq)
        self.hasActiveRun = try decode(Bool.self, forKey: .hasActiveRun)
        self.activeRunIds = try decode([String].self, forKey: .activeRunIds)
        self.activeRunIdsPresent = container.contains(.activeRunIds) || nested?.contains(.activeRunIds) == true
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(self.sessionKey, forKey: .sessionKey)
        try container.encodeIfPresent(self.agentId, forKey: .agentId)
        try container.encodeIfPresent(self.message, forKey: .message)
        try container.encodeIfPresent(self.messageId, forKey: .messageId)
        try container.encodeIfPresent(self.messageSeq, forKey: .messageSeq)
        try container.encodeIfPresent(self.hasActiveRun, forKey: .hasActiveRun)
        if self.activeRunIdsPresent {
            try container.encode(self.activeRunIds, forKey: .activeRunIds)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case session
        case sessionKey
        case agentId
        case message
        case messageId
        case messageSeq
        case hasActiveRun
        case activeRunIds
    }
}

/// The existing Gateway refresh receipt, including the authoritative pre-refresh baseline.
public struct OpenClawChatProgressCardRefreshResult: Decodable, Sendable {
    private enum Status: String, Decodable, Sendable { case accepted }
    public let runId: String
    public let revision: Int
    private let status: Status
}

public struct OpenClawAgentEventPayload: Codable, Sendable, Identifiable {
    public var id: String {
        "\(self.runId)-\(self.seq ?? -1)"
    }

    public let runId: String
    public let seq: Int?
    public let stream: String
    public let ts: Int?
    public let data: [String: AnyCodable]
    var sessionKey: String?
    var agentId: String?
}

public struct OpenClawChatPendingToolCall: Identifiable, Hashable, Sendable {
    public var id: String {
        self.toolCallId
    }

    #if os(iOS)
    /// A projection, never stored in history. Copies updated by tool/item events retain this identity.
    let presentationID = UUID()
    #endif
    public let toolCallId: String
    public let name: String
    public let args: AnyCodable?
    public let startedAt: Double?
    public internal(set) var isError: Bool?
    var diffStat: ChatToolDiffStat?
    var result: AnyCodable?
    var approvalReviews: [ChatToolReview] = []
    var activity: OpenClawAgentActivityItem?
    var isComplete: Bool = false
    var runID: String?
    var parentToolCallID: String?
}

public struct OpenClawGatewayHealthOK: Codable, Sendable {
    public let ok: Bool?
}

public struct OpenClawPendingAttachment: Identifiable {
    public let id: UUID
    public let url: URL?
    public let data: Data
    public let fileName: String
    public let mimeType: String
    public let type: String
    public let preview: OpenClawPlatformImage?
    public let durationSeconds: Double?
    var videoPixelSize: CGSize?

    public init(
        url: URL?,
        data: Data,
        fileName: String,
        mimeType: String,
        type: String = "file",
        preview: OpenClawPlatformImage?,
        durationSeconds: Double? = nil,
        id: UUID = UUID())
    {
        self.id = id
        self.url = url
        self.data = data
        self.fileName = fileName
        self.mimeType = mimeType
        self.type = type
        self.preview = preview
        self.durationSeconds = durationSeconds
    }
}

/// A picked item the composer is still reading or processing. Its tile shows a spinner until the staged
/// attachment, which takes the same id, replaces it in place; a failure stays on the tile until it is
/// retried or removed.
public struct OpenClawPreparingAttachment: Identifiable {
    public let id: UUID
    public let fileName: String
    public let mimeType: String
    public let preview: OpenClawPlatformImage?
    public let durationSeconds: Double?
    public internal(set) var failure: String?
    var failureIsTransient = false
    var isRejectedVideo = false
    var reload: (@MainActor () -> Void)?

    /// Reads the source again after a failure a second read can fix, such as an iCloud download or a file
    /// that could not be opened. Nil when the source cannot be read again or the failure would repeat.
    public var retry: (@MainActor () -> Void)? {
        self.failure != nil && self.failureIsTransient ? self.reload : nil
    }
}

public struct OpenClawChatAttachmentPayload: Codable, Sendable, Hashable {
    public let type: String
    public let mimeType: String
    public let fileName: String
    public let content: String
    public let videoUploadID: String?

    public init(type: String, mimeType: String, fileName: String, content: String, videoUploadID: String? = nil) {
        self.videoUploadID = videoUploadID
        self.type = type
        self.mimeType = mimeType
        self.fileName = fileName
        self.content = content
    }
}
