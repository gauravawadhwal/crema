// Loaded only by a configured, split voice listener. No conversation state
// crosses into the push-to-talk history or persists past this page.
liveVoice = (() => {
  const panel = byId("live-panel"), status = byId("live-status"), meter = byId("live-meter");
  const start = byId("start-live"), pause = byId("live-pause"), end = byId("live-end");
  const use = byId("live-note"), keep = byId("live-keep"), stop = byId("live-stop"), replay = byId("live-replay");
  const log = byId("live-log"), records = byId("live-records");
  const lost = "Live connection lost. Check the connection and try again.";
  let current = null, pinned = null, replaying = null, refreshLatest = false;
  let lastReply = null, drafted = "", heard = "";
  function stopReplay() {
    if (!replaying) return;
    const audio = replaying;
    replaying = null;
    audio.pause();
    URL.revokeObjectURL(audio.src);
    audioSession("auto");
    offerReplay();
  }
  function offerReplay() {
    replay.hidden = muted || !lastReply;
    replay.textContent = replaying ? "Stop audio" : !current ? "Play answer" :
      quiet() ? "End and play answer" : "Can’t hear? End and play answer";
  }
  function flush(s) {
    for (const node of s.sources) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    s.sources.clear();
    s.next = 0;
    stop.hidden = true;
  }
  function update() {
    start.hidden = byId("live-disclosure").hidden = !liveReady || busy || !panel.hidden;
    if (muted) stopReplay();
    const s = current;
    if (s?.finish) {
      if (!eligible(false)) close(s.finish);
      return;
    }
    offerReplay();
    if (!s?.ready) return;
    audioSession("play-and-record");
    if ((muted || quiet()) && s.sources.size) {
      flush(s);
      s.silent = true;
    }
    byId("live-hint").textContent = muted ? "Replies muted · captions on" :
      quiet() ? "Quiet hours · captions on" : "Speak to interrupt. Pause the mic before grinding.";
  }
  function releaseMic(s) {
    s.ready = false;
    s.tap?.disconnect();
    s.tap = null;
    s.stream?.getTracks().forEach(t => t.stop());
    if (s.socket) {
      s.socket.onmessage = s.socket.onerror = s.socket.onclose = null;
      s.socket.close();
    }
  }
  function close(reason, retry = "Reconnect") {
    const s = current;
    if (!s) return;
    current = null; // All late callbacks, including a delayed permission grant, are inert.
    clearInterval(s.timer);
    s.abort.abort();
    flush(s);
    releaseMic(s);
    s.context?.close().catch(() => {});
    audioSession("auto");
    status.textContent = reason;
    byId("live-hint").textContent = "Mic off. A new conversation starts fresh.";
    meter.hidden = stop.hidden = keep.hidden = true;
    offerReplay();
    pause.hidden = !retry;
    pause.textContent = retry;
    end.textContent = "Back to push to talk";
  }
  function back() {
    stopReplay();
    close("Live ended.");
    panel.hidden = true;
    byId("workspace").classList.remove("live");
    controls(false);
    start.focus();
  }
  function cards(extra = [], coffees = []) {
    records.replaceChildren();
    if (pinned || extra.length) records.append(element("small", "Records shared with Gemini"));
    const shown = new Set(), more = element("details");
    more.append(element("summary", "More records"));
    for (const shot of [pinned, ...extra]) {
      if (!shot || shown.has(shot.id)) continue;
      shown.add(shot.id);
      const row = element("article");
      const title = element("span", (shot === pinned ? "Pinned · " : "") + date(shot));
      title.className = "label";
      row.append(title, element("b", shot.coffee || "No coffee recorded"),
        element("small", (shot.doseIsTarget ? "Target " : "") + value(shot.doseG, "g") + " → " +
          value(shot.yieldG, "g") + " · " + value(shot.seconds, "s") + " · Grind " + (shot.grind ?? "–")));
      (shown.size > 3 ? more : records).append(row);
    }
    if (shown.size > 3) records.append(more);
    message("live-coffees", coffees.length ?
      "Open coffees · " + coffees.map(c => [c.roaster, c.name].filter(Boolean).join(" ")).join(", ") : "");
  }
  function listening(s) {
    if (s !== current || s.sources.size) return;
    if (s.finish) return close(s.finish);
    if (keep.hidden) status.textContent = "Listening · mic on";
  }
  function words() { return (drafted + " " + heard).replace(/\s+/g, " ").trim(); }
  function offerNote() {
    use.textContent = words() ? "Use as tasting" : "Type a tasting note";
    use.hidden = !pinned;
  }
  function beginReply(s) {
    if (!s.complete) return;
    s.complete = s.silent = false;
    use.hidden = true;
  }
  function caption(from, text) {
    let entry = log.lastElementChild;
    if (entry?.dataset.from !== from) {
      entry = element(from === "you" ? "p" : "section");
      entry.dataset.from = from;
      entry.className = from === "you" ? "said" : "reply panel stack";
      if (from === "crema") {
        const label = element("span", "Crema · Gemini Live");
        label.className = "label";
        entry.append(label, element("p"));
      }
      log.append(entry);
    }
    (from === "you" ? entry : entry.querySelector("p")).textContent += text;
    entry.scrollIntoView({ block: "nearest" });
  }
  function play(s, data) {
    if (!data.byteLength || data.byteLength % 2) return close(lost);
    const pcm = new DataView(data), samples = new Float32Array(data.byteLength / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(2 * i, true) / 32768;
    s.chunks.push(samples);
    if (!eligible(false) || s.silent) { s.silent = true; return; }
    const ac = s.context;
    const buffer = ac.createBuffer(1, samples.length, 24000);
    buffer.copyToChannel(samples, 0);
    const node = ac.createBufferSource();
    node.buffer = buffer;
    node.connect(ac.destination);
    const when = s.next > ac.currentTime ? s.next : ac.currentTime + .08;
    s.next = when + buffer.duration;
    s.sources.add(node);
    node.onended = () => {
      s.sources.delete(node);
      node.disconnect();
      if (s !== current || s.sources.size) return;
      stop.hidden = true;
      listening(s);
    };
    node.start(when);
    status.textContent = "Speaking · mic on";
    stop.hidden = false;
  }
  function incoming(s, data) {
    if (data instanceof ArrayBuffer) {
      beginReply(s);
      play(s, data);
      return;
    }
    const m = JSON.parse(data);
    if (m.type === "end") {
      if (m.refresh) {
        pinned = null;
        liveReady = false;
        refreshLatest = true;
        close(m.reason, "");
        end.textContent = "Refresh Latest";
      } else close(m.reason);
      return;
    }
    if (m.type === "pong") { s.heartbeat = performance.now(); return; }
    if (m.type === "ready") {
      s.ready = true;
      s.lastMic = s.heartbeat = performance.now();
      end.textContent = "End";
      pause.textContent = "Pause mic";
      pause.hidden = meter.hidden = false;
      update();
      listening(s);
      return;
    }
    if (m.type === "idle") {
      keep.hidden = false;
      status.textContent = "Ending in 10 seconds · mic on";
      return;
    }
    keep.hidden = true;
    if (m.type === "interrupted") {
      flush(s);
      s.chunks = [];
      heard += " ";
      const cut = [...log.children].findLast(e => e.dataset.from === "crema" && !e.dataset.done);
      if (cut) {
        cut.append(element("small", "Reply interrupted"));
        cut.dataset.from = "cut";
      }
      listening(s);
    } else if (m.type === "turn") {
      const replied = !s.complete;
      s.complete = true;
      const last = log.lastElementChild;
      if (last?.dataset.from === "you") last.dataset.from = "asked";
      for (const entry of log.children) entry.dataset.done = "true";
      if (!m.interrupted) {
        if (heard.trim()) {
          drafted = replied ? heard : words();
          heard = "";
        }
        offerNote();
        if (s.chunks.length) {
          const full = new Float32Array(s.chunks.reduce((n, a) => n + a.length, 0));
          let at = 0;
          for (const chunk of s.chunks) { full.set(chunk, at); at += chunk.length; }
          lastReply = encodeWav(full, 24000);
          s.chunks = [];
        }
      }
      if (m.finish && s.sources.size) {
        // No more streaming. Let the last complete answer drain unless stopped.
        s.finish = m.finish;
        releaseMic(s);
        pause.hidden = meter.hidden = replay.hidden = true;
        status.textContent = "Speaking · mic off";
        byId("live-hint").textContent = "Last answer · five questions reached";
        return;
      }
      update();
      listening(s);
    } else if (m.type === "input") {
      if (m.late) drafted += m.text;
      else heard += m.text;
      caption("you", m.text);
      if (!use.hidden) offerNote();
      listening(s);
    } else if (m.type === "output") {
      caption("crema", m.text);
    } else {
      beginReply(s);
      if (m.type === "checking") status.textContent = "Checking records · mic on";
      else if (m.type === "records") cards(m.cards, m.coffees);
    }
  }
  function microphone(s, data) {
    if (current !== s || !s.ready) return;
    const now = performance.now();
    if ((quiet() || muted) && s.sources.size) update();
    s.stalled = s.socket.bufferedAmount > 16000 ? s.stalled + 1 : 0;
    if (document.hidden || now - s.heartbeat > 6000 || s.socket.readyState !== WebSocket.OPEN ||
      s.stalled > 300) return close(lost);
    s.lastMic = now;
    const samples = new Int16Array(data);
    let power = 0;
    for (const n of samples) power += n * n;
    const level = Math.sqrt(power / samples.length) / 32768;
    meter.value = Math.min(1, level * 8);
    s.loud = level > .65 ? s.loud + 1 : 0;
    if (s.loud >= 50) return close("Too noisy. Try push to talk after grinding.");
    if (!s.stalled) s.socket.send(data);
  }
  async function begin() {
    if (current || document.hidden || !liveReady || recording || byId("sheet").open) return;
    stopReplay();
    stopAudio();
    releaseClip();
    const s = current = { abort: new AbortController(), sources: new Set(), chunks: [], loud: 0, stalled: 0, complete: true };
    pinned = latest;
    lastReply = null;
    drafted = heard = "";
    controls(true);
    byId("workspace").classList.add("live");
    panel.hidden = false;
    byId("live-target").textContent = pinned ? [pinned.coffee, date(pinned)].filter(Boolean).join(" · ") : "No shot selected";
    status.textContent = "Connecting · audio stays here";
    byId("live-hint").textContent = "Allow microphone access in Safari to speak.";
    pause.hidden = meter.hidden = use.hidden = keep.hidden = stop.hidden = replay.hidden = true;
    log.replaceChildren();
    end.textContent = "Cancel";
    meter.value = 0;
    cards();
    window.scrollTo(0, 0);
    const started = performance.now();
    s.timer = setInterval(() => {
      if (current !== s) return;
      const now = performance.now();
      if (s.finish) return update();
      if (!s.ready) {
        if (now - started > 20000) close("Live didn’t start. Check microphone access or try typing.");
        return;
      }
      if (now - s.heartbeat >= 6000 || now - s.lastMic > 2000 || s.socket.readyState !== WebSocket.OPEN) return close(lost);
      s.socket.send("ping");
      update();
    }, 2000);
    try {
      audioSession("play-and-record");
      const ac = s.context = new AudioContext();
      const permission = navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }).then(stream => {
        if (current !== s) stream.getTracks().forEach(t => t.stop());
        else s.stream = stream;
      });
      await Promise.all([permission, ac.resume(), ac.audioWorklet.addModule("/voice/live-audio.js")]);
      if (current !== s) return;
      if (ac.state !== "running" || document.hidden) return close("Audio interrupted. Start again.");
      ac.onstatechange = () => {
        if (s === current && ac.state !== "running") close("Audio interrupted. Start again.");
      };
      const track = s.stream.getAudioTracks()[0];
      track.onended = track.onmute = () => { if (s === current) close("Microphone interrupted. Start again."); };
      const tap = s.tap = new AudioWorkletNode(ac, "crema-live-mic");
      tap.port.onmessage = event => microphone(s, event.data);
      tap.onprocessorerror = () => { if (s === current) close("Microphone unavailable. Try push to talk."); };
      ac.createMediaStreamSource(s.stream).connect(tap);
      tap.connect(ac.destination); // Worklet emits silence, never microphone feedback.
      const result = await api("live/ticket", JSON.stringify({
        id: pinned?.id ?? null, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }), s.abort.signal);
      if (current !== s) return;
      const ws = s.socket = new WebSocket("wss://" + location.host + "/api/voice/live");
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { if (s === current) ws.send(JSON.stringify({ ticket: result.ticket })); };
      ws.onmessage = e => {
        if (s !== current) return;
        try { incoming(s, e.data); } catch { close(lost); }
      };
      ws.onerror = ws.onclose = () => { if (s === current) close(lost); };
    } catch (e) {
      if (current === s) close(e.status ? e.message : "Live unavailable. Check microphone access or try typing.");
    }
  }
  start.onclick = begin;
  end.onclick = () => {
    if (current && lastReply) return close("Live ended.", "Start again");
    back();
    if (refreshLatest) show(!!latest);
    refresh(false, refreshLatest);
    refreshLatest = false;
  };
  pause.onclick = () => current ? close("Mic paused.", "Resume") : begin();
  keep.onclick = () => {
    if (!current || current.socket.readyState !== WebSocket.OPEN) return;
    current.socket.send("keep");
    keep.hidden = true;
    listening(current);
  };
  stop.onclick = () => {
    if (!current) return;
    current.silent = true;
    flush(current);
    listening(current);
  };
  use.onclick = () => {
    if (!pinned) return;
    const text = words();
    back();
    confirmNote(pinned, text, []);
  };
  replay.onclick = () => {
    if (replaying) { stopReplay(); return; }
    if (!lastReply || !eligible(true)) return;
    close("Live ended. Check volume, Silent Mode and audio output.");
    const audio = replaying = new Audio(URL.createObjectURL(lastReply));
    offerReplay();
    audioSession("playback");
    audio.onended = audio.onerror = () => { if (audio === replaying) stopReplay(); };
    audio.play().catch(() => { if (audio === replaying) stopReplay(); });
  };
  update();
  return { update, suspend() {
    lastReply = null;
    stopReplay();
    close("Live ended. Start again when ready.", "Start again");
    offerReplay();
  } };
})();
