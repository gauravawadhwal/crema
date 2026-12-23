/* Records until the speaker pauses (or Stop, or 30 s) and returns a WAV blob, or null when
   nobody spoke. ctl.stop(go) ends it early; go=false throws the recording away. */
async function recordVoice(ctl, onLevel) {
  if (window.cremaNative?.mic) return recordVoiceNative(ctl, onLevel);
  const ac = new (window.AudioContext || window.webkitAudioContext)();                             // made inside the tap, so iOS lets it run
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { ac.close(); throw e; }
  if (ctl.cancelled) { stream.getTracks().forEach((t) => t.stop()); ac.close(); return null; }
  ctl.stop = () => { ctl.cancelled = true; stream.getTracks().forEach((t) => t.stop()); ac.close(); ctl.onStop?.(false); };
  try { await ac.resume(); }
  catch (err) { if (ctl.cancelled) return null; stream.getTracks().forEach((t) => t.stop()); ac.close(); throw err; }
  if (ctl.cancelled) return null;
  const src = ac.createMediaStreamSource(stream), mute = ac.createGain(); mute.gain.value = 0;
  const chunks = [], gate = voiceGate(performance.now());
  let tap;
  return new Promise((resolve) => {
    let done = false, timer = null;
    const finish = (keep) => {
      if (done) return; done = true;
      clearInterval(timer);
      try { tap.disconnect(); src.disconnect(); } catch {}
      stream.getTracks().forEach((t) => t.stop()); ac.close();
      resolve(keep && gate.heard ? encodeWav(downsample(chunks, ac.sampleRate, 16000), 16000) : null);
    };
    ctl.stop = (go = true) => { finish(go); ctl.onStop?.(go); };
    const onChunk = (buf) => {
      if (done) return;
      chunks.push(buf);
      onLevel(gate.push(buf, performance.now()));
    };
    // Checked on a clock, not per chunk, so it still ends if the microphone stops sending.
    timer = setInterval(() => { if (gate.check(performance.now())) finish(true); }, 100);
    stream.getAudioTracks()[0]?.addEventListener("ended", () => finish(true));
    // An AudioWorklet where there is one; the older ScriptProcessor otherwise.
    (async () => {
      if (ac.audioWorklet && window.AudioWorkletNode) {
        try {
          const code = `registerProcessor("crema-tap", class extends AudioWorkletProcessor {
            constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
            process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) for (let i = 0; i < ch.length; i++) { this.buf[this.n++] = ch[i]; if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; } } return true; } });`;
          const url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
          await ac.audioWorklet.addModule(url); URL.revokeObjectURL(url);
          if (done) return;
          tap = new AudioWorkletNode(ac, "crema-tap");
          tap.port.onmessage = (e) => onChunk(e.data);
        } catch { tap = null; }
      }
      if (done) return;
      if (!tap) { tap = ac.createScriptProcessor(2048, 1, 1); tap.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0))); }
      if (done) return;
      src.connect(tap); tap.connect(mute); mute.connect(ac.destination);
    })().catch(() => finish(false));
  });
}
/* The same recording in the iPhone app (ios/), which captures the microphone itself and sends
   16 kHz samples, so it works on a plain-http page too. Same pause rules, meter and WAV. */
async function recordVoiceNative(ctl, onLevel) {
  const mic = window.cremaNative.mic, chunks = [];
  let gate = null, done = false, timer = null, resolve;
  const result = new Promise((r) => (resolve = r));
  const finish = (keep) => {
    if (done) return; done = true;
    clearInterval(timer); mic.stop();
    resolve(keep && gate?.heard ? encodeWav(downsample(chunks, mic.sampleRate, 16000), 16000) : null);
  };
  await mic.start((buf) => {
    if (done || !gate) return;
    chunks.push(buf);
    onLevel(gate.push(buf, performance.now()));
  });
  if (ctl.cancelled) { finish(false); return null; }
  gate = voiceGate(performance.now());
  ctl.stop = (go = true) => { finish(go); ctl.onStop?.(go); };
  timer = setInterval(() => { if (gate.check(performance.now())) finish(true); }, 100);
  return result;
}
/* When to stop recording: after a 1.6 s pause once someone has spoken, after 8 s if nobody
   has, or at 30 s. Speech is anything well above the room's noise floor (the quietest moment
   so far, drifting up slowly), so a fan or the machine's pump doesn't count. */
function voiceGate(t0) {
  let floor = null, quietSince = null;
  const g = {
    heard: false,
    push(buf, now) {                                     // → level for the meter, 0–1
      let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      floor = floor == null ? rms : Math.min(rms, floor * 1.002);
      // Capped, so a voice that starts the moment recording does still counts as speech.
      if (rms > Math.max(0.012, Math.min(floor * 3, 0.06))) { g.heard = true; quietSince = null; } else if (quietSince == null) quietSince = now;
      return Math.min(1, rms / 0.12);
    },
    check(now) {                                         // → why to stop, or null
      if (g.heard && quietSince != null && now - quietSince > 1600) return "pause";
      if (!g.heard && now - t0 > 8000) return "silent";
      if (now - t0 > 30000) return "max";
      return null;
    },
  };
  return g;
}
// Averages each output sample's span of input: a crude low-pass that's plenty for speech.
function downsample(chunks, from, to) {
  const len = chunks.reduce((n, c) => n + c.length, 0), all = new Float32Array(len);
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  if (from <= to) return all;
  const ratio = from / to, out = new Float32Array(Math.floor(len / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio), b = Math.min(len, Math.floor((i + 1) * ratio));
    let sum = 0; for (let k = a; k < b; k++) sum += all[k];
    out[i] = sum / Math.max(1, b - a);
  }
  return out;
}
function encodeWav(samples, rate) {
  const v = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([v], { type: "audio/wav" });
}
