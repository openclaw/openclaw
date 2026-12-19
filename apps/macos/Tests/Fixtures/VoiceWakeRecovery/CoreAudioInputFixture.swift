import CoreAudio
import Dispatch
import Foundation

/// The Core Audio boundary seen only by the standalone test executable.
final class CoreAudioInputFixture: @unchecked Sendable {
    struct Listener: @unchecked Sendable {
        let selector: AudioObjectPropertySelector
        let queue: DispatchQueue
        let callback: AudioObjectPropertyListenerBlock

        func signal() async {
            await withCheckedContinuation { done in
                self.queue.async {
                    var address = AudioObjectPropertyAddress(
                        mSelector: self.selector,
                        mScope: kAudioObjectPropertyScopeGlobal,
                        mElement: kAudioObjectPropertyElementMain)
                    self.callback(1, &address)
                    done.resume()
                }
            }
        }
    }

    struct Snapshot: Sendable {
        let attempts: Int
        let registered: Int
        let removed: Int
        let listeners: [Listener]
    }

    static let shared = CoreAudioInputFixture()
    private let lock = NSLock()
    private var inputHidden = false
    private var listeners: [AudioObjectPropertySelector: Listener] = [:]
    private var attempts = 0
    private var registered = 0
    private var removed = 0
    private var hiddenDefaultReads = 0

    func setInputHidden(_ hidden: Bool) {
        self.lock.withLock { self.inputHidden = hidden }
    }

    func defaultInput() -> AudioObjectID {
        self.lock.withLock {
            if self.inputHidden {
                self.hiddenDefaultReads += 1
                return kAudioObjectUnknown
            }
            return fixtureDevice
        }
    }

    func maskedInputReadCount() -> Int {
        self.lock.withLock { self.hiddenDefaultReads }
    }

    func captureAttempt() {
        self.lock.withLock { self.attempts += 1 }
    }

    func add(_ listener: Listener) {
        self.lock.withLock {
            self.registered += 1
            self.listeners[listener.selector] = listener
        }
    }

    func remove(_ selector: AudioObjectPropertySelector) {
        self.lock.withLock {
            self.removed += 1
            self.listeners.removeValue(forKey: selector)
        }
    }

    func snapshot() -> Snapshot {
        self.lock.withLock {
            Snapshot(
                attempts: self.attempts,
                registered: self.registered,
                removed: self.removed,
                listeners: Array(self.listeners.values))
        }
    }
}

private let systemObject = AudioObjectID(kAudioObjectSystemObject)
private let fixtureDevice: AudioObjectID = 23

/// These declarations shadow the imported Swift functions in this executable.
func AudioObjectGetPropertyDataSize(
    _ object: AudioObjectID,
    _ address: UnsafePointer<AudioObjectPropertyAddress>,
    _ qualifierSize: UInt32,
    _ qualifier: UnsafeRawPointer?,
    _ size: UnsafeMutablePointer<UInt32>) -> OSStatus
{
    switch (object, address.pointee.mSelector) {
    case (systemObject, kAudioHardwarePropertyDevices):
        size.pointee = UInt32(MemoryLayout<AudioObjectID>.size)
    case (fixtureDevice, kAudioDevicePropertyStreamConfiguration):
        guard address.pointee.mScope == kAudioDevicePropertyScopeInput else {
            return kAudioHardwareUnknownPropertyError
        }
        size.pointee = UInt32(MemoryLayout<AudioBufferList>.size)
    default:
        return kAudioHardwareUnknownPropertyError
    }
    return noErr
}

func AudioObjectGetPropertyData(
    _ object: AudioObjectID,
    _ address: UnsafePointer<AudioObjectPropertyAddress>,
    _ qualifierSize: UInt32,
    _ qualifier: UnsafeRawPointer?,
    _ size: UnsafeMutablePointer<UInt32>,
    _ data: UnsafeMutableRawPointer) -> OSStatus
{
    func write<T>(_ value: T) -> OSStatus {
        let bytes = UInt32(MemoryLayout<T>.size)
        guard size.pointee >= bytes else { return kAudioHardwareBadPropertySizeError }
        data.assumingMemoryBound(to: T.self).pointee = value
        size.pointee = bytes
        return noErr
    }

    switch (object, address.pointee.mSelector) {
    case (systemObject, kAudioHardwarePropertyDefaultInputDevice):
        return write(CoreAudioInputFixture.shared.defaultInput())
    case (systemObject, kAudioHardwarePropertyDevices):
        return write(fixtureDevice)
    case (fixtureDevice, kAudioDevicePropertyDeviceIsAlive):
        return write(UInt32(1))
    case (fixtureDevice, kAudioDevicePropertyStreamConfiguration):
        guard address.pointee.mScope == kAudioDevicePropertyScopeInput else {
            return kAudioHardwareUnknownPropertyError
        }
        return write(AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 0, mData: nil)))
    case (fixtureDevice, kAudioDevicePropertyDeviceUID), (fixtureDevice, kAudioObjectPropertyName):
        guard size.pointee >= MemoryLayout<Unmanaged<CFString>?>.size else {
            return kAudioHardwareBadPropertySizeError
        }
        return write(Optional(Unmanaged.passRetained("Voice Wake test microphone" as CFString)))
    default:
        return kAudioHardwareUnknownPropertyError
    }
}

func AudioObjectAddPropertyListenerBlock(
    _ object: AudioObjectID,
    _ address: UnsafePointer<AudioObjectPropertyAddress>,
    _ queue: DispatchQueue?,
    _ callback: @escaping AudioObjectPropertyListenerBlock) -> OSStatus
{
    guard object == systemObject, let queue else { return kAudioHardwareIllegalOperationError }
    CoreAudioInputFixture.shared.add(.init(selector: address.pointee.mSelector, queue: queue, callback: callback))
    return noErr
}

func AudioObjectRemovePropertyListenerBlock(
    _ object: AudioObjectID,
    _ address: UnsafePointer<AudioObjectPropertyAddress>,
    _ queue: DispatchQueue?,
    _ callback: @escaping AudioObjectPropertyListenerBlock) -> OSStatus
{
    guard object == systemObject else { return kAudioHardwareIllegalOperationError }
    CoreAudioInputFixture.shared.remove(address.pointee.mSelector)
    return noErr
}
