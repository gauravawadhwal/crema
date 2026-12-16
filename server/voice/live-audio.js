// Convert a continuous microphone stream to 20 ms of mono PCM16LE per packet.
// A weighted average carries fractional input samples across render quanta (44.1 kHz too).
class LiveMicrophone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.span = sampleRate / 16000;
    this.left = this.span;
    this.sum = this.pos = 0;
    this.packet = new DataView(new ArrayBuffer(640));
  }
  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;
    for (const sample of channel) {
      let width = 1;
      while (width > 0) {
        const used = Math.min(width, this.left);
        this.sum += sample * used;
        width -= used;
        this.left -= used;
        if (this.left < 1e-8) {
          this.packet.setInt16(this.pos, Math.round(Math.max(-1, Math.min(1, this.sum / this.span)) * 32767), true);
          this.left = this.span;
          this.sum = 0;
          this.pos += 2;
          if (this.pos === 640) {
            const buffer = this.packet.buffer;
            this.port.postMessage(buffer, [buffer]);
            this.packet = new DataView(new ArrayBuffer(640));
            this.pos = 0;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor("crema-live-mic", LiveMicrophone);
