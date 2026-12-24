import Foundation

/// The script that defines `window.cremaNative` at document start, in every frame whose
/// origin is the configured Crema address (the phone home and its Ask Crema frame).
enum BridgeScript {
    static let handlerName = "crema"

    static func source(origin: String, version: String) -> String {
        template
            .replacingOccurrences(of: "__ORIGIN__", with: jsString(origin))
            .replacingOccurrences(of: "__VERSION__", with: jsString(version))
    }

    static func jsString(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode(value), let text = String(data: data, encoding: .utf8) else { return "\"\"" }
        return text
    }

    private static let template = #"""
    (() => {
      const ORIGIN = __ORIGIN__, VERSION = __VERSION__;
      if (location.origin !== ORIGIN || window.cremaNative) return;
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.crema;
      if (!handler) return;
      const post = (msg) => handler.postMessage(msg);
      const quiet = (p) => { p.catch(() => {}); };
      const named = (e) => {
        const msg = String((e && e.message) || e || "NotReadableError");
        const err = new Error(msg);
        err.name = /^[A-Za-z]+Error$/.test(msg) ? msg : "NotReadableError";
        return err;
      };
      const decode = (b64) => {
        const s = atob(b64), u = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
        return new Float32Array(u.buffer);
      };
      let onChunk = null;
      window.cremaNative = Object.freeze({
        platform: "ios",
        version: VERSION,
        hello: () => post({ cmd: "hello" }),
        keepAwake: (on) => quiet(post({ cmd: "keepAwake", on: !!on })),
        haptic: (kind) => quiet(post({ cmd: "haptic", kind: String(kind) })),
        mic: Object.freeze({
          sampleRate: 16000,
          async start(cb) {
            onChunk = cb;
            try { await post({ cmd: "micStart" }); }
            catch (e) { onChunk = null; throw named(e); }
          },
          stop() { onChunk = null; quiet(post({ cmd: "micStop" })); },
        }),
        _mic(b64) { if (onChunk) onChunk(decode(b64)); },
      });
    })();
    """#
}
