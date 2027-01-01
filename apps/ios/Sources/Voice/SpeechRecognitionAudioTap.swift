import AVFAudio

enum SpeechRecognitionAudioTap {
    /// Core Audio invokes this off MainActor. Append synchronously while its buffer is valid.
    nonisolated static func make(
        append: @escaping @Sendable (AVAudioPCMBuffer) -> Void,
        acceptsInput: (@Sendable () -> Bool)? = nil,
        onBuffer: (@Sendable (AVAudioPCMBuffer) -> Void)? = nil)
        -> AVAudioNodeTapBlock
    {
        { buffer, _ in
            guard acceptsInput?() ?? true else { return }
            append(buffer)
            onBuffer?(buffer)
        }
    }
}
