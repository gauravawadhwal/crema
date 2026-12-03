const $ = id => document.getElementById(id);
const letters = ["A", "B", "C", "D", "E"];
let current, draft, choices, tags = [], active, busy = false, saving = false;
const pending = [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, click) {
  const node = element("button", text);
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}

function status(text, error = false) {
  $("status").textContent = text;
  $("status").dataset.error = String(error);
}

async function api(path, payload) {
  const response = await fetch(path, payload ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), keepalive: true,
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed.");
  return data;
}

const blankCard = () => ({ thumb: null, tags: [], note: "", rank: null, tied: false });
const editId = () => [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, "0")).join("");

function send(action) {
  return api("/api/action", { id: editId(), shotId: current.shot.id, revision: current.revision, action });
}

let flush;
function drain() {
  if (flush) return flush;
  flush = (async () => {
    saving = true;
    controls();
    try {
      while (pending.length) {
        const item = pending[0];
        item.revision = current.revision;
        status("Saving…");
        const state = await api("/api/action", item);
        Object.assign(current, state);
        pending.shift();
      }
      status("Autosaved");
      return true;
    } catch (error) {
      status(`${error.message} Use Retry to save pending edits.`, true);
      return false;
    } finally {
      saving = false;
      controls();
    }
  })().finally(() => { flush = null; });
  return flush;
}

function edit(action) {
  if (action.type === "card") draft.cards[action.letter] = action.value;
  if (action.type === "choose") draft.choice = action.value;
  if (action.type === "note") draft.note = action.value;
  pending.push({ id: editId(), shotId: current.shot.id, action });
  void drain();
}

function progress(info) {
  $("progress").max = info.total || 1;
  $("progress").value = info.saved;
  $("progress-text").textContent = `${info.saved}/${info.total} labeled${info.skipped ? ` · ${info.skipped} skipped` : ""}`;
}

function controls() {
  if (!current) return;
  const locked = busy || saving;
  $("previous").disabled = busy || current.index === 0;
  $("next").disabled = busy || current.index === current.progress.total - 1;
  $("skip").disabled = busy;
  $("undo").disabled = busy || (!pending.length && !current.canUndo);
  $("submit").disabled = busy || (!pending.length && current.label.status === "saved");
  $("submit").textContent = current.label.revealed ? (current.label.status === "saved" && !pending.length ? "Saved" : "Save labels") : "Save & reveal";
  $("retry").hidden = locked || !pending.length;
  $("context").inert = busy;
  $("cards").inert = busy;
  $("choices").inert = busy;
  $("shot-note").disabled = busy;
  progress(current.progress);
}

function chart(canvas, points) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const style = getComputedStyle(document.documentElement);
  const color = name => style.getPropertyValue(name).trim();
  const left = 28, top = 10, right = width - 26, bottom = height - 24;
  const last = points.at(-1)?.t ?? 0;
  const time = Math.max(5, Math.ceil(last / 5) * 5);
  const upper = key => Math.max(key === "p" ? 10 : 4, Math.ceil(Math.max(0, ...points.map(point => point[key] ?? 0))));
  const pressure = upper("p"), flow = upper("f");
  ctx.font = "11px system-ui";
  for (let i = 0; i < 5; i++) {
    const y = bottom - (bottom - top) * i / 4;
    ctx.beginPath();
    ctx.strokeStyle = color("--line");
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillStyle = color("--pressure");
    ctx.textAlign = "right";
    ctx.fillText(Number((pressure * i / 4).toFixed(1)), left - 5, y + 4, 25);
    ctx.fillStyle = color("--flow");
    ctx.textAlign = "left";
    ctx.fillText(Number((flow * i / 4).toFixed(1)), right + 5, y + 4, 22);
  }
  ctx.textAlign = "center";
  ctx.fillStyle = color("--muted");
  for (let i = 0; i <= 5; i++) ctx.fillText(`${time * i / 5} s`, left + (right - left) * i / 5, height - 6);
  for (const [key, max, variable] of [["p", pressure, "--pressure"], ["f", flow, "--flow"]]) {
    ctx.beginPath();
    ctx.strokeStyle = color(variable);
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    let connected = false;
    for (const point of points) {
      if (point[key] == null) { connected = false; continue; }
      const x = left + (right - left) * point.t / time;
      const y = bottom - (bottom - top) * point[key] / max;
      if (connected) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      connected = true;
    }
    ctx.stroke();
  }
}

const resize = new ResizeObserver(() => redraw());
resize.observe($("context"));
function redraw() {
  const canvas = $("curve");
  if (current && canvas) chart(canvas, current.shot.points);
}

function shotDetails(shot) {
  const lhs = element("div");
  const date = new Date(shot.timestamp);
  lhs.append(element("p", Number.isNaN(date.getTime()) ? "Date unavailable" :
    new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date), "eyebrow"));
  lhs.append(element("h2", shot.profile));
  const metrics = element("dl", null, "metadata");
  const measured = (value, unit) => value == null ? "—" : `${Number(value.toFixed(1))} ${unit}`;
  for (const [name, value] of [["Dose", measured(shot.doseG, "g")], ["Yield", measured(shot.yieldG, "g")],
    ["Time", measured(shot.timeS, "s")], ["Grinder setting", shot.grinder || "—"]]) {
    const pair = element("div");
    pair.append(element("dt", name), element("dd", value));
    metrics.append(pair);
  }
  lhs.append(metrics, element("p", "Tasting notes", "eyebrow"),
    element("p", shot.tasteNotes || "No notes recorded", "taste"));
  const feedback = shot.feedback;
  const scales = [["Sour–bitter", feedback?.sourBitter], ["Body", feedback?.body], ["Enjoyment", feedback?.enjoyment]]
    .filter(([, value]) => value != null).map(([name, value]) => `${name} ${value}`);
  if (scales.length) lhs.append(element("p", scales.join(" · "), "small muted"));
  const rhs = element("div");
  const plot = element("canvas", null, "chart");
  plot.id = "curve";
  plot.setAttribute("role", "img");
  plot.setAttribute("aria-label", "Recorded pressure and inlet flow against elapsed time");
  const legend = element("div", null, "row legend small");
  legend.append(element("span", "Pressure (bar)", "pressure"), element("span", "Flow (mL/s)", "flow"));
  rhs.append(plot, legend);
  $("context").replaceChildren(lhs, rhs);
  requestAnimationFrame(redraw);
}

function narrative(coach) {
  const content = element("div", null, "review");
  if (!coach) {
    content.append(element("p", "Review unavailable", "muted"));
    return content;
  }
  content.append(element("strong", coach.headline.sentence));
  const verdicts = { on_plan: "On plan", partly: "Partly on plan", off_plan: "Off plan", not_graded: "Not graded" };
  for (const stage of [...coach.stages, coach.temperature]) {
    const node = element("div", null, "stage");
    node.append(element("b", `${stage.name} · ${verdicts[stage.verdict] ?? ""}`), element("p", stage.sentence));
    content.append(node);
  }
  if (coach.notable.length) {
    content.append(element("strong", "Worth noting"));
    for (const row of coach.notable) content.append(element("p", row.sentence));
  }
  for (const row of coach.hypotheses) content.append(element("p", `${row.label} ${row.sentence} (${row.confidence} confidence)`));
  if (coach.history) content.append(element("strong", "Compared with your recent shots"), element("p", coach.history.sentence));
  if (coach.taste?.reported || coach.taste?.noteQuote) {
    content.append(element("strong", "Your tasting"));
    if (coach.taste.reported) content.append(element("p", coach.taste.reported));
    if (coach.taste.noteQuote) content.append(element("p", `“${coach.taste.noteQuote}”`));
  }
  const next = element("section", null, "callout");
  next.append(element("p", "What to try", "eyebrow"), element("strong", coach.recommendation.action),
    element("p", [coach.recommendation.expect, coach.recommendation.compare].filter(Boolean).join(" ")));
  content.append(next);
  return content;
}

function candidate(review, available) {
  const { letter, coach } = review;
  const card = element("article", null, "panel card");
  card.id = `review-${letter}`;
  card.setAttribute("aria-labelledby", `heading-${letter}`);
  const heading = element("header");
  const h = element("h3", `Review ${letter}`);
  h.id = `heading-${letter}`;
  heading.append(h);
  if (review.model) heading.append(element("p", `${review.model} · ${review.effort}`, "model small"));
  card.append(heading, narrative(coach));
  if (!coach) return card;
  const value = () => draft.cards[letter] ?? blankCard();
  const patch = changes => edit({ type: "card", letter, value: { ...value(), ...changes } });
  const inputs = element("div", null, "inputs");
  const thumbs = element("div", null, "row");
  thumbs.setAttribute("role", "group");
  thumbs.setAttribute("aria-label", `Rate review ${letter}`);
  for (const [name, text] of [["up", "Thumbs up"], ["neutral", "Neutral"], ["down", "Thumbs down"]]) {
    const item = button(text, () => {
      patch({ thumb: value().thumb === name ? null : name });
      for (const control of thumbs.children) control.setAttribute("aria-pressed", String(control === item && value().thumb === name));
    });
    item.setAttribute("aria-pressed", String(value().thumb === name));
    thumbs.append(item);
  }
  const options = element("details");
  options.open = !!value().tags.length;
  options.append(element("summary", "Quick tags"));
  const chips = element("div", null, "tag-list");
  for (const tag of tags) {
    const item = button(tag, () => {
      const selected = value().tags.includes(tag);
      patch({ tags: selected ? value().tags.filter(item => item !== tag) : [...value().tags, tag] });
      item.setAttribute("aria-pressed", String(!selected));
    });
    item.setAttribute("aria-pressed", String(value().tags.includes(tag)));
    chips.append(item);
  }
  options.append(chips);
  const rank = element("label", "Rank (optional)", "small");
  const select = element("select");
  select.append(new Option("Unranked", ""), ...Array.from({ length: available }, (_, i) => new Option(String(i + 1), String(i + 1))));
  select.value = value().rank ?? "";
  select.addEventListener("change", () => patch({ rank: select.value ? Number(select.value) : null }));
  rank.append(select);
  const tied = element("label", null, "check small");
  tied.dataset.tie = "";
  tied.hidden = draft.choice !== "tie";
  const checkbox = element("input");
  checkbox.type = "checkbox";
  checkbox.checked = value().tied;
  checkbox.addEventListener("change", () => patch({ tied: checkbox.checked }));
  tied.append(checkbox, "Tied for best");
  const note = element("label", `Note for review ${letter}`, "small");
  const area = element("textarea");
  area.maxLength = 8_000;
  area.value = value().note;
  area.addEventListener("input", () => patch({ note: area.value }));
  note.append(area);
  inputs.append(thumbs, options, rank, tied, note);
  card.append(inputs);
  return card;
}

function focusTab(letter) {
  active = letter;
  for (const tab of $("tabs").children) tab.setAttribute("aria-selected", String(tab.dataset.letter === letter));
  for (const card of $("cards").children) card.classList.toggle("active", card.id === `review-${letter}`);
}

function render(data) {
  current = data;
  draft = structuredClone(data.label);
  $("session").hidden = $("nav").hidden = false;
  $("empty").hidden = true;
  $("position").textContent = `Shot ${data.index + 1} of ${data.progress.total}`;
  shotDetails(data.shot);
  const ready = data.reviews.filter(review => review.coach);
  const available = ready.length;
  choices = new Map();
  function choose(value) {
    edit({ type: "choose", value: draft.choice === value ? null : value });
    for (const [key, node] of choices) node.setAttribute("aria-pressed", String(draft.choice === key));
    for (const node of $("cards").querySelectorAll("[data-tie]")) node.hidden = draft.choice !== "tie";
    if (letters.includes(value)) focusTab(value);
  }
  for (const [value, title] of [...ready.map(({ letter }) => [letter, letter]), ["tie", "Tie"], ["none", "None good"]]) {
    const item = button(title, () => choose(value));
    item.setAttribute("aria-pressed", String(draft.choice === value));
    if (letters.includes(value)) item.setAttribute("aria-label", `Prefer review ${value}`);
    if (value === "tie" && available < 2) item.disabled = true;
    choices.set(value, item);
  }
  $("choices").replaceChildren(...choices.values());
  $("cards").replaceChildren(...data.reviews.map(review => candidate(review, available)));
  $("tabs").replaceChildren(...data.reviews.map(({ letter, coach }) => {
    const tab = button(letter, () => focusTab(letter));
    tab.dataset.letter = letter;
    tab.disabled = !coach;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-label", `Review ${letter}`);
    tab.setAttribute("aria-controls", `review-${letter}`);
    return tab;
  }));
  focusTab(ready.some(review => review.letter === active) ? active : ready[0]?.letter);
  $("shot-note").value = draft.note;
  controls();
}

async function blocking(work) {
  if (busy) return;
  busy = true;
  controls();
  try {
    if (pending.length && !await drain()) return;
    await work();
  } catch (error) { status(error.message, true); }
  finally { busy = false; controls(); }
}

async function navigate(index) {
  if (index < 0 || index >= current.progress.total) return;
  const data = await api(`/api/shot?index=${index}`);
  await api("/api/action", { id: editId(), shotId: data.shot.id, revision: data.revision, action: { type: "visit" } });
  active = null;
  render(data);
  status(data.label.status === "skipped" ? "Skipped" : data.label.status === "saved" ? "Saved" : "");
  window.scrollTo(0, 0);
}

$("previous").onclick = () => void blocking(() => navigate(current.index - 1));
$("next").onclick = () => void blocking(() => navigate(current.index + 1));
$("submit").onclick = () => void blocking(async () => {
  render(await send({ type: "submit" }));
  status("Labels saved");
});
$("undo").onclick = () => void blocking(async () => {
  render(await send({ type: "undo" }));
  status("Change undone");
});
$("skip").onclick = () => void blocking(async () => {
  const index = current.index;
  render(await send({ type: "skip" }));
  if (index < current.progress.total - 1) await navigate(index + 1);
  status("Shot skipped");
});
$("shot-note").oninput = () => edit({ type: "note", value: $("shot-note").value });
$("retry").onclick = () => { void drain(); };

async function summary() {
  const data = await api("/api/summary");
  $("summary-progress").textContent = `${data.saved} of ${data.total} labeled · ${data.skipped} skipped`;
  $("summary-models").replaceChildren(...data.models.map(model => {
    const card = element("article", null, "panel");
    card.append(element("h3", model.model), element("p", `${model.wins} wins · ${model.ties} ties · ${model.reviewed} labeled appearances`),
      element("p", `Thumbs up ${model.thumbs.up} · Neutral ${model.thumbs.neutral} · Thumbs down ${model.thumbs.down}`));
    const tags = Object.entries(model.tags);
    if (tags.length) card.append(element("p", tags.map(([name, count]) => `${name} ${count}`).join(" · "), "small muted"));
    if (model.notes.length) {
      const list = element("ul");
      for (const note of model.notes) list.append(element("li", `${note.type === "review" ? "Review" : "Shot"} · ${note.note}`, "note"));
      card.append(list);
    }
    return card;
  }));
}

$("toggle-summary").onclick = () => void blocking(async () => {
  const show = $("summary").hidden;
  if (show) await summary();
  $("summary").hidden = !show;
  $("session").hidden = $("nav").hidden = show || !current;
  $("empty").hidden = show || !!current;
  $("toggle-summary").textContent = show ? "Back to shots" : "Summary";
  if (!show) requestAnimationFrame(redraw);
  window.scrollTo(0, 0);
});
$("export").onclick = () => void blocking(async () => {
  const result = await api("/api/export", {});
  status(`Exported ${result.shots} shots and ${result.preferences} preference pairs to ${result.file}`);
});

const dark = matchMedia("(prefers-color-scheme: dark)");
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("theme").textContent = theme === "dark" ? "Light theme" : "Dark theme";
  redraw();
}
applyTheme(localStorage.getItem("crema-label-theme") ?? (dark.matches ? "dark" : "light"));
$("theme").onclick = () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("crema-label-theme", theme);
  applyTheme(theme);
};

document.addEventListener("keydown", event => {
  if (!current || !$("summary").hidden || event.target.closest("textarea,input,select,[contenteditable]")) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    $("undo").click();
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    $(event.key === "ArrowLeft" ? "previous" : "next").click();
  }
});

window.addEventListener("beforeunload", event => {
  if (pending.length) event.preventDefault();
});

try {
  const session = await api("/api/session");
  tags = session.tags;
  if (session.current) render(session.current);
  else $("empty").hidden = false;
} catch (error) { status(error.message, true); }
