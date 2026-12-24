#if os(iOS)
import SwiftUI
import UIKit

/// A provider's brand mark from the app's `ProviderIcon-*` assets, tinted like the Control UI picker. A
/// provider without a shipped mark gets a neutral glyph, never a made-up logo.
struct ChatProviderMark: View {
    let providerID: String
    @ScaledMetric private var size: CGFloat
    private let picker: Bool

    init(providerID: String, size: CGFloat = 20, picker: Bool = false) {
        self.providerID = providerID
        self._size = ScaledMetric(wrappedValue: size, relativeTo: .body)
        self.picker = picker
    }

    var body: some View {
        Group {
            if let asset = ChatProviderMarks.assetName(for: self.providerID) {
                Image(asset)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(self.picker && asset == "ProviderIcon-codex" ? Color
                        .primary : (ChatProviderMarks.tint(for: self.providerID) ?? Color.primary))
            } else {
                Image(systemName: "cube")
                    .resizable()
                    .scaledToFit()
                    .fontWeight(.medium)
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .padding(1)
            }
        }
        .frame(width: self.size, height: self.size)
        .accessibilityHidden(true)
    }
}

/// Provider id to mark, from the Control UI's table (ui/src/components/provider-icon-data.ts). The app
/// ships the same SVGs as `ProviderIcon-<name>` template images.
public enum ChatProviderMarks {
    private static let names: Set<String> = [
        "abacus", "abliteration", "alibaba", "amp", "antigravity", "arcee", "augment", "baseten", "bedrock",
        "byteplus", "cerebras", "chutes", "claude", "clawrouter", "cloudflare", "codebuff", "codex", "cohere",
        "comfy", "commandcode", "copilot", "crof", "crossmodel", "cursor", "deepgram", "deepinfra", "deepseek",
        "devin", "doubao", "elevenlabs", "factory", "fal", "featherless", "fireworks", "gemini", "grok", "groq",
        "huggingface", "jetbrains", "kilo", "kimi", "kiro", "litellm", "llamacpp", "llmproxy", "lmstudio",
        "longcat", "manus", "meta", "microsoft", "mimo", "minimax", "mistral", "novita", "nvidia", "ollama",
        "opencode", "opencodego", "openrouter", "particle", "perplexity", "pi", "pixverse", "poe", "qianfan",
        "qoder", "requesty", "runway", "sakana", "stepfun", "synthetic", "t3chat", "tencent", "together",
        "venice", "vercel", "vertexai", "vllm", "volcengine", "warp", "windsurf", "zai", "zed",
    ]

    private static let aliases: [String: String] = [
        "anthropic": "claude", "amazon-bedrock": "bedrock", "aws-bedrock": "bedrock", "claude-cli": "claude",
        "cloudflare-ai-gateway": "cloudflare", "copilot-proxy": "copilot", "google": "gemini",
        "google-gemini-cli": "gemini", "github-copilot": "copilot", "kilocode": "kilo", "kimi-coding": "kimi",
        "llama-cpp": "llamacpp", "microsoft-foundry": "microsoft", "minimax-portal": "minimax",
        "ollama-cloud": "ollama", "openai": "codex", "moonshot": "kimi", "opencode-go": "opencodego",
        "opencode-zen": "opencode", "qwen": "alibaba", "qwen-token-plan": "alibaba", "stepfun-plan": "stepfun",
        "tencent-tokenhub": "tencent", "tencent-tokenplan": "tencent", "xai": "grok", "xiaomi": "mimo",
        "xiaomi-token-plan": "mimo", "vercel-ai-gateway": "vercel", "vertex-ai": "vertexai", "z-ai": "zai",
    ]

    /// Brand tints as the picker board draws them (Anthropic, OpenAI, Google); every other mark draws in ink.
    private static let tints: [String: Color] = [
        "claude": Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255),
        "codex": Color(red: 16 / 255, green: 163 / 255, blue: 127 / 255),
        "gemini": Color(red: 66 / 255, green: 133 / 255, blue: 244 / 255),
    ]

    /// The mark a provider ID resolves to. Two IDs with the same mark are the same provider to the person reading.
    public static func iconName(for providerID: String) -> String? {
        let normalized = providerID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let icon = self.aliases[normalized] ?? normalized
        if self.names.contains(icon) {
            return icon
        }
        if normalized.hasPrefix("acp-") {
            return self.iconName(for: String(normalized.dropFirst(4)))
        }
        return nil
    }

    /// Public so app screens outside the chat can draw the same marks in their own ink.
    public static func assetName(for providerID: String) -> String? {
        guard let icon = self.iconName(for: providerID) else { return nil }
        let asset = "ProviderIcon-\(icon)"
        // Package previews and tests run without the app's asset catalog.
        return UIImage(named: asset) == nil ? nil : asset
    }

    static func tint(for providerID: String) -> Color? {
        self.iconName(for: providerID).flatMap { self.tints[$0] }
    }

    static func tabImage(for providerID: String) -> UIImage? {
        guard let asset = self.assetName(for: providerID), let mark = UIImage(named: asset) else { return nil }
        let side: CGFloat = 20
        let scale = side / max(mark.size.width, mark.size.height)
        let size = CGSize(width: mark.size.width * scale, height: mark.size.height * scale)
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in
            mark.withRenderingMode(.alwaysTemplate).draw(in: CGRect(
                x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width, height: size.height))
        }.withRenderingMode(.alwaysTemplate)
        guard asset != "ProviderIcon-codex", let tint = self.tint(for: providerID) else { return image }
        return image.withTintColor(UIColor(tint), renderingMode: .alwaysOriginal)
    }
}
#endif
