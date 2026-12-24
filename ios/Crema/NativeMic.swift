import AVFoundation

/// Records the microphone as 16 kHz mono floats, the format the web app's voice code
/// already works in. A page served over plain http can't open the microphone itself
/// (browsers allow it only on https), so the app records and hands the samples over.
@MainActor
final class NativeMic {
    enum Failure: Error { case denied, unavailable, cancelled }

    static let sampleRate = 16_000.0
    private var engine: AVAudioEngine?
    private var generation = 0

    func start(onChunk: @escaping @Sendable ([Float]) -> Void) async throws {
        stop()
        generation += 1
        let mine = generation
        let granted = await AVAudioApplication.requestRecordPermission()
        guard mine == generation else { throw Failure.cancelled }
        guard granted else { throw Failure.denied }

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
        try session.setActive(true)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0,
              let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: inFormat, to: outFormat) else {
            throw Failure.unavailable
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: inFormat, block: Self.tap(converter: converter, format: outFormat, onChunk: onChunk))
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        self.engine = engine
    }

    func stop() {
        generation += 1
        guard let engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        self.engine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Runs on the audio thread, so it is built outside the main actor.
    nonisolated private static func tap(converter: AVAudioConverter, format: AVAudioFormat,
                                        onChunk: @escaping @Sendable ([Float]) -> Void) -> AVAudioNodeTapBlock {
        return { buffer, _ in
            if let samples = convert(buffer, with: converter, to: format) { onChunk(samples) }
        }
    }

    nonisolated static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to format: AVAudioFormat) -> [Float]? {
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, error == nil, out.frameLength > 0, let data = out.floatChannelData else { return nil }
        return Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
    }
}
