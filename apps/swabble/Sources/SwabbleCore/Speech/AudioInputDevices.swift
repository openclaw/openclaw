#if os(macOS)
import AVFoundation
import CoreAudio

public struct AudioInputDevice: Equatable, Sendable {
    /// `AVCaptureDevice.uniqueID`, which Core Audio uses as the device UID.
    public let uid: String
    public let name: String

    public init(uid: String, name: String) {
        self.uid = uid
        self.name = name
    }
}

public enum AudioInputSelection: Equatable, Sendable {
    case systemDefault
    case device(AudioInputDevice)
    case unavailable(index: Int)
}

public enum AudioInputDevices {
    /// Input devices in the order that `mic list` numbers them.
    public static func list() -> [AudioInputDevice] {
        AVCaptureDevice.DiscoverySession(
            deviceTypes: [.microphone, .external],
            mediaType: .audio,
            position: .unspecified)
            .devices
            .map { AudioInputDevice(uid: $0.uniqueID, name: $0.localizedName) }
    }

    /// A negative index means that no device was selected.
    public static func selection(index: Int, in devices: [AudioInputDevice]) -> AudioInputSelection {
        guard index >= 0 else { return .systemDefault }
        guard devices.indices.contains(index) else { return .unavailable(index: index) }
        return .device(devices[index])
    }

    static func deviceID(forUID uid: String) -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var cfUID = uid as CFString
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = withUnsafeMutablePointer(to: &cfUID) { uidPointer in
            AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                UInt32(MemoryLayout<CFString>.size),
                uidPointer,
                &size,
                &deviceID)
        }
        guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }
        return deviceID
    }
}
#endif
