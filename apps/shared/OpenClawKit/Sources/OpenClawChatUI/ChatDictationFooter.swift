#if os(iOS)
import OpenClawKit
import SwiftUI

/// While dictating, the open phone composer's footer turns into the dictation controls: discard on the
/// leading side; the level, stop and send on the trailing side. The words land in the field itself.
enum ChatDictationFooterMetrics {
    /// The finish disc matches the primary disc beside it.
    static let finishDiscSize: CGFloat = CleanChatComposerMetrics.primaryVisualSize
    static let barWidth: CGFloat = 1.8
    static let barPitch: CGFloat = 3.5
    /// Bars stay shorter than the glyphs beside them.
    static let barMaxHeight: CGFloat = 14
    static let waveformHeight: CGFloat = 24
    /// Older bars dissolve over this distance at the leading edge.
    static let leadingFade: CGFloat = 16
    static let waveformTrailingGap: CGFloat = 8
}

/// Discards the words heard so far; the draft that was already in the field stays.
struct ChatDictationDiscardButton: View {
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: self.action) {
            Image(systemName: "trash")
                .font(OpenClawChatTypography.composerGlyph)
                .foregroundStyle(CleanChatComposerMetrics.footerInk)
                .frame(
                    width: CleanChatComposerMetrics.controlTouchSize,
                    height: CleanChatComposerMetrics.controlTouchSize)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Discard dictation")
        .accessibilityIdentifier("chat-dictation-discard")
    }
}

/// Stops listening and keeps the words in the field. A raised disc, the same size as Send beside it.
struct ChatDictationFinishButton: View {
    let phase: OpenClawChatDictationControl.Phase
    let action: @MainActor () -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Button(action: self.action) {
            ZStack {
                Circle()
                    .fill(Color(uiColor: OpenClawIOSBrand.raisedSurface))
                    // Dark mode lifts the disc above the field it sits on.
                    .overlay(Circle().fill(self.colorScheme == .dark ? Color.primary.opacity(0.13) : .clear))
                    .overlay(Circle().strokeBorder(self.edge, lineWidth: 0.5))
                    .shadow(color: .black.opacity(self.colorScheme == .dark ? 0.3 : 0.08), radius: 1.5, y: 1)
                if self.phase == .processing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "checkmark")
                        .font(OpenClawChatTypography.composerGlyph)
                        .foregroundStyle(CleanChatComposerMetrics.footerStrongInk)
                }
            }
            .frame(width: ChatDictationFooterMetrics.finishDiscSize, height: ChatDictationFooterMetrics.finishDiscSize)
            .frame(width: CleanChatComposerMetrics.controlTouchSize, height: CleanChatComposerMetrics.controlTouchSize)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // Only a running capture can stop; starting and finishing keep the disc in place.
        .disabled(self.phase != .listening)
        .accessibilityLabel("Stop dictation")
        .accessibilityHint("Keeps the words in the message")
        .accessibilityIdentifier("chat-dictation-finish")
    }

    private var edge: Color {
        self.colorScheme == .dark ? Color.primary.opacity(0.14) : Color(uiColor: OpenClawIOSBrand.border)
    }
}

/// The recent microphone level as rounded bars that scroll from the trailing edge.
struct ChatDictationWaveform: View {
    let phase: OpenClawChatDictationControl.Phase
    let level: @MainActor () -> Double
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var history = ChatDictationLevelHistory()

    var body: some View {
        let listening = self.phase == .listening
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !listening)) { timeline in
            // Resolve the level only in this leaf, as the control asks.
            let level = listening ? self.level() : 0
            let frame = self.history.advance(to: timeline.date, level: level, isRecording: listening)
            Canvas { context, size in
                ChatDictationWaveformRenderer.draw(
                    in: &context,
                    size: size,
                    frame: frame,
                    currentLevel: level,
                    phase: self.phase,
                    reduceMotion: self.reduceMotion)
            }
        }
        .frame(height: ChatDictationFooterMetrics.waveformHeight)
        .accessibilityHidden(true)
    }
}

/// Samples the level at a fixed rate so every bar is one moment of the recording.
@MainActor
final class ChatDictationLevelHistory {
    static let samplesPerSecond: Double = 11
    static let capacity = 96

    struct Frame {
        /// Newest last.
        var levels: [Double] = []
        /// Counts every sample ever taken, so a bar keeps its shape while it scrolls.
        var firstSerial = 0
        /// How far the newest bar has travelled toward the next slot, 0..<1.
        var progress: Double = 0
    }

    private var levels: [Double] = []
    private var serial = 0
    private var lastSample: Date?

    func advance(to date: Date, level: Double, isRecording: Bool) -> Frame {
        guard isRecording else {
            return Frame(levels: self.levels, firstSerial: self.serial - self.levels.count, progress: 0)
        }
        guard let lastSample else {
            self.lastSample = date
            return Frame(levels: self.levels, firstSerial: self.serial - self.levels.count, progress: 0)
        }
        let elapsed = max(0, date.timeIntervalSince(lastSample)) * Self.samplesPerSecond
        let steps = Int(elapsed)
        if steps > 0 {
            for _ in 0..<min(steps, Self.capacity) {
                self.levels.append(level)
                self.serial += 1
            }
            if self.levels.count > Self.capacity {
                self.levels.removeFirst(self.levels.count - Self.capacity)
            }
            self.lastSample = lastSample.addingTimeInterval(Double(steps) / Self.samplesPerSecond)
        }
        return Frame(
            levels: self.levels,
            firstSerial: self.serial - self.levels.count,
            progress: elapsed - Double(steps))
    }
}

enum ChatDictationWaveformRenderer {
    /// Below this the microphone hears the room, not a voice (Talk's own floor starts at 0.12).
    static let voiceThreshold = 0.12

    static func barHeight(level: Double, serial: Int) -> CGFloat {
        let metrics = ChatDictationFooterMetrics.self
        // A small fixed variation per bar keeps a steady sound from reading as a flat block.
        let variation = 0.78 + 0.22 * sin(Double(serial) * 1.93)
        let voice = max(0, level - self.voiceThreshold) / (1 - self.voiceThreshold)
        let height = metrics.barWidth + CGFloat(min(1, voice * 1.8) * variation) * 20
        return min(metrics.barMaxHeight, max(metrics.barWidth, height))
    }

    static func draw(
        in context: inout GraphicsContext,
        size: CGSize,
        frame: ChatDictationLevelHistory.Frame,
        currentLevel: Double,
        phase: OpenClawChatDictationControl.Phase,
        reduceMotion: Bool)
    {
        let metrics = ChatDictationFooterMetrics.self
        let ink = CleanChatComposerMetrics.footerStrongInk
        let midY = size.height / 2
        let slots = Int(size.width / metrics.barPitch) + 1
        // Reduce Motion: nothing scrolls or grows; the row only brightens with the voice.
        let still = reduceMotion || phase == .starting || phase == .idle
        let stillOpacity = phase == .listening
            ? 0.28 + 0.62 * min(1, max(0, currentLevel - self.voiceThreshold) * 2.5) : 0.2
        for slot in 0..<slots {
            let x = size.width - (CGFloat(slot) + (still ? 0 : CGFloat(frame.progress))) * metrics.barPitch -
                metrics.barWidth
            guard x > -metrics.barWidth else { continue }
            let fade = min(1, max(0, x / metrics.leadingFade))
            var height = metrics.barWidth
            var opacity = stillOpacity
            if !still {
                let index = frame.levels.count - 1 - slot
                let level = index >= 0 ? frame.levels[index] : 0
                if level > self.voiceThreshold {
                    height = self.barHeight(level: level, serial: frame.firstSerial + max(0, index))
                    opacity = 1
                } else {
                    opacity = 0.28
                }
            }
            let rect = CGRect(x: x, y: midY - height / 2, width: metrics.barWidth, height: height)
            context.fill(
                Path(roundedRect: rect, cornerRadius: metrics.barWidth / 2),
                with: .color(ink.opacity(opacity * fade)))
        }
    }
}
#endif
