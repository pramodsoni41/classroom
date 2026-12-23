// ============================================================
// Classroom portal — shared code, login and dashboard
// (quiz.html loads this file too, then quiz.js)
// ============================================================
const API_URL = "https://script.google.com/macros/s/AKfycbyYyW4xPg_UqM3q8cccU5teZk40c0qeEXxUC3lPerMPmhzpZ4TMzd7ZPVzge3JATsEu/exec";
const GOOGLE_CLIENT_ID = "589647151742-imup6ivhj023l40d9flhggpgg04juqbu.apps.googleusercontent.com";

const PENDING_PREFIX = "quiz_pending_";   // finished quizzes that could not be sent yet
const CACHE_KEY      = "dash_cache";      // last dashboard, shown at once on the next visit

let dashboardData  = null;
let selectedCourse = null;
let loadedAt       = 0;


// ==========================
// HELPERS
// ==========================
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const store = {
  get(k)    { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch (_) { return false; } },
  del(k)    { try { localStorage.removeItem(k); } catch (_) {} },
  json(k)   { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } },
  keys(p)   { try { return Object.keys(localStorage).filter(k => k.startsWith(p)); } catch (_) { return []; } }
};

function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function safeUrl(u) { return /^https?:\/\//i.test(String(u || "").trim()) ? String(u).trim() : ""; }
function setStatus(el, text, kind) { if (el) { el.textContent = text; el.className = "status " + (kind || ""); } }
function sameCourse(a, b) {
  const n = c => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return n(a) === n(b);
}
function niceDate(v) {
  const d = new Date(v);
  return v && !isNaN(d) ? d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "";
}
function getPosition(opts) {
  return new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no, opts));
}
/* The first reading is often rough and gets better within seconds: take the best of
   up to 8 s, or stop at once when it is within 30 m. */
function watchPosition() {
  return new Promise((ok, no) => {
    let best = null, id = null, settle = null, over = false;
    const end = err => {
      if (over) return;
      over = true;
      clearTimeout(limit); clearTimeout(settle);
      if (id !== null) navigator.geolocation.clearWatch(id);
      best ? ok(best) : no(err || { code: 3 });
    };
    const limit = setTimeout(end, 12000);
    id = navigator.geolocation.watchPosition(pos => {
      if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
      if (best.coords.accuracy <= 30) end();
      else if (!settle) settle = setTimeout(end, 8000);
    }, end, { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
    if (over) navigator.geolocation.clearWatch(id);
  });
}
async function bestPosition() {
  try { return await watchPosition(); }
  catch (err) {
    if (err && err.code === 1) throw err;       // refused: asking again would not help
    return getPosition({ enableHighAccuracy: false, timeout: 10000, maximumAge: 0 });   // indoors and on laptops
  }
}
function locationProblem(err) {
  return { 1: "Location is blocked. Allow location for this site and try again.",
           2: "Location is not available here. Move nearer a window and try again.",
           3: "Finding your location took too long. Try again." }[err && err.code] || "Could not get your location.";
}

const ICON = {
  folder: '<svg class="i" viewBox="0 0 24 24"><path d="M3 6h6l2 2h10v11H3z"/></svg>',
  file:   '<svg class="i" viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6"/></svg>'
};


// ==========================
// SERVER CALLS
// Apps Script answers through a redirect that sometimes fails. Reads try fetch
// first, then a <script> tag (JSONP), which is immune to that failure.
// ==========================
function jsonp(params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cb = "cb_" + Date.now() + "_" + Math.floor(Math.random() * 1e6);
    const script = document.createElement("script");
    const done = () => { clearTimeout(timer); script.remove(); window[cb] = () => {}; setTimeout(() => { delete window[cb]; }, 60000); };
    const timer = setTimeout(() => { done(); reject(new Error("timeout")); }, timeoutMs);
    window[cb] = data => { done(); resolve(data); };
    script.onerror = () => { done(); reject(new Error("network")); };
    script.src = API_URL + "?" + new URLSearchParams({ ...params, callback: cb });
    document.head.appendChild(script);
  });
}

async function fetchJson(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/* For requests that are safe to repeat. */
async function apiGet(params, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return i % 2 === 0
        ? await fetchJson(API_URL + "?" + new URLSearchParams(params), {}, 20000)
        : await jsonp(params, 20000);
    } catch (err) {
      last = err;
      if (i < tries - 1) await sleep(400 * (i + 1) + Math.random() * 400);
    }
  }
  throw last;
}

/* Writes that the server recognises when repeated. POST has no length limit;
   the old way (GET) is the fallback. */
async function apiSend(params) {
  try {
    const res = await fetchJson(API_URL, {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(params)
    }, 25000);
    if (res && res.message !== "Invalid action") return res;
  } catch (_) {}
  return apiGet(params, 3);
}

/* Quiz submission. The server stores one attempt once, so repeating is safe.
   Random waits spread out a class that submits at the same moment. */
async function sendQuiz(payload, onRetry, tries = 6) {
  let last = { status: "failed" };
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchJson(API_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "submitQuiz", ...payload })
      }, 30000);
      if (res && (res.status === "submitted" || res.status === "unauthorized")) return res;
      last = res || last;
    } catch (_) {}
    if (i < tries - 1) {
      if (onRetry) onRetry(i + 1);
      await sleep(1200 * (i + 1) + Math.random() * 1500);
    }
  }
  return last;
}


// ==========================
// THEME
// ==========================
(function () {
  const saved = store.get("theme");
  const dark = saved ? saved === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  store.set("theme", next);
}


// ==========================
// SESSION
// ==========================
function deviceId() {
  let id = store.get("device_id");
  if (!id) {
    id = "DEV-" + Math.random().toString(36).slice(2, 10) + "-" + Date.now();
    store.set("device_id", id);
  }
  store.set("device", id);        // the attendance page reads this key
  return id;
}

function clearSession() {
  ["student_roll", "student_name", "student_phone", "student_pass", "student_device", "student_browser",
   "student_auth_type", "student_session_token", "replies_seen", CACHE_KEY].forEach(store.del);
}

function logout(message) {
  const token = store.get("student_session_token");
  if (token && !message) {
    try { fetch(API_URL + "?" + new URLSearchParams({ action: "logout", sessionToken: token }), { mode: "no-cors", keepalive: true }); } catch (_) {}
  }
  clearSession();
  try { if (message) sessionStorage.setItem("login_message", message); } catch (_) {}
  location.replace("index.html");
}


// ==========================
// LOGIN PAGE
// ==========================
function initLogin() {
  if (store.get("student_session_token") && store.get("student_roll")) return location.replace("dashboard.html");
  try {
    const m = sessionStorage.getItem("login_message");
    if (m) { setStatus($("loginMessage"), m, "warn"); sessionStorage.removeItem("login_message"); }
  } catch (_) {}
}

function initGoogleSignIn() {
  google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: handleGoogleCredential, auto_select: false });
  google.accounts.id.renderButton($("googleSignInBtn"), { theme: "outline", size: "large", width: 320, text: "signin_with" });
}
function googleSignInFailed() {
  setStatus($("loginMessage"), "Google sign-in could not load. Check your internet connection and refresh.", "bad");
}

async function handleGoogleCredential(response) {
  const msg = $("loginMessage");
  setStatus(msg, "Logging you in…");
  try {
    const data = await apiGet({ action: "googleLogin", token: response.credential });
    if (data.status !== "success") return setStatus(msg, data.message || "This Google account is not registered.", "bad");

    deviceId();
    store.del("student_pass");
    store.set("student_roll",          data.student.RollNo);
    store.set("student_name",          data.student.Name);
    store.set("student_phone",         data.student.Phone || "");
    store.set("student_auth_type",     "google");
    store.set("student_session_token", data.sessionToken);
    if (data.dashboard) store.set(CACHE_KEY, JSON.stringify({ roll: String(data.student.RollNo), at: Date.now(), data: data.dashboard }));
    location.href = "dashboard.html";
  } catch (_) {
    setStatus(msg, "The server did not answer. Please try again.", "bad");
  }
}


// ==========================
// DASHBOARD
// ==========================
function initDashboard() {
  const roll = store.get("student_roll");
  if (!roll || !store.get("student_session_token")) return logout("Please log in.");
  store.del("student_pass");      // saved by the older version of this page

  $("refreshBtn").onclick = () => loadDashboard();
  $("themeBtn").onclick   = toggleTheme;
  $("logoutBtn").onclick  = () => logout();
  $("messageBtn").onclick = submitStudentMessage;

  const saved = store.json(CACHE_KEY);
  if (saved && saved.roll === roll && saved.data) showDashboard(saved.data, saved.at);
  if (Date.now() - loadedAt > 15000) loadDashboard();   // just logged in: the data is already fresh
  sendPendingQuizzes();

  // Coming back to the tab in class picks up newly opened attendance and quizzes.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - loadedAt > 45000) loadDashboard();
  });
}

let loading = false;
async function loadDashboard() {
  if (loading) return;
  loading = true;
  $("refreshBtn").classList.add("busy");
  setStatus($("syncStatus"), dashboardData ? "Refreshing…" : "Loading…");
  const roll = store.get("student_roll");
  try {
    const data = await apiGet({ action: "dashboard", roll: roll, sessionToken: store.get("student_session_token") });
    if (data.status !== "success") {
      if (data.code === "unauthorized" || /credential|unauthor/i.test(data.message || "")) return logout("Your session has expired. Please log in again.");
      throw new Error(data.message || "error");
    }
    store.set(CACHE_KEY, JSON.stringify({ roll: roll, at: Date.now(), data: data }));
    showDashboard(data, Date.now());
  } catch (_) {
    setStatus($("syncStatus"), dashboardData
      ? "Could not refresh. Showing what was saved " + new Date(loadedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) + "."
      : "Could not reach the server. Check your connection, then press refresh.", "bad");
  } finally {
    loading = false;
    $("refreshBtn").classList.remove("busy");
  }
}

function showDashboard(data, at) {
  dashboardData = data;
  loadedAt = at;
  const s = data.student, courses = s.Courses || [];
  $("studentName").textContent = s.Name;
  $("studentRoll").textContent = s.RollNo;
  $("avatar").textContent = String(s.Name || "?").trim().split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase();
  setStatus($("syncStatus"), "Updated " + new Date(at).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }));

  const wanted = selectedCourse || store.get("last_course");
  const course = courses.find(c => c === wanted) || courses[0];
  const tabs = $("courseTabs");
  tabs.innerHTML = courses.map(c => `<button role="tab" data-course="${esc(c)}">${esc(c)}</button>`).join("");
  tabs.querySelectorAll("button").forEach(b => { b.onclick = () => selectCourse(b.dataset.course); });
  if (course) selectCourse(course);
  renderMyMessages(data.messages);
  renderInbox(data.inbox);
}

function saveDashboard() {
  store.set(CACHE_KEY, JSON.stringify({ roll: store.get("student_roll"), at: loadedAt, data: dashboardData }));
}

function selectCourse(course) {
  selectedCourse = course;
  store.set("last_course", course);
  document.querySelectorAll("#courseTabs button").forEach(b => b.setAttribute("aria-selected", String(b.dataset.course === course)));

  const d = dashboardData, name = (d.courseNames || {})[course];
  $("courseTitle").textContent = name ? `${course} ${name}` : course;

  const mine = list => (list || []).filter(r => sameCourse(r.Course, course) || sameCourse(r.Course, "ALL"));
  const quizzes = (d.quizzes || []).filter(q => !q.Course || sameCourse(q.Course, course) || sameCourse(q.Course, "ALL"));
  renderNow(course, quizzes);
  renderAnnouncements(mine(d.announcements));
  renderQuizzes(quizzes);
  renderNotes(mine(d.notes));
  renderAttendance(mine(d.attendance), course);
  renderMarks(mine(d.marks));
  if (d.instructor) showPanel(course);
}

const REJECTED_TEXT = "Your instructor did not accept your mark for today. Please speak to them.";

/* What needs action right now: open attendance and open quizzes. */
function renderNow(course, quizzes) {
  const box = $("nowBox"), busy = $("markAttendanceBtn");
  if (busy && busy.disabled && box.dataset.course === course) return;   // a mark is in progress: leave it alone
  box.dataset.course = course;
  let html = "";
  if (!dashboardData.instructor && (dashboardData.attendanceOpenCourses || []).some(c => sameCourse(c, course))) {
    const marked = (dashboardData.attendanceMarked || {})[course], rejected = (dashboardData.attendanceRejected || {})[course];
    html += `<div class="alert"><div><b>Attendance is open for ${esc(course)}</b>
      <p class="status ${rejected ? "bad" : marked ? "good" : ""}" id="attendanceStatus" role="status">${rejected ? REJECTED_TEXT : marked ? "You are marked present today." : "Your location is recorded and checked when you mark it."}</p></div>
      <button class="btn big ${marked ? "quiet" : ""}" id="markAttendanceBtn">${marked ? "Mark again" : "I’m present"}</button></div>`;
  }
  quizzes.filter(q => q.Status === "OPEN" && !q.Attempted).forEach(q => {
    html += `<div class="alert warn"><div><b>${esc(q.QuizName)} is open</b>${q.CloseDate ? `<p class="status">Closes ${esc(q.CloseDate)}</p>` : ""}</div>
      <a class="btn big" href="${esc(quizLink(q))}">Start quiz</a></div>`;
  });
  if (newReplies().length) {
    html += `<div class="alert"><div><b>Your instructor replied to your message</b></div><button class="btn big" id="readReplyBtn">Read reply</button></div>`;
  }
  box.innerHTML = html;
  if ($("readReplyBtn")) $("readReplyBtn").onclick = () => {
    store.set("replies_seen", String(Math.max(...newReplies().map(replyTime))));
    $("myMessages").scrollIntoView({ block: "center" });
    renderNow(selectedCourse, quizzes);
  };
  if ($("markAttendanceBtn")) $("markAttendanceBtn").onclick = () => markAttendance(course);
}

/* The URL column in QuizConfig is optional; blank means the quiz page of this portal. */
function quizLink(q) { return safeUrl(q.URL) || "quiz.html?quiz=" + encodeURIComponent(q.QuizId); }

function listOr(box, html, empty) { $(box).innerHTML = html ? `<ul class="rows">${html}</ul>` : `<p class="empty">${empty}</p>`; }

function renderAnnouncements(list) {
  listOr("announcements", list.map(a => {
    const link = safeUrl(a.Link), isNew = a.Date && Date.now() - new Date(a.Date) < 5 * 864e5;
    return `<li><div class="row-line"><div><b>${esc(a.Announcement || "Announcement")}</b>
      ${a.Description ? `<p>${esc(a.Description)}</p>` : ""}
      <p class="meta">${esc(niceDate(a.Date))}${link ? ` <a href="${esc(link)}" target="_blank" rel="noopener">Open link</a>` : ""}</p></div>
      ${isNew ? '<span class="tag good">New</span>' : ""}</div></li>`;
  }).join(""), "No announcements yet.");
}

function renderNotes(list) {
  listOr("notes", list.map(n => {
    const link = safeUrl(n.Link);
    const inner = `${/\/folders\//.test(link) ? ICON.folder : ICON.file}<div><b>${esc(n.Title || "Untitled")}</b>
      ${n.Description ? `<p>${esc(n.Description)}</p>` : ""}${n.Date ? `<p class="meta">${esc(niceDate(n.Date))}</p>` : ""}</div>`;
    return `<li>${link ? `<a class="row-line" href="${esc(link)}" target="_blank" rel="noopener">${inner}</a>` : `<div class="row-line">${inner}</div>`}</li>`;
  }).join(""), "No notes shared yet.");
}

function renderQuizzes(list) {
  const order = { OPEN: 0, UPCOMING: 1 };
  const sorted = [...list].sort((a, b) => (order[a.Status] ?? 2) - (order[b.Status] ?? 2));
  listOr("quizzes", sorted.map(q => {
    const open = q.Status === "OPEN";
    const tag = q.Attempted ? '<span class="tag good">Submitted</span>'
      : open ? '<span class="tag warn">Open</span>'
      : `<span class="tag">${q.Status === "UPCOMING" ? "Not open yet" : "Closed"}</span>`;
    const when = q.Status === "UPCOMING" ? (q.OpenDate ? "Opens " + q.OpenDate : "")
      : q.CloseDate ? (open ? "Closes " : "Closed ") + q.CloseDate : "";
    const facts = [when, `+${q.CorrectMarks} correct, ${q.NegativeMarks} incorrect`, open && q.NeedsPassword ? "class password needed" : ""].filter(Boolean).join(" · ");
    const right = q.Attempted && q.Score !== null && q.Score !== undefined ? `<b>${esc(q.Score)} / ${esc(q.MaxMarks)}</b>` : "";
    const go = open && (!q.Attempted || q.AllowMultiple)
      ? `<a class="btn ${q.Attempted ? "quiet" : ""}" href="${esc(quizLink(q))}">${q.Attempted ? "Try again" : "Start quiz"}</a>` : "";
    return `<li><div class="row-line quiz-row"><div><b>${esc(q.QuizName)}</b><p class="meta">${esc(facts)}</p></div>${right}${tag}${go}</div>${dashboardData.instructor
      ? `<div class="watch" data-watch="${esc(q.QuizId)}">${watch[q.QuizId] ? watchHtml(q.QuizId) : '<button class="btn quiet" data-load>Who has submitted</button>'}<p class="status" role="status"></p></div>` : ""}</li>`;
  }).join(""), "No quizzes for this course.");
  $("quizzes").querySelectorAll("[data-watch]").forEach(bindWatch);
}


// ==========================
// INSTRUCTOR: QUIZ SUBMISSIONS
// ==========================
const watch = {};        // latest answer per quiz, kept while the dashboard refreshes

function watchHtml(id) {
  const d = watch[id], fold = (title, list, body) => list.length ? `<details><summary>${title} (${list.length})</summary>${body}</details>` : "";
  return `<p><b>${d.submitted} of ${d.enrolled} submitted</b></p>
    ${d.started.length ? `<p class="meta">Started but not submitted (${d.started.length}). Ask them to open the portal on the same phone they used: it sends their saved answers by itself.</p>
      <ul class="rows">${d.started.map(s => `<li><b>${esc(s.name)}</b> <span class="meta">${esc(s.roll)}, started ${esc(niceTime(s.startedAt))}</span>
        ${s.canRecord ? `<p>Finished. The answers arrived ${esc(niceTime(s.arrivedAt))} while the server was busy, and are not graded yet.</p>` : ""}
        ${s.canRecord ? `<p style="margin-top:8px"><button class="btn quiet" data-record="${esc(s.attempt)}" aria-label="Grade the answers of ${esc(s.name)}">Grade these answers</button></p>` : ""}</li>`).join("")}</ul>` : ""}
    ${fold("Not started", d.notStarted, `<ul class="names">${d.notStarted.map(s => `<li>${esc(s.name)} <span class="meta">${esc(s.roll)}</span></li>`).join("")}</ul>`)}
    <p style="margin-top:10px"><button class="btn quiet" data-load>Refresh</button></p>`;
}

function bindWatch(box) {
  const id = box.dataset.watch;
  box.querySelector("[data-load]").onclick = () => loadWatch(id);
  box.querySelectorAll("[data-record]").forEach(b => { b.onclick = () => {
    if (b.dataset.sure) return loadWatch(id, b.dataset.record);
    b.dataset.sure = "1";                       // second press confirms
    b.textContent = "Press again to grade";
    b.classList.remove("quiet");
  }; });
}

async function loadWatch(id, record) {
  const find = () => $("quizzes").querySelector(`[data-watch="${CSS.escape(id)}"]`);
  let box = find();
  box.querySelectorAll("button").forEach(b => { b.disabled = true; });
  setStatus(box.querySelector(".status"), record ? "Grading…" : "Loading…");
  let res;
  try {
    const params = { action: "quizWatch", sessionToken: store.get("student_session_token") || "", quizId: id };
    res = await (record ? apiSend({ ...params, record: record }) : apiGet(params, 2));
  } catch (_) { res = { message: "Could not reach the server." }; }
  if (res.code === "unauthorized") return logout("Your session has expired. Please log in again.");
  box = find();
  if (!box) return;                             // another course was opened meanwhile
  if (res.status === "success") {
    watch[id] = res;
    box.innerHTML = watchHtml(id) + '<p class="status" role="status"></p>';
    bindWatch(box);
    return setStatus(box.querySelector(".status"), record ? "Graded." : "", "good");
  }
  box.querySelectorAll("button").forEach(b => { b.disabled = false; });
  setStatus(box.querySelector(".status"), res.message === "Invalid action" ? "This needs the new version of the web app." : res.message || "Could not load.", "bad");
}


function factsHtml(row) {
  return Object.keys(row)
    .filter(k => k && !/^(rollno|course|name|sno)$/i.test(k) && row[k] !== "" && row[k] !== null && row[k] !== undefined)
    .map(k => `<div><dt>${esc(k)}</dt><dd>${esc(row[k])}</dd></div>`).join("");
}

function renderMarks(list) {
  const rows = list.map(factsHtml).join("");
  $("marks").innerHTML = rows ? `<dl class="facts">${rows}</dl>` : '<p class="empty">No marks uploaded yet.</p>';
}

const DAY_STATE = { P: ["Present", "good"], A: ["Absent", "bad"], R: ["Not accepted", "bad"], X: ["Marked, not a counted class", ""] };
const dayName = ds => new Date(ds + "T12:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

function renderAttendance(list, course) {
  const box = $("attendance"), s = (dashboardData.attendanceSummary || {})[course];
  if (s && (s.total > 0 || (s.days || []).length)) {
    const absent = s.total ? Math.round(s.absent / s.total * 100) : 0, attended = 100 - absent;
    const kind = absent <= 25 ? "" : absent <= 40 ? "warn" : "bad", len = 2 * Math.PI * 42;
    const wasOpen = box.querySelector("details") && box.querySelector("details").open;
    const days = (s.days || []).map(d => `<div><dt>${esc(dayName(d[0]))}</dt><dd><span class="tag ${DAY_STATE[d[1]][1]}">${DAY_STATE[d[1]][0]}</span></dd></div>`);
    box.innerHTML = (s.total ? `<div class="att">
      <svg class="ring" viewBox="0 0 96 96" role="img" aria-label="${attended}% attendance">
        <circle class="track" cx="48" cy="48" r="42"/>
        <circle class="value ${kind}" cx="48" cy="48" r="42" stroke-dasharray="${len * attended / 100} ${len}"/>
        <text x="48" y="48">${attended}%</text></svg>
      <dl class="facts"><div><dt>Total classes</dt><dd>${s.total}</dd></div><div><dt>Present</dt><dd>${s.total - s.absent}</dd></div><div><dt>Absent</dt><dd>${s.absent}</dd></div></dl></div>` : "")
      + (days.length ? `<dl class="facts days">${days.slice(0, 5).join("")}</dl>` : "")
      + (days.length > 5 ? `<details${wasOpen ? " open" : ""}><summary>Earlier days</summary><dl class="facts">${days.slice(5).join("")}</dl></details>` : "")
      + `<p class="foot">${s.basis === "schedule" ? "Total counts the scheduled class days so far." : "Counts the days on which attendance was taken."}</p>`;
    return;
  }
  const rows = list.map(factsHtml).join("");
  box.innerHTML = rows ? `<dl class="facts">${rows}</dl>` : '<p class="empty">No attendance recorded yet.</p>';
}


// ==========================
// MARK ATTENDANCE (only while the course is open)
// ==========================
async function markAttendance(course) {
  const btn = $("markAttendanceBtn"), status = $("attendanceStatus");
  const fail = (text, kind) => { setStatus(status, text, kind || "bad"); btn.disabled = false; };

  if (!navigator.geolocation) return fail("This device cannot share its location.");
  btn.disabled = true;
  setStatus(status, "Getting your location…");

  let pos;
  try { pos = await bestPosition(); }
  catch (err) { return fail(locationProblem(err)); }

  // One attempt only: this writes a row, and a retry would write a second one.
  setStatus(status, "Marking…");
  let data;
  try {
    data = await jsonp({
      action: "markPresent", sessionToken: store.get("student_session_token") || "", course: course, device_id: deviceId(),
      lat: pos.coords.latitude.toFixed(6), lon: pos.coords.longitude.toFixed(6), accuracy: Math.ceil(pos.coords.accuracy)
    }, 25000);
  } catch (_) {
    return fail("No answer from the server. Press refresh to see if you were marked before trying again.", "warn");
  }

  if (data.status === "success") {
    const put = (key, value) => { (dashboardData[key] = dashboardData[key] || {})[course] = value; };
    put("attendanceMarked", true);
    put("attendanceRejected", !!data.rejected);
    if (data.summary) put("attendanceSummary", data.summary);
    saveDashboard();
    btn.disabled = false;
    if (selectedCourse === course) renderAttendance([], course);      // the count changes at once
    btn.textContent = "Mark again";
    btn.classList.add("quiet");
    if (data.rejected) return setStatus(status, REJECTED_TEXT, "bad");
    const sum = data.summary, so = sum && sum.total ? ` Your attendance is now ${sum.present} of ${sum.total} ${sum.total === 1 ? "class" : "classes"}.` : "";
    const done = (data.duplicate ? "Marked again. You were already marked present today." : "You are marked present" + (data.at ? " at " + new Date(data.at).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }) : "") + ".") + so;
    if (data.far || data.rough) return setStatus(status, done + (data.far
      ? ` Your location is about ${metres(data.distance)} from the classroom, so your instructor will check it.`
      : " Your phone gave only a rough location, so your instructor will check it.") + " If you are in class, turn on precise location and press Mark again.", "warn");
    return setStatus(status, done, "good");
  }
  if (data.status === "unauthorized") return logout("Your session has expired. Please log in again.");
  fail({ no_gps: "Your location did not arrive. Try again.",
         closed: `Attendance is not open for ${course}.`,
         not_enrolled: `You are not enrolled in ${course}.`,
         busy: "The server is busy. Try again in a few seconds." }[data.status] || data.message || "Could not mark attendance.");
}
const metres = m => m < 1000 ? m + " m" : (m / 1000).toFixed(1) + " km";


// ==========================
// INSTRUCTOR: LIVE ATTENDANCE
// While attendance is open the panel refreshes itself every 20 seconds.
// ==========================
const panel = { course: null, day: "", data: null, timer: null, ask: 0 };

function showPanel(course) {
  $("attPanel").hidden = false;
  if (panel.course !== course) {
    Object.assign(panel, { course: course, day: "", data: null });
    $("attLive").innerHTML = '<div class="skel"></div><div class="skel"></div>';
    setStatus($("attLiveStatus"), "");
  }
  loadPanel();
}

/* extra = what to change ({ do: "open" }, …); every answer is the refreshed panel. */
async function loadPanel(extra) {
  clearTimeout(panel.timer);
  const course = panel.course, ask = ++panel.ask;
  if (extra) setStatus($("attLiveStatus"), "Saving…");
  const params = { action: "attendancePanel", sessionToken: store.get("student_session_token") || "", course: course, day: panel.day, ...extra };
  let ok = false;
  try {
    const res = await (extra ? apiSend(params) : apiGet(params, 2));
    if (ask !== panel.ask) return;               // another course, day or change came after this one
    if (res.code === "unauthorized") return logout("Your session has expired. Please log in again.");
    if (res.status !== "success") {
      if (!panel.data) $("attLive").innerHTML = "";
      setStatus($("attLiveStatus"), res.message === "Invalid action" ? "Live attendance needs the new version of the web app." : res.message || "Could not load.", "bad");
      return;
    }
    ok = true;
    panel.data = res;
    renderPanel(res);
    setStatus($("attLiveStatus"), extra && extra.do === "place" ? `Classroom location saved for ${course}.` : "Updated " + new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", second: "2-digit" }));
  } catch (_) {
    if (ask !== panel.ask) return;
    if (!panel.data) $("attLive").innerHTML = "";
    setStatus($("attLiveStatus"), extra ? "No answer from the server. Press refresh to see if it was saved." : "Could not reach the server.", "bad");
  } finally {
    if (ask === panel.ask) {
      $("attPanel").querySelectorAll("button").forEach(b => { b.disabled = false; });
      const d = panel.data;
      if (d && d.open && d.day === d.today) panel.timer = setTimeout(panelTick, ok ? 20000 : 40000);
    }
  }
}
function panelTick() {
  if (document.hidden) panel.timer = setTimeout(panelTick, 5000);
  else loadPanel();
}
function changePanel(extra) {
  $("attPanel").querySelectorAll("button").forEach(b => { b.disabled = true; });
  loadPanel(extra);
}

function renderPanel(d) {
  const open = {};
  $("attLive").querySelectorAll("details").forEach(x => { open[x.dataset.k] = x.open; });
  const review = d.marks.filter(m => m.reasons.length && !m.status), decided = d.marks.filter(m => m.status);
  const names = list => `<ul class="names">${list.map(m => `<li>${esc(m.name)} <span class="meta">${esc(m.roll)}${m.at ? ", " + esc(clockTime(m.at)) : ""}</span></li>`).join("")}</ul>`;
  const fold = (k, title, list, body) => list.length ? `<details data-k="${k}"${open[k] ? " open" : ""}><summary>${title} (${list.length})</summary>${body}</details>` : "";
  const map = m => m.lat === null || m.lon === null ? "" : ` · <a href="https://www.google.com/maps?q=${Number(m.lat)},${Number(m.lon)}" target="_blank" rel="noopener noreferrer">map</a>`;
  const item = (m, buttons) => `<li><b>${esc(m.name)}</b> <span class="meta">${esc(m.roll)}, ${esc(clockTime(m.at))}${map(m)}</span>
      ${m.reasons.map(r => `<p>${esc(r)}</p>`).join("")}<p class="pair">${buttons}</p></li>`;
  const btn = (m, act, label, cls) => `<button class="btn ${cls}" data-do="${act}" data-roll="${esc(m.roll)}" aria-label="${label} ${esc(m.name)}">${label}</button>`;

  $("attLive").innerHTML = `
    <div class="live-top"><p class="count"><b>${d.present}</b> of ${d.enrolled} present</p>
      <select id="attDay" aria-label="Day">${d.days.map(x => `<option value="${esc(x)}"${x === d.day ? " selected" : ""}>${x === d.today ? "Today" : esc(dayName(x))}</option>`).join("")}</select>
      <button class="btn ${d.open ? "danger" : ""}" data-do="${d.open ? "close" : "open"}">${d.open ? "Close attendance" : "Open attendance"}</button></div>
    ${d.placeDoubt ? `<div class="alert warn"><p>Most of the class appears to be away from the saved classroom location, so the saved location may be wrong. You can set it again below.</p></div>` : ""}
    ${review.length ? `<h3>To check (${review.length})</h3><p class="meta">Marked present and counted unless you reject them.</p>
      <ul class="rows">${review.map(m => item(m, btn(m, "accept", "Accept", "quiet") + btn(m, "reject", "Reject", "danger"))).join("")}</ul>`
      : d.marks.length ? '<p class="status good">No doubtful marks.</p>' : ""}
    ${fold("missing", d.day === d.today && d.open ? "Not marked yet" : "Not marked", d.missing, names(d.missing))}
    ${fold("present", "Present", d.marks.filter(m => m.status !== "REJECTED"), names(d.marks.filter(m => m.status !== "REJECTED")))}
    ${fold("decided", "Accepted or rejected by you", decided, `<ul class="rows">${decided.map(m => item(m, `<span class="tag ${m.status === "REJECTED" ? "bad" : "good"}">${m.status === "REJECTED" ? "Rejected" : "Accepted"}</span>`
      + (m.status === "REJECTED" ? btn(m, "accept", "Accept", "quiet") : btn(m, "reject", "Reject", "danger")))).join("")}</ul>`)}
    <details data-k="place"${open.place ? " open" : ""}><summary>Classroom location</summary>
      <p class="meta">${d.place ? `Marks are checked against <a href="https://www.google.com/maps?q=${Number(d.place.lat)},${Number(d.place.lon)}" target="_blank" rel="noopener noreferrer">this point</a>, within ${esc(d.place.radius)} m plus the accuracy each phone reports.${d.place.own ? "" : " This is the general location, not one set for " + esc(d.course) + "."}` : "No location is saved, so distance is not checked."}</p>
      <p class="pair"><button class="btn quiet" id="placeBtn">Set ${esc(d.course)} to where I am now</button></p></details>`;

  $("attDay").onchange = e => { panel.day = e.target.value === d.today ? "" : e.target.value; loadPanel(); };
  $("attLive").querySelectorAll("[data-do]").forEach(b => { b.onclick = () => changePanel({ do: b.dataset.do, day: d.day, ...(b.dataset.roll ? { roll: b.dataset.roll } : {}) }); });
  $("placeBtn").onclick = async e => {
    const course = panel.course, status = $("attLiveStatus");
    clearTimeout(panel.timer);
    e.target.disabled = true;
    setStatus(status, "Getting your location…");
    let text;
    try {
      const c = (await bestPosition()).coords;
      if (panel.course !== course) return;
      if (c.accuracy <= 100) return changePanel({ do: "place", lat: c.latitude.toFixed(6), lon: c.longitude.toFixed(6) });
      text = `This device only knows its location to within ${metres(Math.round(c.accuracy))}. Use a phone in the classroom.`;
    } catch (err) { text = locationProblem(err); }
    await loadPanel();
    if (panel.course === course) setStatus(status, text, "bad");
  };
}
const clockTime = v => new Date(v).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });


// ==========================
// MESSAGE TO INSTRUCTOR
// ==========================
async function submitStudentMessage() {
  const box = $("studentMessage"), status = $("messageStatus"), btn = $("messageBtn");
  const text = box.value.trim();
  if (!text) return setStatus(status, "Please write a message first.", "bad");
  btn.disabled = true;
  setStatus(status, "Sending…");
  try {
    const res = await apiSend({ action: "submitMessage", sessionToken: store.get("student_session_token") || "", message: text });
    if (res.status !== "success") throw new Error(res.message);
    box.value = "";
    if (res.messages) { dashboardData.messages = res.messages; renderMyMessages(res.messages); }
    setStatus(status, "Message sent.", "good");
  } catch (err) {
    setStatus(status, /timeout|network|HTTP|fetch|abort/i.test(err.message || "timeout") ? "Could not send. Please try again." : err.message, "bad");
  }
  btn.disabled = false;
}


const niceTime = v => v ? new Date(v).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
/* A reply typed in the sheet may lack its own time; then the message time is used. */
const replyTime = m => new Date(m.repliedAt || m.at).getTime() || 0;
function newReplies() {
  const seen = Number(store.get("replies_seen") || 0);
  return ((dashboardData && dashboardData.messages) || []).filter(m => m.reply && replyTime(m) > seen);
}

function renderMyMessages(list) {
  $("myMessages").innerHTML = list && list.length ? `<ul class="rows">${list.map(m => `<li>
    <p class="said">${esc(m.text)}</p><p class="meta">Sent ${esc(niceTime(m.at))}${m.reply ? "" : " · no reply yet"}</p>
    ${m.reply ? `<div class="reply"><p>${esc(m.reply)}</p><p class="meta">Instructor${m.repliedAt ? ", " + esc(niceTime(m.repliedAt)) : ""}</p></div>` : ""}</li>`).join("")}</ul>` : "";
}


// ==========================
// INSTRUCTOR INBOX
// The server sends "inbox" only to a login whose Course in Students is "Instructor".
// ==========================
const drafts = {};        // half-written replies survive a refresh of the dashboard

function renderInbox(list) {
  $("inboxPanel").hidden = !list;
  $("messagePanel").hidden = !!list;
  if (!list) return;
  const typing = document.activeElement && document.activeElement.dataset.reply;
  const waiting = list.filter(m => !m.reply).length;
  $("inboxPanel").querySelector("h2").textContent = waiting ? `Student messages (${waiting} waiting)` : "Student messages";
  listOr("inbox", list.map(m => {
    const open = !m.reply || drafts[m.id] !== undefined;
    return `<li><b>${esc(m.name)}</b> <span class="meta">${esc([m.roll, m.courses, niceTime(m.at)].filter(Boolean).join(" · "))}</span>
      <p class="said">${esc(m.text)}</p>
      ${m.reply ? `<div class="reply"><p>${esc(m.reply)}</p><p class="meta">You${m.repliedAt ? ", " + esc(niceTime(m.repliedAt)) : ""}</p></div>` : ""}
      ${open ? `<textarea data-reply="${esc(m.id)}" maxlength="4000" aria-label="Reply to ${esc(m.name)}" placeholder="Write a reply">${esc(drafts[m.id] || "")}</textarea>
      <button class="btn" data-send="${esc(m.id)}">Send reply</button>` : `<p style="margin-top:10px"><button class="btn quiet" data-edit="${esc(m.id)}">Change reply</button></p>`}
      <p class="status" role="status"></p></li>`;
  }).join(""), "No messages from students yet.");

  const box = $("inbox");
  box.querySelectorAll("textarea").forEach(t => {
    t.oninput = () => { drafts[t.dataset.reply] = t.value; };
    if (t.dataset.reply === typing) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
  });
  box.querySelectorAll("[data-edit]").forEach(b => { b.onclick = () => {
    drafts[b.dataset.edit] = list.find(m => m.id === b.dataset.edit).reply;
    renderInbox(list);
  }; });
  box.querySelectorAll("[data-send]").forEach(b => { b.onclick = () => sendReply(b); });
}

async function sendReply(btn) {
  const id = btn.dataset.send, item = btn.closest("li"), status = item.querySelector(".status");
  const text = item.querySelector("textarea").value.trim();
  if (!text) return setStatus(status, "Please write a reply first.", "bad");
  btn.disabled = true;
  setStatus(status, "Sending…");
  try {
    const res = await apiSend({ action: "replyMessage", sessionToken: store.get("student_session_token") || "", id: id, reply: text });
    if (res.status !== "success") { setStatus(status, res.message || "Could not send.", "bad"); btn.disabled = false; return; }
    delete drafts[id];
    dashboardData.inbox = res.inbox;
    renderInbox(res.inbox);
  } catch (_) {
    setStatus(status, "Could not send. Please try again.", "bad");
    btn.disabled = false;
  }
}


// ==========================
// QUIZZES THAT WERE FINISHED OFFLINE
// ==========================
async function sendPendingQuizzes() {
  for (const key of store.keys(PENDING_PREFIX)) {
    const item = store.json(key);
    if (!item || !item.payload) { store.del(key); continue; }
    const bar = document.createElement("div");
    bar.className = "alert warn";
    bar.innerHTML = `<div><b>${esc(item.quizName || "A quiz")} is not submitted yet</b><p class="status" role="status"></p></div><button class="btn">Send now</button>`;
    $("pendingBox").appendChild(bar);
    const status = bar.querySelector(".status"), btn = bar.querySelector("button");
    const send = async () => {
      btn.disabled = true;
      setStatus(status, "Sending your saved answers…");
      const res = await sendQuiz(item.payload, n => setStatus(status, "Trying again (" + n + ")…"), 4);
      if (res.status === "submitted") {
        store.del(key);
        bar.classList.remove("warn");
        bar.querySelector("b").textContent = `${item.quizName || "Quiz"} submitted`;
        setStatus(status, "", "");
        btn.remove();
        loadDashboard();
      } else {
        setStatus(status, res.message || (res.status === "unauthorized"
          ? "The server no longer accepts this attempt. Please contact your instructor."
          : "Still not sent. Your answers are safe on this device. Try again on a better network."), "bad");
        btn.disabled = false;
      }
    };
    btn.onclick = send;
    window.addEventListener("online", () => { if (btn.isConnected && !btn.disabled) send(); });
    await send();
  }
}


// ==========================
// START
// ==========================
document.addEventListener("DOMContentLoaded", () => {
  const page = document.body.dataset.page;
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});   // opens the portal without a network
  if (page === "login")     initLogin();
  if (page === "dashboard") initDashboard();
});
