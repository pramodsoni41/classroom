// ============================================================
// Quiz page — opened from the dashboard as quiz.html?quiz=<QuizId>
//
// The student's login session is read from localStorage (same site); no
// credentials are placed in the URL. Marks are calculated on the server, and
// this page never receives the answer key.
//
// A running quiz is saved after every step under quiz_run_<id>, including the
// time at which the current question ends, so a refresh neither loses answers
// nor gives extra time. A finished quiz is saved under quiz_pending_<id> until
// the server confirms it; the dashboard also sends any that are waiting.
// ============================================================
const QUIZ_ID     = (new URLSearchParams(location.search).get("quiz") || "").trim();
const RUN_KEY     = "quiz_run_" + QUIZ_ID;
const PENDING_KEY = PENDING_PREFIX + QUIZ_ID;

const LEAVE_MS          = 2000;   // away from the quiz longer than this: question unattempted
const FULLSCREEN_MS     = 5000;   // time to return to full screen
const MAX_VIOLATIONS    = 10;     // then the quiz is submitted

let meta = null, run = null;
let ticker = null, moving = false, finished = false;
let away = false, leaveTimer = null, fsTimer = null, usedFullscreen = false, lastViolation = 0, wakeLock = null;


// ---------- Small helpers ----------

function show(id) {
  ["setup", "quiz", "sending", "unsent", "result"].forEach(s => { $(s).hidden = s !== id; });
  $("quizBar").hidden = id !== "quiz";
  window.scrollTo(0, 0);
}
function saveRun() { store.set(RUN_KEY, JSON.stringify(run)); }
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function clock(sec) { return sec >= 60 ? Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") : sec + " s"; }
function minutes(sec) { return sec < 90 ? sec + " s" : Math.round(sec / 60) + " min"; }
function factCells(list) { return list.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join(""); }

/* Question text from the sheet may contain simple HTML (<sub>, <img …>) and TeX.
   Any other "<", as in "Fr < 1" or "a<b", is shown as typed. */
const TAGS = "b|strong|i|em|u|s|sub|sup|br|p|div|span|code|pre|ul|ol|li|table|thead|tbody|tr|td|th|img|small";
const NOT_TAG = new RegExp(`<(?!/?(?:${TAGS})(?:\\s+(?:src|alt|width|height|style|colspan|rowspan|border|align|class)\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'>]+))*\\s*/?>)`, "gi");
function rich(text) { return String(text == null ? "" : text).replace(NOT_TAG, "&lt;").replace(/\n/g, "<br>"); }

/* MathJax is loaded only for quizzes that contain TeX. */
const TEX = /\$[^$]+\$|\\\(|\\\[/;
let mathReady = null;
function loadMath() {
  if (!mathReady) {
    window.MathJax = { tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]] }, startup: { typeset: false } };
    mathReady = new Promise((ok, no) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js";
      s.onload = () => MathJax.startup.promise.then(ok, no);
      s.onerror = () => { mathReady = null; no(new Error("MathJax")); };
      document.head.appendChild(s);
    });
  }
  return mathReady;
}
function typeset(...els) {
  if (!els.some(el => TEX.test(el.textContent))) return;
  loadMath().then(() => MathJax.typesetPromise(els.filter(el => el.isConnected))).catch(() => {});
}

/* Fetches everything the questions will need (formulas with their fonts, pictures) before
   the first timer starts, so the rest of the quiz runs without a network.
   Gives up after 15 s, so one broken picture link cannot block the quiz. */
let preloaded = null;       // stays in the page: the browser then reuses the loaded pictures
async function preload(questions) {
  preloaded = document.createElement("div");
  preloaded.setAttribute("aria-hidden", "true");
  preloaded.style.cssText = "position:absolute;left:-9999px;top:0;width:800px;height:1px;overflow:hidden;visibility:hidden";
  preloaded.innerHTML = questions.map(q => `<div>${rich(q.text)}</div>` + q.options.map(o => `<div>${rich(o.text)}</div>`).join("")).join("");
  document.body.appendChild(preloaded);
  const pictures = [...preloaded.querySelectorAll("img")].map(img => img.complete ? 0 : new Promise(ok => { img.onload = img.onerror = ok; }));
  const formulas = TEX.test(preloaded.textContent)
    ? loadMath().then(() => MathJax.typesetPromise([preloaded])).then(() => document.fonts.ready).catch(() => {}) : 0;
  await Promise.race([Promise.all([...pictures, formulas]), sleep(15000)]);
}


// ---------- Setup ----------

async function initQuiz() {
  $("startBtn").onclick         = start;
  $("submitAnswerBtn").onclick  = () => { if (run.selected !== null) next("answered"); };
  $("skipBtn").onclick          = () => next("skipped");
  $("saveBtn").onclick          = saveForLater;
  $("finishBtn").onclick        = askFinish;
  $("keepBtn").onclick          = () => $("finishDialog").close();
  $("confirmFinishBtn").onclick = () => { $("finishDialog").close(); finish(); };
  $("retryBtn").onclick         = () => submitPending();
  $("fullscreenBtn").onclick    = enterFullscreen;
  $("fullscreenDialog").addEventListener("cancel", e => e.preventDefault());
  $("classPassword").addEventListener("keydown", e => { if (e.key === "Enter") start(); });
  setupMonitoring();

  if (!QUIZ_ID) return stopSetup("Quiz not found", "Please open the quiz from your dashboard.");
  if (!store.get("student_session_token")) return stopSetup("Please log in first", "Log in to the student portal, then open the quiz from your dashboard.");

  if (store.json(PENDING_KEY)) return submitPending();

  try {
    const shown = JSON.parse(sessionStorage.getItem("quiz_result_" + QUIZ_ID));
    const reloaded = (performance.getEntriesByType("navigation")[0] || {}).type === "reload";
    if (shown && reloaded) return showResult(shown.result, shown.meta);
  } catch (_) {}

  run = store.json(RUN_KEY);
  if (run && (run.roll !== store.get("student_roll") || !Array.isArray(run.questions))) run = null;

  if (run) { meta = run.meta; preload(run.questions); return showSetup(); }     // a running quiz needs nothing from the server

  setStatus($("setupStatus"), "Loading…");
  try {
    const res = await apiGet({ action: "getQuizMeta", quizId: QUIZ_ID });
    if (res.status !== "ok") return stopSetup("Quiz not available", res.message || "Please contact your instructor.");
    meta = res.meta;
  } catch (_) {
    return stopSetup("Could not load the quiz", "Check your internet connection and refresh this page.");
  }

  if (meta.status !== "OPEN") {
    return stopSetup(meta.quizName, meta.status === "UPCOMING" ? "This quiz has not opened yet."
      : meta.status === "EXPIRED" ? "This quiz is closed. The deadline has passed." : "This quiz is closed.");
  }
  showSetup();
}

function stopSetup(title, text) {
  show("setup");
  $("quizTitle").textContent = title;
  setStatus($("setupStatus"), text);
  $("setupBody").hidden = true;
}

function showSetup() {
  document.title = meta.quizName;
  $("quizTitle").textContent = meta.quizName;
  setStatus($("setupStatus"), run ? "Your quiz is in progress. The timer of the current question is still running." : "", "warn");
  const facts = [];
  if (meta.questionCount) facts.push(["Questions", meta.questionCount]);
  if (meta.totalSeconds)  facts.push(["Total time", minutes(meta.totalSeconds)]);
  facts.push(["Correct answer", "+" + meta.correctMarks], ["Wrong answer", String(meta.incorrectMarks)]);
  if (meta.dueDate) facts.push(["Closes", new Date(meta.dueDate).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })]);
  $("quizFacts").innerHTML = factCells(facts);
  $("instructions").hidden = !meta.instructions;
  $("instructions").textContent = meta.instructions || "";
  $("rules").innerHTML = [
    "Each question has <b>its own timer</b>. " + (run || !laterLimit(meta.questionCount) ? "You cannot go back to an earlier question."
      : `You cannot go back, but you can <b>save ${laterLimit(meta.questionCount)} question${laterLimit(meta.questionCount) === 1 ? "" : "s"} for later</b>. A saved question comes back once, at the end, with only the time that was left on it.`),
    "If time runs out, the option you have selected is counted.",
    "A connection is needed to start. After that the quiz <b>works without internet</b>, and your answers are sent when the connection is back.",
    "Stay on this page. If you leave it for more than 2 seconds, <b>that question is marked unattempted</b>.",
    `After ${MAX_VIOLATIONS} times away, the quiz is submitted automatically. Refreshing the page counts as once.`,
    meta.allowMultipleAttempts ? "You may attempt this quiz more than once." : "You can attempt this quiz <b>only once</b>."
  ].map(r => `<li>${r}</li>`).join("");
  $("passwordField").hidden = !!run || !meta.needsClassPassword;
  $("startBtn").textContent = run ? "Continue quiz" : "Start quiz";
  $("setupBody").hidden = false;
}

async function start() {
  const btn = $("startBtn"), status = $("setupStatus");
  if (btn.disabled) return;
  const password = $("classPassword").value.trim();
  if (!run && meta.needsClassPassword && !password) {
    $("classPassword").focus();
    return setStatus(status, "Enter the class password first.", "bad");
  }
  btn.disabled = true;
  try { navigator.storage.persist().catch(() => {}); } catch (_) {}     // asks the browser not to clear the saved answers
  enterFullscreen();         // must happen directly in the click, before any waiting

  if (run) {
    run.ac.refreshCount = (run.ac.refreshCount || 0) + 1;
    return begin();
  }

  const fail = text => { leaveFullscreen(); setStatus(status, text, "bad"); btn.disabled = false; };
  setStatus(status, "Starting…");
  try {
    const res = await apiGet({ action: "startQuiz", quizId: QUIZ_ID, sessionToken: store.get("student_session_token"), classPassword: password, nonce: Math.random().toString(36).slice(2) });
    if (res.status !== "ok") {
      return fail({ badpass: "That class password is not correct.",
                    used: "You have already submitted this quiz.",
                    upcoming: "This quiz has not opened yet.",
                    expired: "This quiz is closed. The deadline has passed.",
                    closed: "This quiz is closed.",
                    unauthorized: "Your login has expired. Please log in again from the student portal." }[res.status] || res.message || "The quiz could not start.");
    }
    const got = await apiGet({ action: "getQuestions", sessionToken: res.sessionToken });
    if (got.status !== "ok") return fail(got.status === "expired" ? "This quiz has just closed." : got.message || "The questions could not load.");

    meta = { ...meta, ...got.meta };
    const questions = prepare(got.questions);
    setStatus(status, "Getting the quiz ready to work without internet…");
    await preload(questions);
    run = {
      token: res.sessionToken, roll: store.get("student_roll"), name: res.name, meta: meta,
      questions: questions, begunAt: Date.now(), current: 0, responses: [], selected: null, endsAt: 0, startedAt: 0,
      ac: { hiddenCount: 0, blurCount: 0, fullscreenExitCount: 0, refreshCount: 0, awayMs: 0 }
    };
    begin();
  } catch (_) {
    fail("The server did not answer. Check your connection and press Start again.");
  }
}

/* Blank options (true/false, three-option questions) are left out. `from` keeps the
   original column so the server can score a shuffled question. */
function prepare(list) {
  const qs = list.map(q => {
    const options = ["A", "B", "C", "D"].map((k, i) => ({ text: q.options[k], from: i }))
      .filter(o => String(o.text == null ? "" : o.text).trim() !== "");
    return { id: q.questionId, text: q.question, options: meta.shuffleOptions ? shuffle(options) : options, time: Number(q.time) || 15 };
  });
  return meta.shuffleQuestions ? shuffle(qs) : qs;
}


// ---------- Running ----------

/* How many questions may be saved for later: a share of the quiz (SaveForLater in
   QuizConfig), at least one, and never all of them. */
function laterLimit(count) {
  const share = Number(meta.laterPercent) || 0;
  return share > 0 && count > 1 ? Math.min(count - 1, Math.max(1, Math.round(count * share / 100))) : 0;
}

function begin() {
  finished = false;
  $("studentTag").textContent = `${run.name} (${run.roll})`;
  keepAwake();
  if (run.current >= run.questions.length) return finish();
  show("quiz");
  renderQuestion();
}

function renderQuestion() {
  const q = run.questions[run.current];
  if (!run.endsAt) {
    run.startedAt = Date.now();
    run.endsAt = run.startedAt + (q.saved ? q.leftMs : q.time * 1000);
    run.selected = q.saved ? q.picked : null;
  }
  saveRun();
  moving = false;

  $("progressText").textContent = `Question ${run.current + 1} of ${run.questions.length}`;
  $("questionText").innerHTML = rich(q.text);
  $("answers").innerHTML = q.options.map((o, i) =>
    `<button type="button" class="answer nocopy" role="radio" aria-checked="${run.selected === i}"><span class="k">${"ABCD"[i]}</span><span>${rich(o.text)}</span></button>`).join("");
  $("answers").querySelectorAll(".answer").forEach((b, i) => { b.onclick = () => choose(i); });
  $("submitAnswerBtn").disabled = run.selected === null;
  $("submitAnswerBtn").textContent = run.current === run.questions.length - 1 ? "Submit last answer" : "Submit answer";
  $("skipBtn").disabled = $("finishBtn").disabled = false;
  $("savedTag").hidden = !q.saved;
  const limit = laterLimit(run.questions.length), free = limit - (run.savedCount || 0);
  $("saveBtn").hidden = !limit || !!q.saved;
  $("saveBtn").textContent = `Save for later (${free} left)`;
  typeset($("questionText"), $("answers"));

  clearInterval(ticker);
  ticker = setInterval(tick, 200);
  tick();
}

function choose(i) {
  if (moving) return;
  run.selected = i;
  $("answers").querySelectorAll(".answer").forEach((b, k) => b.setAttribute("aria-checked", String(k === i)));
  $("submitAnswerBtn").disabled = false;
  saveRun();
}

/* Uses the wall clock, so a slow or sleeping tab cannot stretch the time. */
function tick() {
  if (moving || finished) return;
  const q = run.questions[run.current], left = run.endsAt - Date.now(), sec = Math.max(0, Math.ceil(left / 1000));
  $("timer").textContent = clock(sec);
  $("timer").className = "timer" + (sec <= 0 ? " zero" : sec <= 5 ? " low" : "");
  $("timeLeft").style.transform = `scaleX(${Math.max(0, Math.min(1, left / (q.time * 1000)))})`;
  $("saveBtn").disabled = !canSave(left);
  if (left <= 0) next(run.selected !== null ? "answered" : "timed_out");
}

/* Not in the last 3 seconds (nothing useful would be left), and not when no other question follows. */
function canSave(left) {
  return !run.questions[run.current].saved && run.current < run.questions.length - 1 && left > 3000 &&
    (run.savedCount || 0) < laterLimit(run.questions.length);
}

/* The question moves to the end with its remaining time and any option already selected. */
function saveForLater() {
  const left = run.endsAt - Date.now();
  if (moving || finished || !canSave(left)) return;
  const q = run.questions.splice(run.current, 1)[0];
  run.questions.push({ ...q, saved: true, leftMs: left, picked: run.selected, spentMs: Date.now() - run.startedAt });
  run.savedCount = (run.savedCount || 0) + 1;
  run.endsAt = 0;
  run.selected = null;
  saveRun();
  advance("Saved. This question comes back at the end.");
}

/* Record this question and go to the next. reason: answered, skipped, timed_out, focus_lost */
function next(reason) {
  if (moving || finished) return;
  record(reason);
  advance({ answered: "Answer saved.", skipped: "Question skipped.", timed_out: "Time is up for that question.",
    focus_lost: "You left the quiz, so that question was marked unattempted." }[reason], reason === "focus_lost" ? "bad" : "");
}

function advance(text, kind) {
  moving = true;
  clearInterval(ticker);
  setStatus($("quizNotice"), text, kind);
  document.querySelectorAll("#quiz button").forEach(b => { b.disabled = true; });
  setTimeout(() => {
    if (finished) return;
    if (run.current < run.questions.length) renderQuestion(); else finish();
  }, 350);
}

function record(reason) {
  const q = run.questions[run.current];
  const chosen = reason === "answered" && run.selected !== null ? q.options[run.selected].from : -1;
  run.responses.push({ questionId: q.id, selectedIndex: chosen, reason: q.saved ? reason + " (saved)" : reason,
    timeSpentSeconds: Math.round((Date.now() - run.startedAt + (q.spentMs || 0)) / 1000) });
  run.current++;
  run.endsAt = 0;
  run.selected = null;
  saveRun();
}

function finalAnswers() {
  const ac = run.ac;
  return {
    sessionToken: run.token, responses: run.responses, tookMs: run.begunAt ? Date.now() - run.begunAt : 0,
    antiCheat: { hiddenCount: ac.hiddenCount, blurCount: ac.blurCount, fullscreenExitCount: ac.fullscreenExitCount,
                 refreshCount: ac.refreshCount, totalAwaySeconds: Math.round(ac.awayMs / 1000) }
  };
}

function askFinish() {
  const left = run.questions.length - run.current;
  $("finishText").textContent = `${left} question${left === 1 ? "" : "s"} not submitted yet, including this one. ${left === 1 ? "It" : "They"} will be marked unattempted.`;
  $("finishDialog").showModal();
}


// ---------- Submitting ----------

function finish() {
  if (finished) return;
  finished = true;
  clearInterval(ticker); clearTimeout(leaveTimer); clearTimeout(fsTimer);
  document.querySelectorAll("dialog[open]").forEach(d => d.close());
  stopAway();
  const item = { quizName: run.meta.quizName, payload: finalAnswers() };
  if (store.set(PENDING_KEY, JSON.stringify(item))) store.del(RUN_KEY);   // saved first, then sent
  leaveFullscreen();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  submitPending(item);
}

/* The browser itself sends the quiz when the network is back, even if this page has been
   closed (Chrome and Edge, also on Android). The server stores an attempt only once, so it
   does not matter if this page sends it too. */
const outboxKey = () => "outbox/" + encodeURIComponent(QUIZ_ID + "_" + store.get("student_roll"));
async function outbox(item) {
  try {
    const box = await caches.open("quiz-outbox");
    if (!item) return void await box.delete(outboxKey());
    await box.put(outboxKey(), new Response(JSON.stringify({ url: API_URL, body: { action: "submitQuiz", ...item.payload } })));
    await (await navigator.serviceWorker.ready).sync.register("quiz-outbox");
  } catch (_) {}        // not offered by this browser: the page and the dashboard still send it
}

let submitting = false, resend = null;
async function submitPending(item) {
  item = item || store.json(PENDING_KEY);
  if (submitting) return;
  if (!item) return location.reload();
  submitting = finished = true;
  clearTimeout(resend);
  $("retryBtn").disabled = true;
  if ($("unsent").hidden) show("sending"); else setStatus($("unsentStatus"), "Sending…");
  const res = navigator.onLine === false ? { status: "offline" }
    : await sendQuiz(item.payload, n => setStatus($("sendingStatus"), `The server is busy. Trying again (${n}). Please keep this page open.`), $("unsent").hidden ? 6 : 2);
  submitting = false;
  if (res.status === "submitted") {
    store.del(PENDING_KEY);
    store.del(RUN_KEY);
    outbox(null);
    const shown = { result: res.result, meta: { quizName: item.quizName } };
    try { sessionStorage.setItem("quiz_result_" + QUIZ_ID, JSON.stringify(shown)); } catch (_) {}
    return showResult(shown.result, shown.meta);
  }
  if ($("unsent").hidden) { show("unsent"); outbox(item); }
  $("retryBtn").disabled = false;
  const refused = res.status === "unauthorized";
  $("unsentText").textContent = refused
    ? "The server no longer accepts this attempt. Your answers are still saved on this device. Please contact your instructor."
    : "Your quiz is finished and your answers are saved on this device. They will be sent by themselves when the connection is back. If you close this page, open your dashboard later on this same device to send them.";
  setStatus($("unsentStatus"), refused ? "" : "Waiting for a connection.", "warn");
  if (!refused) resend = setTimeout(() => submitPending(item), 30000);
}
window.addEventListener("online", () => { if (!$("unsent").hidden) submitPending(); });

function showResult(r, m) {
  show("result");
  $("resultTitle").textContent = (m.quizName || "Quiz") + " submitted";
  $("scoreText").innerHTML = `${esc(Number(r.score))} <small>/ ${esc(Number(r.maxMarks))}</small>`;
  $("resultFacts").innerHTML = factCells([["Correct", r.correctCount], ["Incorrect", r.incorrectCount], ["Unattempted", r.skippedCount], ["Percentage", Number(r.percentage) + "%"]]);
  $("review").innerHTML = (r.review || []).map((q, i) => {
    const tag = q.isCorrect === true ? '<span class="tag good">Correct</span>' : q.isCorrect === false ? '<span class="tag bad">Incorrect</span>'
      : `<span class="tag">${q.yourAnswer === "No answer" ? "Unattempted" : "Not counted"}</span>`;
    return `<li><div class="row-line"><div><div class="q">${i + 1}. ${rich(q.question)}</div>
      <p>Your answer: ${rich(q.yourAnswer)}</p>${q.correctAnswer && q.correctAnswer !== "Hidden" ? `<p>Correct answer: ${rich(q.correctAnswer)}</p>` : ""}</div>${tag}</div></li>`;
  }).join("");
  typeset($("review"));
}


// ---------- Monitoring: leaving the page, full screen ----------

const running = () => !!run && !finished && !$("quiz").hidden;

function enterFullscreen() {
  const el = document.documentElement;
  if (document.fullscreenElement || !el.requestFullscreen) return;   // iPhones have no full screen for pages
  el.requestFullscreen().then(() => { usedFullscreen = true; }).catch(() => {});
}
function leaveFullscreen() {
  usedFullscreen = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
async function keepAwake() {   // a phone dimming its screen would count as leaving
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch (_) {}
}

function violation(kind) {
  if (Date.now() - lastViolation < 1000) return;    // one action can raise several browser events
  lastViolation = Date.now();
  run.ac[kind]++;
  saveRun();
  const n = run.ac.hiddenCount + run.ac.blurCount + run.ac.fullscreenExitCount;
  if (n >= MAX_VIOLATIONS) return finish();
  setStatus($("quizNotice"), `You left the quiz screen (${n} of ${MAX_VIOLATIONS}). Stay on this page.`, "bad");
}

function leave(kind) {
  if (!running() || away) return;
  away = Date.now();
  violation(kind);
  clearTimeout(leaveTimer);
  leaveTimer = setTimeout(() => next("focus_lost"), LEAVE_MS);
}
function stopAway() {
  if (away && run) run.ac.awayMs += Date.now() - away;
  away = false;
}
function comeBack() {
  if (!away) return;
  stopAway();
  clearTimeout(leaveTimer);
  if (running()) { saveRun(); keepAwake(); checkFullscreen(); }
}

function checkFullscreen() {
  if (document.fullscreenElement) {
    clearTimeout(fsTimer);
    if ($("fullscreenDialog").open) $("fullscreenDialog").close();
    return;
  }
  if (!running() || !usedFullscreen) return;
  violation("fullscreenExitCount");
  if (!running() || $("fullscreenDialog").open) return;
  $("fullscreenDialog").showModal();
  clearTimeout(fsTimer);
  fsTimer = setTimeout(() => next("focus_lost"), FULLSCREEN_MS);
}

function setupMonitoring() {
  document.addEventListener("visibilitychange", () => document.hidden ? leave("hiddenCount") : comeBack());
  window.addEventListener("blur",  () => { if (!document.hidden) leave("blurCount"); });
  window.addEventListener("focus", () => { if (!document.hidden) comeBack(); });
  document.addEventListener("fullscreenchange", checkFullscreen);
  window.addEventListener("beforeunload", e => { if (running()) { e.preventDefault(); e.returnValue = ""; } });

  ["contextmenu", "copy", "cut"].forEach(t => document.addEventListener(t, e => { if (running()) e.preventDefault(); }));
  document.addEventListener("keydown", e => {
    if (!running() || document.querySelector("dialog[open]")) return;
    if (e.ctrlKey || e.metaKey) { if ("cxausp".includes(e.key.toLowerCase())) e.preventDefault(); return; }
    if (e.altKey) return;
    const i = "abcd".indexOf(e.key.toLowerCase()) >= 0 ? "abcd".indexOf(e.key.toLowerCase()) : "1234".indexOf(e.key);
    if (e.key.length === 1 && i >= 0 && i < run.questions[run.current]?.options.length) choose(i);
    else if (e.key === "Enter" && !e.target.closest("button") && run.selected !== null) next("answered");
  });
}

document.addEventListener("DOMContentLoaded", initQuiz);
