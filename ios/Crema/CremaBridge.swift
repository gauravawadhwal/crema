import UIKit
import WebKit

/// Answers `window.cremaNative` calls from the web app. Only frames on the configured Crema
/// address are answered; the script doesn't define the bridge anywhere else either.
@MainActor
final class CremaBridge: NSObject, WKScriptMessageHandlerWithReply {
    static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    let address: URL
    private let mic = NativeMic()
    private weak var micWebView: WKWebView?
    private var micFrame: WKFrameInfo?
    private var keepingAwake = false

    init(address: URL) {
        self.address = address
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) async -> (Any?, String?) {
        let origin = message.frameInfo.securityOrigin
        guard ServerAddress.matches(scheme: origin.protocol, host: origin.host, port: origin.port, base: address) else {
            return (nil, "NotAllowedError")
        }
        guard let body = message.body as? [String: Any], let command = body["cmd"] as? String else {
            return (nil, "TypeError")
        }
        switch command {
        case "hello":
            return (["platform": "ios", "version": Self.appVersion, "mic": true], nil)
        case "keepAwake":
            setKeepAwake(body["on"] as? Bool ?? false)
            return (true, nil)
        case "haptic":
            Haptics.play(body["kind"] as? String ?? "")
            return (true, nil)
        case "micStart":
            guard let webView = message.webView else { return (nil, "NotReadableError") }
            micWebView = webView
            micFrame = message.frameInfo
            do {
                try await mic.start { [weak self] samples in
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated { self?.deliver(samples) }
                    }
                }
                return (true, nil)
            } catch NativeMic.Failure.denied {
                stopMic()
                return (nil, "NotAllowedError")
            } catch NativeMic.Failure.cancelled {
                return (nil, "AbortError")
            } catch {
                stopMic()
                return (nil, "NotReadableError")
            }
        case "micStop":
            stopMic()
            return (true, nil)
        default:
            return (nil, "TypeError")
        }
    }

    /// Stops the microphone and lets the screen sleep again: on a new page, a reload or when
    /// the web view goes away.
    func reset() {
        stopMic()
        setKeepAwake(false)
    }

    private func stopMic() {
        mic.stop()
        micFrame = nil
        micWebView = nil
    }

    private func deliver(_ samples: [Float]) {
        guard let webView = micWebView, let frame = micFrame, !samples.isEmpty else { return }
        let js = "window.cremaNative && window.cremaNative._mic(\"\(PCM.base64(samples))\")"
        webView.evaluateJavaScript(js, in: frame, in: .page, completionHandler: nil)
    }

    private func setKeepAwake(_ on: Bool) {
        guard on != keepingAwake else { return }
        keepingAwake = on
        UIApplication.shared.isIdleTimerDisabled = on
    }
}

enum Haptics {
    @MainActor
    static func play(_ kind: String) {
        switch kind {
        case "start": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case "stop": UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
        case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
        default: UISelectionFeedbackGenerator().selectionChanged()
        }
    }
}

/// Audio samples cross to the page as base64 of little-endian 32-bit floats.
enum PCM {
    static func base64(_ samples: [Float]) -> String {
        samples.withUnsafeBufferPointer { Data(buffer: $0) }.base64EncodedString()
    }

    static func decode(_ base64: String) -> [Float]? {
        guard let data = Data(base64Encoded: base64), data.count % 4 == 0 else { return nil }
        return data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    }
}
