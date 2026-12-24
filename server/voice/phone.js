"use strict";
const byId = id => document.getElementById(id);
const element = (tag, text) => {
  const el = document.createElement(tag);
  el.textContent = text ?? "";
  return el;
};
const message = (id, text = "") => {
  byId(id).textContent = text;
  byId(id).hidden = !text;
};
const storageKey = "crema:voiceToken";
const pairing = byId("setup").dataset.pairing === "on";
let token = pairing ? sessionStorage.getItem(storageKey) : null;
let muted = localStorage.getItem("crema:voiceMuted") === "true";
let latest = null, tasting = false, busy = false, polling = false, recording = null;
let tags = [], historyTurns = [], draft = null, draftAnswer = null, speech = null;
let cloudSpeech = false, debrief = null, clip = null, primed = false, audioRevision = 0;
let liveReady = false, liveVoice = null;
const player = byId("player");
const clock = shot => new Date(shot.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const date = shot => new Date(shot.timestamp).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }) + " · " + clock(shot);
// The iPhone app (ios/) records natively, so there the microphone works on plain http too.
const nativeMic = !!window.cremaNative?.mic;
const canRecord = typeof recordVoice === "function" && (nativeMic || (window.isSecureContext && navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext)));
byId("insecure").hidden = window.isSecureContext;
if (nativeMic) byId("insecure").textContent = "HTTP is unencrypted. Use Crema only on a trusted network.";
byId("pair").hidden = !pairing;
byId("loading").hidden = pairing;
if (!pairing) byId("context").after(byId("privacy"), byId("insecure"));

const home = location.pathname === "/voice/home" && window !== parent;
const away = () => home && !window.frameElement?.getClientRects().length;
if (home) {
  const root = document.documentElement;
  root.classList.add("home");
  function theme() {
    const skin = getComputedStyle(parent.document.documentElement);
    for (const name of ["bg", "surface", "surface-2", "line", "fg", "muted", "accent", "accent-ink", "pressure", "flow", "weight", "bad", "r", "font-body", "font-display", "font-mono"]) {
      root.style.setProperty("--" + name, skin.getPropertyValue("--" + name));
    }
    root.style.setProperty("--ink", "var(--accent-ink)");
    root.style.colorScheme = skin.colorScheme;
  }
  theme();
  document.querySelector("header b").textContent = "Ask Crema";
  byId("ask").textContent = "Question";
  // Put speech and typing before the record, even on a small phone with a long review.
  byId("workspace").prepend(byId("dock"));
  byId("dock").prepend(document.querySelector("nav"));
  byId("cards").before(byId("debrief"));
  window.addEventListener("crema:leave", suspend);
  window.addEventListener("crema:enter", () => {
    theme();
    // Existing canvases do not pick up a changed skin from CSS alone.
    if (!busy && !byId("sheet").open && !byId("workspace").hidden) show(tasting);
    refresh();
  });
}

function unpair() {
  liveVoice?.suspend();
  sessionStorage.removeItem(storageKey);
  stopAudio();
  releaseClip();
  recording?.stop(false);
  location.reload();
}
byId("forget").onclick = unpair;

async function api(route, body, signal) {
  const headers = {};
  if (route === "live/ticket") headers["x-crema-live"] = "1";
  if (token) headers.authorization = "Bearer " + token;
  if (typeof body === "string") headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch("/api/voice/" + route, {
      method: body ? "POST" : "GET", headers, body, redirect: "error",
      signal: signal ?? AbortSignal.timeout(route === "turn" ? 195000 : 20000),
    });
  } catch {
    throw new Error(route === "note" ? "Connection lost. Check the shot before retrying." : "Can’t reach Crema. Check your connection and try again.");
  }
  if (response.status === 401 && !byId("workspace").hidden) unpair();
  if (route === "speech" && response.ok) {
    if (response.headers.get("content-type") !== "audio/wav") throw new Error("Invalid audio.");
    return response.blob();
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || "Crema didn’t respond. Try again."), { status: response.status });
  return data;
}

// Automatic speech observes the phone clock. Manual playback still needs a tap.
function quiet() {
  const hour = new Date().getHours();
  return hour >= 22 || hour < 7;
}
function canSpeak() {
  try {
    return typeof window.speechSynthesis?.speak === "function" && typeof window.SpeechSynthesisUtterance === "function";
  } catch { return false; }
}
function refreshSound() {
  byId("sound").textContent = muted ? "Unmute" : "Mute";
  byId("sound").setAttribute("aria-pressed", String(muted));
  const unavailable = !liveReady && !cloudSpeech && !canSpeak();
  byId("sound").disabled = unavailable;
  byId("play").disabled = byId("hear").disabled = byId("hush").disabled = busy;
  liveVoice?.update();
  const mic = canRecord ? "" : "Microphone needs HTTPS and browser access. ";
  byId("hint").textContent = mic + (unavailable ? "Speech unavailable." : muted ? "Replies muted." :
    quiet() ? "Quiet hours · 22:00–07:00 · tap to play" : "Spoken replies · quiet hours 22:00–07:00");
}
// WebKit can require speak() in a gesture before it accepts a delayed reply.
// Clear the primer immediately. A broken speech engine must never block sending.
function primeSpeech(manual = false) {
  if (!eligible(manual)) return;
  if (cloudSpeech && !primed && !clip) {
    primed = true;
    try {
      // Use this same element for the reply. Never wait for silence before opening the mic.
      setClip("", encodeWav(new Float32Array(800), 16000));
      player.play().catch(() => {});
    } catch { /* A manual play tap can still work. */ }
  }
  if (!canSpeak()) return;
  try {
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(""));
  } catch {
    // The real utterance has its own error feedback and manual retry.
  } finally { cancelSpeech(); }
}
function cancelSpeech() {
  try { window.speechSynthesis?.cancel(); } catch { /* Still reset the controls. */ }
}
function playbackMessage(text) {
  message("playback", text);
  message("sheetPlayback", byId("sheet").open ? text : "");
}
function eligible(manual) {
  return !muted && !document.hidden && !away() && (manual || !quiet());
}
function audioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* Optional on Safari. */ }
}
function releaseClip() {
  if (!clip) return;
  player.removeAttribute("src");
  player.load();
  URL.revokeObjectURL(clip.url);
  clip = null;
}
function setClip(text, blob) {
  releaseClip();
  clip = { text, url: URL.createObjectURL(blob) };
  player.src = clip.url;
}
function stopAudio() {
  audioRevision++;
  const current = speech;
  speech = null; // Ignore late events, including synchronous errors from cancel().
  if (current) {
    clearTimeout(current.timer);
    current.controller?.abort();
    if (current.utterance) cancelSpeech();
  }
  player.onpause = player.onplaying = player.onwaiting = player.onstalled = player.onended = player.onerror = null;
  player.pause();
  audioSession("auto");
  byId("play").textContent = byId("hush").textContent = "Play answer";
  byId("hear").textContent = cloudSpeech ? "Hear with Gemini" : "Tap to hear";
  byId("hush").hidden = !draftAnswer || !cloudSpeech || !byId("sheet").open;
  playbackMessage("");
}
const soundHint = "Turn off Silent Mode and raise media volume.";
function label(button, action) {
  byId(button).textContent = byId("hush").textContent = action;
  byId("hush").hidden = !draftAnswer || !byId("sheet").open;
}
async function speak(button, text, signed, manual = true) {
  const playing = speech?.button === button;
  stopAudio();
  if (playing || (!manual && !eligible(false))) return;
  if (document.hidden) return playbackMessage("Keep this tab open and tap to play.");
  if (muted) return playbackMessage("Replies muted. Tap Unmute, then try again.");
  if (!text.trim()) return playbackMessage("There’s no text to read.");
  if (!cloudSpeech || !signed) return browserSpeech(button, text);
  if (manual && clip?.text !== text) primeSpeech(true);
  const current = speech = { button, controller: new AbortController(), started: false };
  label(button, "Stop audio");
  function retry() {
    if (speech !== current) return;
    stopAudio();
    playbackMessage("Tap to play the audio. Check media volume and output.");
  }
  function failed() {
    if (speech !== current) return;
    if (current.started || (clip?.text === text && player.currentTime > 0)) return retry(); // Never repeat a partially heard answer.
    stopAudio();
    releaseClip();
    if (eligible(manual)) browserSpeech(button, text);
  }
  function stalled() {
    if (speech !== current) return;
    clearTimeout(current.timer);
    current.timer = setTimeout(retry, 3500);
  }
  if (clip?.text !== text) {
    playbackMessage("Preparing Gemini audio…");
    current.timer = setTimeout(() => current.controller.abort(), 35000);
    try {
      const blob = await api("speech", JSON.stringify(signed), current.controller.signal);
      if (speech !== current) return;
      clearTimeout(current.timer);
      setClip(text, blob);
    } catch (error) {
      if (speech === current && error.status === 400) {
        stopAudio();
        return playbackMessage(button === "play" ? "Answer expired. Ask again." : "Speech expired. Tap Hear with Gemini again.");
      }
      return failed();
    }
  }
  // On a manual retry the ready blob takes this path synchronously in the tap.
  if (!eligible(manual)) return stopAudio();
  audioSession("playback");
  playbackMessage("Starting audio…");
  player.onplaying = () => {
    if (speech !== current || player.paused) return;
    if (!eligible(manual)) return stopAudio();
    clearTimeout(current.timer);
    current.started = true;
    playbackMessage("Playing Gemini audio");
  };
  player.onwaiting = player.onstalled = stalled;
  player.onpause = () => {
    if (current.started && player.paused && !player.ended) retry();
  };
  player.onended = () => {
    if (speech === current && player.ended) stopAudio();
  };
  player.onerror = () => { if (player.error) failed(); };
  stalled();
  try {
    player.currentTime = 0;
    await player.play();
  } catch (error) {
    if (error.name === "NotSupportedError" || player.error) failed();
    else retry();
  }
}
function browserSpeech(button, text) {
  function retry(reason) {
    stopAudio();
    label(button, "Retry audio");
    playbackMessage(reason + " " + soundHint);
  }
  if (!canSpeak()) return retry("Speech unavailable in this browser.");
  try {
    const synth = window.speechSynthesis;
    if (synth.pending || synth.speaking) synth.cancel();
    if (synth.paused) synth.resume();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "en-AU";
    // Global pending/speaking flags can stay true even when nothing starts.
    const current = speech = { button, utterance, started: false };
    const noStart = () => {
      if (speech === current && !current.started) retry("Speech didn’t start.");
    };
    current.timer = setTimeout(noStart, 2500);
    label(button, "Stop audio");
    playbackMessage("Starting audio…");
    utterance.onstart = () => {
      if (speech !== current) return;
      current.started = true;
      clearTimeout(current.timer);
      playbackMessage("No sound? " + soundHint);
    };
    utterance.onend = () => {
      if (speech !== current) return;
      if (!current.started) return noStart();
      speech = null;
      stopAudio();
      playbackMessage("No sound? " + soundHint);
    };
    utterance.onerror = event => {
      if (speech !== current) return;
      if (event.error === "not-allowed") return retry("The browser blocked speech.");
      if (event.error === "audio-busy") return retry("Speech failed. Audio is busy.");
      retry("Speech failed.");
    };
    synth.speak(utterance);
  } catch { retry("Speech failed."); }
}
byId("sound").onclick = () => {
  muted = !muted;
  localStorage.setItem("crema:voiceMuted", String(muted));
  stopAudio();
  refreshSound();
};
let hearing = false;
byId("hear").onclick = async () => {
  if (hearing) return;
  if (!cloudSpeech || speech?.button === "hear") return speak("hear", debrief.words, debrief.speech);
  primeSpeech(true);
  const revision = audioRevision, shot = latest;
  hearing = true;
  try {
    const data = await api("latest");
    if (revision !== audioRevision || byId("workspace").hidden) return;
    if (data.shot?.id !== shot?.id || data.shot?.review !== shot?.review || data.shot?.note.text !== shot?.note.text ||
      JSON.stringify(data.shot?.note.tags) !== JSON.stringify(shot?.note.tags)) {
      return playbackMessage("The latest shot changed. Close this, reopen Latest and tap again.");
    }
    debrief = { words: data.words, speech: data.speech };
    speak("hear", debrief.words, debrief.speech);
  } catch (error) { playbackMessage(error.message); } finally { hearing = false; }
};
byId("play").onclick = byId("hush").onclick = () => {
  const turn = byId("sheet").open ? draftAnswer : historyTurns.at(-1);
  if (turn) speak("play", turn.answer, turn.speech);
};
byId("words").oninput = byId("note").oninput = () => { if (speech) stopAudio(); };

function chart(article, points) {
  const duration = points.at(-1)?.t;
  if (!duration) return;
  const canvas = element("canvas"), legend = element("div");
  const ctx = canvas.getContext("2d"), style = getComputedStyle(document.documentElement);
  const width = canvas.width = 700, height = canvas.height = 204;
  legend.className = "legend";
  ctx.strokeStyle = style.getPropertyValue("--line");
  for (let y = 51; y < height; y += 51) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
  }
  for (const [key, title] of [["pressure", "Pressure"], ["flow", "Flow"], ["weight", "Weight"]]) {
    const values = points.map(p => p[key]).filter(Number.isFinite);
    if (!values.length) continue;
    const max = Math.max(key === "weight" ? 1 : 12, ...values);
    const label = element("span", title);
    label.style.color = ctx.strokeStyle = style.getPropertyValue("--" + key);
    legend.append(label);
    ctx.lineWidth = 3;
    ctx.beginPath();
    let drawing = false;
    for (const p of points) {
      if (p[key] == null) { drawing = false; continue; }
      const x = p.t / duration * width, y = height - 8 - Math.max(p[key], 0) / max * (height - 16);
      if (drawing) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      drawing = true;
    }
    ctx.stroke();
  }
  if (legend.childElementCount) article.append(canvas, legend);
}

const value = (n, unit) => n == null ? "–" : Number(n.toFixed(1)) + " " + unit;
function card(shot, title) {
  const article = element("article"), heading = element("div");
  const label = element("span", title + " · " + date(shot));
  label.className = "label";
  heading.append(label, element("h2", shot.coffee || "No coffee recorded"),
    element("small", [shot.roaster, shot.profile].filter(Boolean).join(" · ")));
  article.append(heading);
  chart(article, shot.curve);
  const stats = element("div");
  stats.className = "stats";
  for (const [name, reading] of [
    [shot.grinder || "Grind", shot.grind ?? "–"],
    ["Dose → yield", value(shot.doseG, "g") + " → " + value(shot.yieldG, "g")],
    ["Time", value(shot.seconds, "s")], ["Peak pressure", value(shot.peakBar, "bar")],
  ]) {
    const cell = element("div");
    cell.append(element("small", name), element("strong", reading));
    stats.append(cell);
  }
  article.append(stats);
  if (shot.review) {
    const quote = element("blockquote", shot.review);
    if (shot.author) quote.append(element("small", shot.author));
    article.append(quote);
  }
  if (shot.note.text || shot.note.tags.length) article.append(element("small", [shot.note.text, ...shot.note.tags].filter(Boolean).join(" · ")));
  return article;
}

function controls(pending = busy) {
  busy = pending;
  for (const id of ["ask", "send", "words", "example", "forget", "save", "discard"]) byId(id).disabled = busy;
  byId("latest").disabled = busy || !latest;
  byId("talk").hidden = !canRecord;
  byId("talk").disabled = busy && !recording;
  byId("cancel").hidden = byId("meter").hidden = !recording;
  byId("talkLabel").textContent = recording ? "Finish" : home || liveReady && !historyTurns.length ? "Push to talk" : tasting ? "Answer by voice" : historyTurns.length ? "Ask follow-up" : "Push to talk";
  byId("words").placeholder = tasting ? "Taste · " + clock(latest) + " shot" : "Type a question";
  byId("ask").setAttribute("aria-pressed", String(!tasting));
  byId("latest").setAttribute("aria-pressed", String(tasting));
  refreshSound();
}

function show(taste) {
  stopAudio();
  tasting = taste;
  message("error");
  byId("debrief").hidden = !taste;
  byId("intro").hidden = taste || !!historyTurns.length || (home && !!latest);
  byId("result").hidden = taste || !historyTurns.length;
  byId("cards").replaceChildren();
  if (taste || (home && latest && !historyTurns.length)) byId("cards").append(card(latest, "Latest shot"));
  else if (historyTurns.length) {
    const turn = historyTurns.at(-1);
    byId("question").textContent = turn.question;
    byId("reply").textContent = turn.answer;
    for (const s of turn.cards) byId("cards").append(card(s, "Cited shot"));
  }
  byId("context").textContent = taste ? "" : "Uses up to 12 recent shots. Voice can’t run the machine.";
  controls();
}
byId("latest").onclick = () => { byId("words").value = ""; show(true); };
byId("ask").onclick = () => { byId("words").value = ""; show(false); };
byId("example").onclick = () => { byId("words").value = byId("example").textContent; byId("words").focus(); };

async function refresh(initial = false, forceLatest = false) {
  const editing = () => byId("sheet").open || (!forceLatest && byId("words").value);
  if (polling || busy || (!initial && (away() || document.hidden || byId("workspace").hidden || editing()))) return;
  polling = true;
  try {
    const data = await api("latest");
    if (!initial && (busy || editing())) return;
    message("offline");
    const changed = data.shot?.id !== latest?.id;
    const updated = data.shot?.review !== latest?.review || data.shot?.note.text !== latest?.note.text ||
      JSON.stringify(data.shot?.note.tags) !== JSON.stringify(latest?.note.tags);
    if (cloudSpeech !== data.cloudSpeech) {
      cloudSpeech = data.cloudSpeech;
      stopAudio();
      releaseClip();
    }
    debrief = { words: data.words, speech: data.speech };
    byId("sharing").hidden = !cloudSpeech;
    liveReady = !!(data.live && canRecord && window.AudioWorkletNode && window.WebSocket && location.protocol === "https:");
    latest = data.shot;
    tags = data.tags;
    byId("model").textContent = data.model;
    byId("latest").textContent = latest ? home ? "Tasting note" : "Latest · " + clock(latest) : "No shots yet";
    if (initial) {
      if (pairing) sessionStorage.setItem(storageKey, token);
      byId("token").value = "";
      byId("setup").hidden = true;
      byId("workspace").hidden = byId("sound").hidden = false;
      byId("forget").hidden = !pairing;
      show(!home && !!latest);
    } else if ((changed && (tasting || !historyTurns.length)) || (updated && (tasting || home && !historyTurns.length))) {
      show((!home || tasting) && !!latest);
    } else controls();
  } catch (err) {
    if (!busy) {
      liveReady = false;
      liveVoice?.update();
    }
    message(initial ? "pairError" : "offline", err.message);
    if (initial && !pairing) {
      byId("loading").hidden = true;
      byId("retry").hidden = false;
    }
  } finally { polling = false; }
}
byId("pair").onsubmit = async event => {
  event.preventDefault();
  token = byId("token").value.trim();
  byId("connect").disabled = true;
  await refresh(true);
  byId("connect").disabled = false;
};
byId("retry").onclick = () => location.reload();
if (!pairing || token) {
  byId("connect").disabled = true;
  refresh(true).finally(() => { byId("connect").disabled = false; });
}
setInterval(() => refresh(), 15000);

async function send(wav) {
  const question = byId("words").value.trim();
  if (!wav && !question) return;
  stopAudio();
  const revision = audioRevision;
  if (!wav) primeSpeech();
  controls(true);
  message("error");
  message("status", wav ? "Transcribing and checking your shots…" : "Checking your shots…");
  const tastingShot = tasting ? latest.id : undefined;
  const form = new FormData();
  form.set("turn", JSON.stringify({
    question: wav ? undefined : question,
    tastingShot,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    history: tasting ? [] : historyTurns.map(t => ({
      question: t.question, answer: t.answer.slice(0, 1600), ids: t.cards.map(s => s.id),
    })),
  }));
  if (wav) form.set("audio", wav, "speech.wav");
  try {
    const turn = await api("turn", form);
    byId("words").value = "";
    historyTurns = [...historyTurns, turn].slice(-4);
    const autoplay = revision === audioRevision && eligible(false);
    releaseClip();
    show(false);
    if (home) byId("result").scrollIntoView();
    else window.scrollTo(0, 0);
    if (tastingShot && turn.cards[0]?.id === tastingShot) {
      confirmNote(turn.cards[0], turn.question, turn.tasteTags, turn);
    }
    if (autoplay) speak("play", turn.answer, turn.speech, false);
  } catch (err) {
    message("error", err.message);
  } finally {
    message("status");
    controls(false);
  }
}
byId("type").onsubmit = event => {
  event.preventDefault();
  if (!busy) { byId("words").blur(); send(); }
};
byId("talk").onclick = async () => {
  if (recording) { recording.stop(true); return; }
  stopAudio();
  primeSpeech();
  const ctl = { stop() { ctl.cancelled = true; } };
  byId("meter").value = 0;
  recording = ctl;
  controls(true);
  message("error");
  message("status", "Listening… Pause to send.");
  let wav;
  try {
    wav = await recordVoice(ctl, level => { byId("meter").value = level; });
    if (!wav && recording) message("error", "Didn’t hear anything. Tap to retry or type instead.");
  } catch {
    message("error", "Microphone unavailable. Allow microphone access in Safari’s website settings or type below.");
  } finally {
    recording = null;
    message("status");
    controls(false);
  }
  if (wav && !ctl.cancelled && !document.hidden && !away()) send(wav);
};
function cancelRecording() {
  if (recording) { recording.cancelled = true; recording.stop(false); }
  recording = null;
}
byId("cancel").onclick = cancelRecording;
function suspend() {
  liveVoice?.suspend();
  stopAudio();
  cancelRecording();
}
window.addEventListener("pagehide", suspend);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) suspend();
  else { refreshSound(); refresh(); }
});

function confirmNote(shot, transcript, suggestions, answer = null) {
  draftAnswer = answer;
  draft = { id: shot.id, before: shot.note, after: { tags: [...new Set([...shot.note.tags, ...suggestions])] } };
  byId("target").textContent = [shot.coffee, date(shot)].filter(Boolean).join(" · ");
  byId("target").dataset.when = date(shot);
  byId("note").value = [shot.note.text, transcript].filter(Boolean).join("\n");
  byId("save").textContent = "Save to " + clock(shot) + " shot";
  message("saveError");
  byId("tags").replaceChildren(...tags.map(tag => {
    const button = element("button", tag);
    button.type = "button";
    const selected = draft.after.tags;
    button.setAttribute("aria-pressed", String(selected.includes(tag)));
    button.onclick = () => {
      if (busy) return;
      if (selected.includes(tag)) selected.splice(selected.indexOf(tag), 1);
      else selected.push(tag);
      button.setAttribute("aria-pressed", String(selected.includes(tag)));
    };
    return button;
  }));
  byId("sheet").showModal();
  byId("hush").hidden = !draftAnswer || !cloudSpeech;
}
byId("sheet").oncancel = event => { if (busy) event.preventDefault(); };
byId("discard").onclick = () => byId("sheet").close();
byId("sheet").onclose = stopAudio;
byId("edit").onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  if (byId("note").value.length > 4000) {
    message("saveError", "Shorten the combined note to 4,000 characters.");
    return;
  }
  draft.after.text = byId("note").value;
  writeNote(draft);
};
async function writeNote(edit) {
  stopAudio();
  controls(true);
  byId("note").disabled = true;
  message("saveError");
  try {
    await api("note", JSON.stringify(edit));
    if (latest?.id === edit.id) latest.note = edit.after;
    for (const turn of historyTurns) {
      for (const s of turn.cards) if (s.id === edit.id) s.note = edit.after;
    }
    byId("sheet").close();
    show(tasting);
    message("saved", "Notes saved · " + byId("target").dataset.when);
  } catch (err) { message("saveError", err.message); }
  finally { byId("note").disabled = false; controls(false); }
}
