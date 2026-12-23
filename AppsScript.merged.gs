/* ============================================================
   CLASSROOM + QUIZ + ATTENDANCE — UNIFIED BACKEND
   Bind this script to ONE spreadsheet that holds ALL tabs:
     Students, LoginLogs, Messages, Tokens,
     Marks, Attendance, Notes, Announcements,
     QuizConfig, Q_<QuizId>, Resp_<QuizId>, QuizBackup,
     AttendanceLogs, Config
   Everything uses getActiveSpreadsheet() — no external sheet IDs.

   AFTER PASTING A NEW VERSION
     1. Run setupPortal once from the editor and accept the permission
        prompt (login verification needs to fetch Google's public keys).
     2. Deploy > Manage deployments > Edit > Version: New version > Deploy.
        This keeps the same /exec URL.
   ============================================================ */

/* =========================
   CONFIG
========================= */

const GOOGLE_CLIENT_ID = "589647151742-imup6ivhj023l40d9flhggpgg04juqbu.apps.googleusercontent.com";

const STUDENT_TAB         = "Students";
const SHEET_MARKS         = "Marks";
const SHEET_ATTENDANCE    = "Attendance";
const SHEET_NOTES         = "Notes";
const SHEET_ANNOUNCEMENTS = "Announcements";
const SHEET_LOGIN_LOGS    = "LoginLogs";
const SHEET_QUIZ_CONFIG   = "QuizConfig";
const TOKENS_TAB          = "Tokens";      // columns: Token | RollNo | ExpiresAt

/* Quiz attempts travel in a signed token, so they do not depend on the cache. */
const QUIZ_TOKEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;   // an unsent quiz can still be sent for a week
const QUIZ_LATE_GRACE_MS    = 2 * 60 * 1000;             // after CloseDate, before a row is flagged LATE
const QUIZ_OVERTIME_MS      = 5 * 60 * 1000;             // beyond the sum of question times

/* Login sessions: fast cache (6h max) + the Tokens sheet (GSESSION_DAYS). */
const GSESSION_CACHE_TTL_SEC = 6 * 60 * 60;
const GSESSION_DAYS          = 30;

/* How long sheet data is cached. onEdit() below clears the cache as soon as you
   edit a tab by hand; the time limits cover edits made any other way. */
const TTL_STUDENTS = 300;
const TTL_CONTENT  = 180;
const TTL_QUIZ     = 60;

/* Attendance QR config — FALLBACK defaults. The live values come from the
   Config sheet keys "qr_validity_sec" and "qr_grace_sec". */
const ATT_QR_VALIDITY_SEC   = 40;
const ATT_QR_GRACE_SEC      = 10;
const ATT_QR_CACHE_TTL_SEC  = 120;
const ATT_STUDENT_CACHE_TTL = 300;
const ATT_CONFIG_CACHE_TTL  = 30;   // opening/closing attendance takes effect within ~30s
const ATT_DUPLICATE_WIN_SEC = 1200;

/* =========================
   ROUTER — GET (all routes accept ?callback= for JSONP)
========================= */

function doGet(e) {
  const p = (e && e.parameter) || {};
  const callback = p.callback || null;
  let out;
  try {
    out = routeGet_(p);
  } catch (err) {
    out = { status: "error", message: errText_(err) };
  }
  return jsonOutput(out, callback);
}

function routeGet_(p) {
  const action = String(p.action || "").trim();

  if (action === "googleLogin")   return googleLogin_(p.token);
  if (action === "dashboard")     return dashboard_(p.sessionToken);
  if (action === "logout")        return logout_(p.sessionToken);
  if (action === "submitMessage") return submitMessage_(p);
  if (action === "replyMessage")  return replyMessage_(p);
  if (action === "markPresent")   return markPresent_(p);
  if (action === "attendancePanel") return attPanel_(p);

  if (action === "getQuizMeta")   return quizMeta_(p);
  if (action === "startQuiz")     return quizStart_(p);
  if (action === "getQuestions")  return quizGetQuestions_(p);
  if (action === "quizWatch")     return quizWatch_(p);

  /* Attendance QR. NOTE: there is deliberately no "get_admin_pass" route. The admin
     password is never sent to a client — attGenerateQR_ verifies it server-side. */
  const type = String(p.type || "").trim().toLowerCase();
  if (type === "get_sessions")    return { status: "success", sessions: attGetSessions_() };
  if (type === "generate_qr")     return attGenerateQR_(p);
  if (type === "mark_attendance") return attMarkAttendance_(p);

  return { status: "error", message: "Invalid action" };
}

/* =========================
   ROUTER — POST (quiz and messages)
   The pages POST JSON (text/plain) here. There is no global lock:
   quizSubmit_ takes a short one only around the write, so a whole class can
   submit together.
========================= */

function doPost(e) {
  try {
    let data;
    try {
      data = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    } catch (_) {
      return jsonOutput({ status: "error", message: "Bad request body" });
    }
    const action = String(data.action || "").trim();
    if (action === "getQuizMeta")  return jsonOutput(quizMeta_(data));
    if (action === "startQuiz")    return jsonOutput(quizStart_(data));
    if (action === "getQuestions") return jsonOutput(quizGetQuestions_(data));
    if (action === "submitQuiz")   return jsonOutput(quizSubmit_(data));
    if (action === "quizWatch")    return jsonOutput(quizWatch_(data));
    if (action === "submitMessage") return jsonOutput(submitMessage_(data));
    if (action === "replyMessage")  return jsonOutput(replyMessage_(data));
    if (action === "attendancePanel") return jsonOutput(attPanel_(data));
    return jsonOutput({ status: "error", message: "Invalid action" });
  } catch (err) {
    return jsonOutput({ status: "error", message: errText_(err) });
  }
}

/* ============================================================
   QUIZ HANDLERS
   ============================================================ */

/* Public meta — no auth (does NOT return the class password) */
function quizMeta_(data) {
  const row = getQuizConfigRow_(data.quizId);
  if (!row) return { status: "error", message: "Quiz not found" };
  const qs = getQuizQuestionData_(String(row.QuizId).trim());
  const meta = buildQuizMeta_(row);
  meta.questionCount = qs ? qs.length : 0;
  meta.totalSeconds  = qs ? qs.reduce((s, q) => s + q.time, 0) : 0;
  return { status: "ok", meta: meta };
}

/* Verify classroom session + enrolment + class password, then issue a quiz attempt */
function quizStart_(data) {
  const student = studentFromSession_(data.sessionToken);
  if (!student) return { status: "unauthorized" };
  const roll = String(student.RollNo).trim();

  const row = getQuizConfigRow_(data.quizId);
  if (!row) return { status: "error", message: "Quiz not found" };
  const quizId = String(row.QuizId).trim();

  if (!courseMatches_(row.Course, getCourses_(student), true)) {
    return { status: "error", message: "You are not enrolled in this course." };
  }

  const state = quizStartState_(row);
  if (state !== "ok") return { status: state }; // upcoming | expired | closed

  // Class password verified SERVER-SIDE (never sent to client)
  const required = String(row.ClassPassword == null ? "" : row.ClassPassword).trim();
  if (required && String(data.classPassword || "").trim() !== required) return { status: "badpass" };

  const meta = buildQuizMeta_(row);
  if (!meta.allowMultipleAttempts && quizResults_(quizId, true)[roll]) return { status: "used" };

  /* Starting again without having submitted (second phone, cleared browser) keeps the
     first start time and is flagged in the response sheet. */
  const cache = CacheService.getScriptCache();
  const key   = "qstart_" + quizId + "_" + roll;
  const nonce = String(data.nonce || "").slice(0, 40);
  let first = null;
  try { first = JSON.parse(cache.get(key) || "null"); } catch (_) {}
  const attempt = {
    r: roll, q: quizId, a: Utilities.getUuid(),
    s: first ? first.s : Date.now(),
    n: !first ? 1 : (nonce && first.c === nonce) ? first.n : first.n + 1   // same nonce = the page repeating one click
  };
  cache.put(key, JSON.stringify({ s: attempt.s, n: attempt.n, c: nonce }), 21600);
  if (!first || first.c !== nonce) quizKeep_(attempt, null);       // the instructor can see who started

  return {
    status: "ok",
    sessionToken: signQuizToken_(attempt),
    name:  String(student.Name  || "").trim(),
    phone: String(student.Phone || "NA").trim(),
    meta:  meta
  };
}

/* Return questions (never the answer key) for the quiz bound to a valid attempt */
function quizGetQuestions_(data) {
  const sess = readQuizToken_(data.sessionToken);
  if (!sess) return { status: "unauthorized" };

  const row = getQuizConfigRow_(sess.q);
  if (!row) return { status: "error", message: "Quiz not found" };
  if (quizStartState_(row) !== "ok") return { status: "expired" };

  const qs = getQuizQuestionData_(sess.q);
  if (!qs)        return { status: "error", message: "Questions sheet missing" };
  if (!qs.length) return { status: "error", message: "This quiz has no questions yet." };

  return {
    status: "ok",
    meta: buildQuizMeta_(row),
    questions: qs.map(q => ({ questionId: q.id, question: q.question, options: q.options, time: q.time }))
  };
}

/* Score + store a submission. Safe to retry: the same attempt is stored once. */
function quizSubmit_(data) {
  const sess = readQuizToken_(data.sessionToken);
  return sess ? quizStore_(sess, data, "") : { status: "unauthorized" };
}

/* source = "" for the student's own submission, otherwise a flag that says where the answers came from. */
function quizStore_(sess, data, source) {
  const row = getQuizConfigRow_(sess.q);
  if (!row) return { status: "error", message: "Quiz not found" };
  const meta = buildQuizMeta_(row);

  const qs = getQuizQuestionData_(sess.q);
  if (!qs || !qs.length) return { status: "error", message: "Questions sheet missing" };

  const student = getStudentsData_().find(r => String(r.RollNo || "").trim() === sess.r) || {};
  const graded  = gradeQuiz_(qs, data.responses, meta);

  /* Flags for the instructor. Nothing here rejects a submission. */
  const now   = Date.now();
  const close = quizCloseDate_(row);
  const allowedMs = qs.reduce((s, q) => s + q.time, 0) * 1000 + QUIZ_OVERTIME_MS;
  const flags = [];
  /* Answers finished without a network arrive late. The device says how long the attempt
     took; that is its own word, so the flag stays and only gets a note. */
  const took = toNumberC_(data.tookMs, 0) > 0 ? Math.min(toNumberC_(data.tookMs, 0), now - sess.s) : now - sess.s;
  const note = ok => ok ? " (sent late, but finished in time by the device's clock)" : "";
  if (close && now > close.getTime() + QUIZ_LATE_GRACE_MS) {
    flags.push("LATE " + Math.round((now - close.getTime()) / 60000) + " min" + note(sess.s + took <= close.getTime() + QUIZ_LATE_GRACE_MS));
  }
  if (now - sess.s > allowedMs) flags.push("OVERTIME " + Math.round((now - sess.s - allowedMs + QUIZ_OVERTIME_MS) / 60000) + " min" + note(took <= allowedMs));
  if (sess.n > 1)               flags.push("STARTED x" + sess.n);
  if (source)                   flags.push(source);
  if (graded.badKeys.length)    flags.push("NO VALID KEY: " + graded.badKeys.join(", "));

  const ac = data.antiCheat || {};
  const violations = toNumberC_(ac.hiddenCount, 0) + toNumberC_(ac.blurCount, 0) + toNumberC_(ac.fullscreenExitCount, 0);

  /* A whole class submits together, so only one at a time gets in here. Whoever cannot
     get in within 20 s has the answers kept in QuizBackup, and the page tries again. */
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    if (!source) quizKeep_(sess, data);
    return { status: "busy", message: "Server busy, retry" };
  }
  let stored = null, replaceRow = 0;
  try {
    const sh  = getOrCreateResponsesSheet_(sess.q);
    const col = headerIndex_(sh);
    const n   = sh.getLastRow() - 1;
    if (n > 0) {
      const rolls    = sh.getRange(2, col.RollNo, n, 1).getValues();
      const attempts = sh.getRange(2, col.AttemptId, n, 1).getValues();
      for (let i = 0; i < n && !stored; i++) {
        const sameAttempt = String(attempts[i][0]) === sess.a;
        const sameRoll    = String(rolls[i][0]).trim() === sess.r;
        if (sameAttempt || (sameRoll && !meta.allowMultipleAttempts)) {
          stored = sh.getRange(i + 2, 1, 1, sh.getLastColumn()).getValues()[0];
          // The student's own complete submission takes the place of a backup recorded earlier.
          if (!source && sameAttempt && String(stored[col.Flags - 1]).indexOf(QUIZ_FROM_BACKUP) >= 0) {
            replaceRow = i + 2;
            flags.push("REPLACED A RECORDED BACKUP");
          }
        }
      }
      if (replaceRow) stored = null;
    }
    if (!stored) {
      const s = graded.stats;
      const rec = {
        Timestamp: new Date(now), Name: String(student.Name || "").trim(), RollNo: sess.r,
        Phone: String(student.Phone || ""), Score: s.score, Questions: qs.length,
        MaxMarks: graded.maxMarks, Percentage: graded.percentage,
        ResponsesJSON: fitCell_(JSON.stringify(graded.responses)),
        ReviewJSON: fitCell_(JSON.stringify(graded.review), JSON.stringify(graded.review.map(r => ({
          id: r.id, yourLetter: r.yourLetter, correctLetter: r.correctLetter, isCorrect: r.isCorrect })))),
        Correct: s.correct, Incorrect: s.incorrect, Skipped: s.skipped,
        Violations: violations, AwaySeconds: toNumberC_(ac.totalAwaySeconds, 0),
        DurationMin: Math.round(took / 6000) / 10,
        Flags: flags.join("; "), AttemptId: sess.a
      };
      const line = [];
      Object.keys(col).forEach(h => { line[col[h] - 1] = rec[h] === undefined ? "" : safeCell_(rec[h]); });
      for (let i = 0; i < line.length; i++) if (line[i] === undefined) line[i] = "";
      if (replaceRow) sh.getRange(replaceRow, 1, 1, line.length).setValues([line]);
      else sh.appendRow(line);
      SpreadsheetApp.flush();
    } else {
      stored = { row: stored, col: col };
    }
  } finally {
    lock.releaseLock();
  }
  CacheService.getScriptCache().removeAll(["qres_" + sess.q, "qstart_" + sess.q + "_" + sess.r]);

  if (stored) return { status: "submitted", duplicate: true, result: storedResult_(stored, meta, qs.length) };

  const st = graded.stats;
  return {
    status: "submitted",
    result: {
      score: st.score.toFixed(2),
      maxMarks: graded.maxMarks.toFixed(2),
      totalQuestions: qs.length,
      correctCount: st.correct,
      incorrectCount: st.incorrect,
      skippedCount: st.skipped,
      percentage: graded.percentage.toFixed(2),
      review: publicReview_(graded.review, meta)
    }
  };
}

/* ---------- Who started, and answers the server was too busy to grade ----------
   QuizBackup gets one row when a student starts a quiz. Nothing is sent while the quiz is
   running. If a finished quiz arrives while the server is too busy to store it, its answers
   are kept in that row, so they are safe even if the phone never tries again.
   No lock is needed: every attempt writes only its own row. Old rows can be deleted. */
const QUIZ_BACKUP_TAB  = "QuizBackup";
const QUIZ_FROM_BACKUP = "RECORDED FROM BACKUP";
const BACKUP_HEADERS   = ["StartedAt", "QuizId", "RollNo", "Name", "Starts", "AttemptId", "ArrivedAt", "Reached", "Data"];

function quizBackupSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(QUIZ_BACKUP_TAB);
  if (sh) return sh;
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    sh = ss.getSheetByName(QUIZ_BACKUP_TAB);
    if (!sh) {
      sh = ss.insertSheet(QUIZ_BACKUP_TAB);
      sh.appendRow(BACKUP_HEADERS);
      sh.setFrozenRows(1);
      SpreadsheetApp.flush();
    }
  } finally { lock.releaseLock(); }
  return sh;
}

/* data = null at the start of a quiz. Never throws: a failure here must not disturb the quiz. */
function quizKeep_(sess, data) {
  try {
    const sh = quizBackupSheet_(), list = data && Array.isArray(data.responses) ? data.responses : [];
    const tail = data ? [new Date(), list.length,
      fitCell_(JSON.stringify({ responses: list, antiCheat: data.antiCheat || {}, tookMs: toNumberC_(data.tookMs, 0) }))] : ["", "", ""];
    const n = sh.getLastRow() - 1;
    if (data && n > 0) {
      const ids = sh.getRange(2, 6, n, 1).getValues();
      for (let i = n - 1; i >= 0; i--) {
        if (String(ids[i][0]) === sess.a) { sh.getRange(i + 2, 7, 1, 3).setValues([tail]); return; }
      }
    }
    const student = getStudentsData_().find(r => String(r.RollNo || "").trim() === sess.r) || {};
    sh.appendRow([new Date(sess.s), sess.q, sess.r, safeCell_(String(student.Name || "")), sess.n, sess.a].concat(tail));
  } catch (_) {}
}

/* Instructor only: who has submitted, who started but did not, and who never started.
   With record = AttemptId, the kept answers of that attempt are graded and stored. */
function quizWatch_(p) {
  const me = studentFromSession_(p.sessionToken);
  if (!me) return { status: "error", code: "unauthorized", message: "Please refresh the page and log in again." };
  if (!isInstructor_(me)) return { status: "error", message: "Only the instructor can see this." };
  const row = getQuizConfigRow_(p.quizId);
  if (!row) return { status: "error", message: "Quiz not found" };
  const id = String(row.QuizId).trim(), sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(QUIZ_BACKUP_TAB);
  const rows = sh && sh.getLastRow() > 1
    ? sh.getRange(2, 1, sh.getLastRow() - 1, BACKUP_HEADERS.length).getValues().filter(r => String(r[1]).trim() === id) : [];
  const total = (getQuizQuestionData_(id) || []).length;

  if (p.record) {
    const r = rows.find(x => String(x[5]) === String(p.record));
    let kept = null;
    try { kept = JSON.parse(r[8]); } catch (_) {}
    if (!kept) return { status: "error", message: "No saved answers were found for this student." };
    const sess = { r: String(r[2]).trim(), q: id, a: String(r[5]), s: dateMs_(r[0]) || Date.now(), n: Number(r[4]) || 1 };
    const res = quizStore_(sess, kept, QUIZ_FROM_BACKUP + ": " + kept.responses.length + " of " + total + " questions reached");
    if (res.status !== "submitted") return { status: "error", message: res.message || "Could not record. Please try again." };
  }

  const done = quizResults_(id, true), started = {}, all = {};
  getStudentsData_().forEach(s => {
    if (!isInstructor_(s) && courseMatches_(row.Course, getCourses_(s), true)) all[String(s.RollNo).trim()] = String(s.Name || "");
  });
  rows.forEach(r => {
    const roll = String(r[2]).trim(), old = started[roll];
    if (done[roll] || all[roll] === undefined) return;
    const it = { roll: roll, name: all[roll], attempt: String(r[5]), startedAt: r[0], arrivedAt: r[6] || null, canRecord: !!r[8] };
    if (!old || it.canRecord || !old.canRecord) started[roll] = it;    // opened twice: the attempt that has answers
  });
  const rolls = Object.keys(all);
  return {
    status: "success", quizId: id, total: total, enrolled: rolls.length,
    submitted: rolls.filter(r => done[r]).length,
    started: rolls.filter(r => started[r]).map(r => started[r]),
    notStarted: rolls.filter(r => !done[r] && !started[r]).map(r => ({ roll: r, name: all[r] }))
  };
}

/* Pure scoring. A question without a usable answer key is left out of the marks
   (and flagged) instead of being counted wrong for everybody. */
function gradeQuiz_(qs, responses, meta) {
  const letters = ["A", "B", "C", "D"];
  const byId = {};
  (Array.isArray(responses) ? responses : []).forEach(r => { if (r && r.questionId) byId[String(r.questionId)] = r; });

  const stats = { correct: 0, incorrect: 0, skipped: 0, score: 0 };
  const badKeys = [], review = [], clean = [];

  qs.forEach(q => {
    const resp = byId[q.id] || {};
    const raw  = resp.selectedIndex;
    const sel  = (raw === null || raw === undefined || raw === "") ? -1 : Number(raw);
    const att  = Number.isInteger(sel) && sel >= 0 && sel <= 3;
    const mine = att ? letters[sel] : null;
    const isCorrect = (att && q.key) ? mine === q.key : null;

    if (!q.key) badKeys.push(q.id);
    if (!att) stats.skipped++;
    else if (isCorrect === true)  { stats.correct++;   stats.score += meta.correctMarks; }
    else if (isCorrect === false) { stats.incorrect++; stats.score += meta.incorrectMarks; }

    review.push({
      id: q.id, question: q.question,
      yourLetter: mine, yourAnswer: att ? q.options[mine] : "No answer",
      correctLetter: q.key, correctAnswer: q.key ? q.options[q.key] : "",
      isCorrect: isCorrect
    });
    clean.push({
      questionId: q.id, selectedIndex: att ? sel : -1,
      reason: String(resp.reason || "").slice(0, 20),
      timeSpentSeconds: toNumberC_(resp.timeSpentSeconds, 0)
    });
  });

  stats.score = Math.round(stats.score * 100) / 100;
  const maxMarks = Math.round((qs.length - badKeys.length) * meta.correctMarks * 100) / 100;
  const percentage = maxMarks > 0 ? Math.round((stats.score / maxMarks) * 10000) / 100 : 0;
  return { stats: stats, maxMarks: maxMarks, percentage: percentage, review: review, responses: clean, badKeys: badKeys };
}

/* What a student may see: nothing per question when ShowSummary is No,
   no answer key when ShowAnswers is No. */
function publicReview_(review, meta) {
  if (!meta.showSummary) return [];
  return review.map(r => ({
    question: r.question, yourAnswer: r.yourAnswer, isCorrect: r.isCorrect,
    correctAnswer: meta.showAnswers ? r.correctAnswer : "Hidden"
  }));
}

function storedResult_(stored, meta, total) {
  const v = h => stored.col[h] ? stored.row[stored.col[h] - 1] : "";
  let review = [];
  try { review = JSON.parse(v("ReviewJSON")) || []; } catch (_) {}
  if (!review.length || review[0].question === undefined) review = [];
  return {
    score: toNumberC_(v("Score"), 0).toFixed(2),
    maxMarks: toNumberC_(v("MaxMarks"), 0).toFixed(2),
    totalQuestions: total,
    correctCount: toNumberC_(v("Correct"), 0),
    incorrectCount: toNumberC_(v("Incorrect"), 0),
    skippedCount: toNumberC_(v("Skipped"), 0),
    percentage: toNumberC_(v("Percentage"), 0).toFixed(2),
    review: publicReview_(review, meta)
  };
}

/* ============================================================
   QUIZ HELPERS
   ============================================================ */

function quizConfigRows_() {
  return cached_("quizconfig_v2", TTL_QUIZ, () => readTab_(SHEET_QUIZ_CONFIG))
    .filter(q => String(q.QuizId || "").trim() !== "");
}

function getQuizConfigRow_(quizId) {
  const id = String(quizId || "").trim();
  if (!id) return null;
  return quizConfigRows_().find(q => String(q.QuizId).trim() === id) || null;
}

/* CloseDate with no time means "until the end of that day". */
function quizCloseDate_(row) {
  const d = parseDate_(row.CloseDate);
  if (!d) return null;
  return Utilities.formatDate(d, tz_(), "HH:mm") === "00:00" ? new Date(d.getTime() + 86399000) : d;
}

function computeQuizStatus_(row) {
  let status = String(row.Status || "CLOSED").trim().toUpperCase();
  if (status === "OPEN") {
    const now = new Date(), open = parseDate_(row.OpenDate), close = quizCloseDate_(row);
    if (close && now > close) status = "EXPIRED";
    if (open  && now < open)  status = "UPCOMING";
  }
  return status;
}

function quizStartState_(row) {
  const status = computeQuizStatus_(row);
  if (status === "UPCOMING") return "upcoming";
  if (status === "EXPIRED")  return "expired";
  if (status !== "OPEN")     return "closed";
  return "ok";
}

/* Blank = default. NegativeMarks may be typed as 1 or -1; both subtract. */
function quizMarks_(row) {
  const blank = v => v === "" || v === null || v === undefined;
  return {
    correct:   blank(row.CorrectMarks)  ? 4  : toNumberC_(row.CorrectMarks, 4),
    incorrect: blank(row.NegativeMarks) ? -1 : (-Math.abs(toNumberC_(row.NegativeMarks, -1)) || 0)
  };
}

function buildQuizMeta_(row) {
  const marks = quizMarks_(row), close = quizCloseDate_(row);
  return {
    quizId:       String(row.QuizId   || "").trim(),
    quizName:     String(row.QuizName || "Quiz").trim(),
    course:       String(row.Course   || "").trim(),
    status:       computeQuizStatus_(row),
    dueDate:      close ? close.toISOString() : "",
    instructions: String(row.Instructions || "").trim(),
    correctMarks:   marks.correct,
    incorrectMarks: marks.incorrect,
    showAnswers:           isYesC_(row.ShowAnswers),
    showSummary:           (row.ShowSummary === undefined || row.ShowSummary === "") ? true : isYesC_(row.ShowSummary),
    showInstantFeedback:   isYesC_(row.ShowInstantFeedback),
    allowMultipleAttempts: isYesC_(row.AllowMultiple),
    shuffleQuestions:      isYesC_(row.ShuffleQuestions),
    shuffleOptions:        isYesC_(row.ShuffleOptions),
    laterPercent:          quizLaterPercent_(row.SaveForLater),
    needsClassPassword:    String(row.ClassPassword == null ? "" : row.ClassPassword).trim() !== ""
  };
}

/* QuizConfig column SaveForLater: the share of questions a student may put off to the end.
   Blank or Yes = 15; No or 0 = off; otherwise a percentage such as 10 or 10%. */
function quizLaterPercent_(v) {
  const t = String(v == null ? "" : v).trim();
  if (t === "" || /^(yes|y|true)$/i.test(t)) return 15;
  const n = parseFloat(t);
  if (isNaN(n) || n <= 0) return 0;
  return Math.min(100, n < 1 && !/%/.test(t) ? n * 100 : n);     // a cell formatted as 15% holds 0.15
}

/* Q_<QuizId>: Question | A | B | C | D | Answer | Time(s). Returns null if the tab is missing.
   Display values are used so an option such as 1/2 or 0.50 appears exactly as in the sheet. */
function getQuizQuestionData_(quizId) {
  return cached_("quizq_v2_" + quizId, TTL_QUIZ, () => {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Q_" + quizId);
    if (!sheet) return null;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];
    return sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues()
      .filter(r => r[0].trim() !== "")
      .map((r, i) => {
        const options = { A: r[1], B: r[2], C: r[3], D: r[4] };
        const t = Number(r[6]);
        return { id: "Q" + (i + 1), question: r[0], options: options, key: answerKey_(r[5], options), time: t > 0 ? t : 15 };
      });
  });
}

/* Answer column: a letter (B, b, "B)", "(B)", "Option B") or the exact text of one option. */
function answerKey_(value, options) {
  const v = String(value || "").trim();
  if (!v) return "";
  const m = v.match(/^(?:option\s*)?\(?([A-D])[).]?$/i);
  if (m && String(options[m[1].toUpperCase()]).trim() !== "") return m[1].toUpperCase();
  const hits = ["A", "B", "C", "D"].filter(k => String(options[k]).trim().toLowerCase() === v.toLowerCase());
  return hits.length === 1 ? hits[0] : "";
}

const RESP_HEADERS = ["Timestamp", "Name", "RollNo", "Phone", "Score", "Questions", "MaxMarks", "Percentage",
  "ResponsesJSON", "ReviewJSON", "Correct", "Incorrect", "Skipped", "Violations", "AwaySeconds", "DurationMin", "Flags", "AttemptId"];

function getOrCreateResponsesSheet_(quizId) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName("Resp_" + quizId);
  if (!sh) {
    sh = ss.insertSheet("Resp_" + quizId);
    sh.appendRow(RESP_HEADERS);
    sh.setFrozenRows(1);
    return sh;
  }
  const have = headerIndex_(sh);
  const missing = RESP_HEADERS.filter(h => !have[h]);
  if (missing.length) {
    const from = sh.getLastColumn() + 1;
    const need = from + missing.length - 1 - sh.getMaxColumns();
    if (need > 0) sh.insertColumnsAfter(sh.getMaxColumns(), need);
    sh.getRange(1, from, 1, missing.length).setValues([missing]);
  }
  return sh;
}

/* { header: 1-based column } */
function headerIndex_(sh) {
  const out = {}, n = sh.getLastColumn();
  if (n < 1) return out;
  sh.getRange(1, 1, 1, n).getValues()[0].forEach((h, i) => {
    const k = String(h).trim();
    if (k && !out[k]) out[k] = i + 1;
  });
  return out;
}

/* { roll: { score, max, pct } } for one quiz, latest attempt last. */
function quizResults_(quizId, fresh) {
  const read = () => {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Resp_" + quizId);
    const out = {};
    if (!sh || sh.getLastRow() < 2) return out;
    sh.getRange(2, 3, sh.getLastRow() - 1, 6).getValues().forEach(r => {   // C=RollNo … H=Percentage
      const roll = String(r[0]).trim();
      if (roll) out[roll] = { score: r[2], max: r[4], pct: Number(r[5]) || 0 };
    });
    return out;
  };
  return fresh ? read() : cached_("qres_" + quizId, TTL_QUIZ, read);
}

/* Signed attempt token: "<payload>.<HMAC>" */
function quizSecret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty("QUIZ_SECRET");
  if (!s) {
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      s = props.getProperty("QUIZ_SECRET");
      if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); props.setProperty("QUIZ_SECRET", s); }
    } finally { lock.releaseLock(); }
  }
  return s;
}

function quizSig_(body) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(body, quizSecret_())).replace(/=+$/, "");
}

function signQuizToken_(obj) {
  const body = Utilities.base64EncodeWebSafe(JSON.stringify(obj), Utilities.Charset.UTF_8).replace(/=+$/, "");
  return body + "." + quizSig_(body);
}

function readQuizToken_(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || quizSig_(parts[0]) !== parts[1]) return null;
  try {
    const obj = JSON.parse(b64urlToString_(parts[0]));
    return (Date.now() - obj.s > QUIZ_TOKEN_MAX_AGE_MS) ? null : obj;
  } catch (_) { return null; }
}

function isYesC_(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  return s === "yes" || s === "true" || s === "1" || s === "y";
}

function toNumberC_(v, fb) { const n = Number(v); return isNaN(n) ? fb : n; }

/* ============================================================
   GOOGLE LOGIN
   ============================================================ */

function googleLogin_(token) {
  const idToken = String(token || "").trim();
  if (!idToken) return { status: "error", message: "Token missing" };

  let email;
  try {
    email = verifyGoogleToken_(idToken);
  } catch (err) {
    return { status: "error", message: "Google sign-in could not be verified: " + errText_(err) };
  }

  const student = getStudentsData_().find(row =>
    String(row.GoogleEmail || "").trim().toLowerCase() === email
  );
  if (!student) {
    return { status: "error", message: "This Google account is not registered. Contact your instructor." };
  }
  if (!getCourses_(student).length) return { status: "error", message: "No course assigned" };

  const sessionToken = Utilities.getUuid();
  gsPutSession_(sessionToken, student.RollNo);
  logStudentLogin_(student.RollNo, student.Name, "SUCCESS-GOOGLE", "Google Login");

  /* The dashboard is sent along so the student does not wait for a second request. */
  const dash = buildDashboard_(student);
  return { status: "success", sessionToken: sessionToken, student: dash.student, dashboard: dash };
}

/* Checks the token's RS256 signature against Google's public keys, then its claims.
   Without the signature check anyone could write a token with someone else's email. */
function verifyGoogleToken_(idToken) {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("invalid token");
  const header  = JSON.parse(b64urlToString_(parts[0]));
  const payload = JSON.parse(b64urlToString_(parts[1]));
  if (header.alg !== "RS256") throw new Error("invalid token type");

  const key = googleKey_(header.kid);
  if (!key) throw new Error("unknown signing key");

  const hash   = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, parts[0] + "." + parts[1], Utilities.Charset.UTF_8));
  const nHex   = bytesToHex_(b64urlToBytes_(key.n)).replace(/^(00)+/, "");
  const n      = BigInt("0x" + nHex);
  const signed = modPow_(BigInt("0x" + bytesToHex_(b64urlToBytes_(parts[2]))), BigInt("0x" + bytesToHex_(b64urlToBytes_(key.e))), n);
  const tail   = "003031300d060960864801650304020105000420" + hash;            // PKCS#1 v1.5, SHA-256
  const expect = "0001" + "f".repeat(nHex.length - 4 - tail.length) + tail;
  if (signed.toString(16).padStart(nHex.length, "0") !== expect) throw new Error("signature mismatch");

  if (["accounts.google.com", "https://accounts.google.com"].indexOf(payload.iss) < 0) throw new Error("invalid issuer");
  if (payload.aud !== GOOGLE_CLIENT_ID) throw new Error("invalid audience");
  if (!(payload.exp >= Math.floor(Date.now() / 1000))) throw new Error("sign-in expired, try again");
  const email = String(payload.email || "").trim().toLowerCase();
  if (!email || payload.email_verified === false) throw new Error("no verified email");
  return email;
}

function googleKey_(kid) {
  const cache = CacheService.getScriptCache();
  const find  = keys => (keys || []).filter(k => k.kid === kid)[0] || null;
  let keys = null;
  try { keys = JSON.parse(cache.get("google_keys") || "null"); } catch (_) {}
  const hit = find(keys);
  if (hit) return hit;
  keys = JSON.parse(UrlFetchApp.fetch("https://www.googleapis.com/oauth2/v3/certs").getContentText()).keys;
  cache.put("google_keys", JSON.stringify(keys.map(k => ({ kid: k.kid, n: k.n, e: k.e }))), 21600);
  return find(keys);
}

function modPow_(base, exp, mod) {
  const ZERO = BigInt(0), ONE = BigInt(1), TWO = BigInt(2);
  let result = ONE, b = base % mod, e = exp;
  while (e > ZERO) {
    if (e % TWO === ONE) result = (result * b) % mod;
    b = (b * b) % mod;
    e = e / TWO;
  }
  return result;
}

function b64urlToBytes_(s) {
  let t = String(s);
  while (t.length % 4) t += "=";
  return Utilities.base64DecodeWebSafe(t);
}
function b64urlToString_(s) { return Utilities.newBlob(b64urlToBytes_(s)).getDataAsString("UTF-8"); }
function bytesToHex_(bytes) { return bytes.map(b => ("0" + (b & 255).toString(16)).slice(-2)).join(""); }

/* =========================
   PERSISTENT LOGIN SESSIONS  (Tokens sheet)
========================= */

function gsTokensSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(TOKENS_TAB);
  if (!sh) {
    sh = ss.insertSheet(TOKENS_TAB);
    sh.appendRow(["Token", "RollNo", "ExpiresAt"]);
  }
  return sh;
}

function gsPutSession_(token, roll) {
  CacheService.getScriptCache().put("gsession_" + token, String(roll).trim(), GSESSION_CACHE_TTL_SEC);
  const sh = gsTokensSheet_();
  sh.appendRow([token, String(roll).trim(), new Date(Date.now() + GSESSION_DAYS * 86400 * 1000)]);
  gsPruneExpired_(sh);
}

/* Row number of a token (works whether or not the tab has a header row), or 0. */
function gsFindToken_(sh, token) {
  if (sh.getLastRow() < 1) return 0;
  const col = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (let i = col.length - 1; i >= 0; i--) if (String(col[i][0]).trim() === token) return i + 1;
  return 0;
}

/* Resolve a token to a RollNo: cache first, then the sheet. Null if unknown or expired. */
function gsResolveToken_(token) {
  token = String(token || "").trim();
  if (token.length < 30) return null;

  const cache  = CacheService.getScriptCache();
  const cached = cache.get("gsession_" + token);
  if (cached) return String(cached).trim();

  const sh  = gsTokensSheet_();
  const row = gsFindToken_(sh, token);
  if (!row) return null;
  const v   = sh.getRange(row, 2, 1, 2).getValues()[0];
  const exp = v[1] ? new Date(v[1]).getTime() : 0;
  if (exp && exp < Date.now()) return null;
  const roll = String(v[0]).trim();
  cache.put("gsession_" + token, roll, GSESSION_CACHE_TTL_SEC);
  return roll;
}

/* Once a day, remove expired rows. New rows are always added at the bottom, so the
   expired ones are together at the top and can go in one call. */
function gsPruneExpired_(sh) {
  const cache = CacheService.getScriptCache();
  if (cache.get("tokens_pruned")) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(500)) return;
  try {
    cache.put("tokens_pruned", "1", 21600);
    if (sh.getLastRow() < 2) return;
    const data  = sh.getRange(1, 1, sh.getLastRow(), 3).getValues();
    const first = String(data[0][0]).trim().toLowerCase() === "token" ? 1 : 0;
    let n = 0;
    while (first + n < data.length) {
      const exp = data[first + n][2] ? new Date(data[first + n][2]).getTime() : 0;
      if (!exp || exp >= Date.now()) break;
      n++;
    }
    if (n) sh.deleteRows(first + 1, n);
  } finally { lock.releaseLock(); }
}

function logout_(token) {
  token = String(token || "").trim();
  if (token.length < 30) return { status: "success" };
  CacheService.getScriptCache().remove("gsession_" + token);
  const lock = LockService.getScriptLock();
  if (lock.tryLock(5000)) {
    try {
      const sh = gsTokensSheet_(), row = gsFindToken_(sh, token);
      if (row) sh.getRange(row, 1).setValue("logged out");
      SpreadsheetApp.flush();
    } finally { lock.releaseLock(); }
  }
  return { status: "success" };
}

/* The Students row for a login session, or null. */
function studentFromSession_(token) {
  const roll = gsResolveToken_(token);
  if (!roll) return null;
  return getStudentsData_().find(r => String(r.RollNo || "").trim() === roll) || null;
}

/* =========================
   LOGIN LOGS
========================= */

function logStudentLogin_(roll, name, status, remarks) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_LOGIN_LOGS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_LOGIN_LOGS);
    sheet.appendRow(["Timestamp","RollNo","Name","Login Status","Browser","Device","Device ID","IP Address","Latitude","Longitude","Accuracy","Remarks"]);
  }
  sheet.appendRow([new Date(), roll || "", name || "", status || "", "", "", "", "", "", "", "", remarks || ""]);
}

/* =========================
   DASHBOARD
========================= */

/* Messages tab: Timestamp | RollNo | Name | Message | Reply | RepliedAt.
   You can reply from the portal (log in with a Students row whose Course is
   "Instructor") or by typing in the Reply column. The student sees it either way. */
const MSG_HEADERS = ["Timestamp", "RollNo", "Name", "Message", "Reply", "RepliedAt"];

function messagesSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName("Messages") || ss.insertSheet("Messages");
  const first = sh.getLastRow() ? sh.getRange(1, 1, 1, 6).getValues()[0] : null;
  if (first && String(first[0]).trim() === "Timestamp" && first[4] !== "" && first[5] !== "") return sh;

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const top = sh.getLastRow() ? String(sh.getRange(1, 1).getValue()).trim() : null;
    if (top !== null && top !== "Timestamp") sh.insertRowBefore(1);   // older messages without headings are kept
    sh.getRange(1, 1, 1, 6).setValues([MSG_HEADERS]);
    sh.setFrozenRows(1);
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  return sh;
}

/* A message is identified by its time (to the second) and roll number, so sorting or
   deleting rows in the sheet cannot send a reply to the wrong student. */
function messageId_(when, roll) {
  const d = parseDate_(when);
  return (d ? Math.floor(d.getTime() / 1000) : 0) + "_" + String(roll).trim();
}

function allMessages_() {
  return cached_("msgs_v1", 60, () => {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Messages");
    if (!sh || !sh.getLastRow()) return [];
    return sh.getRange(1, 1, sh.getLastRow(), 6).getValues()
      .filter(r => parseDate_(r[0]) && String(r[1]).trim())
      .map(r => ({ id: messageId_(r[0], r[1]), at: r[0], roll: String(r[1]).trim(), name: String(r[2]),
                   text: String(r[3]), reply: String(r[4]).trim(), repliedAt: r[5] }));
  });
}

function isInstructor_(student) { return /^instructor$/i.test(String(student.Course || "").trim()); }

/* What a student sees: only their own messages, newest first. */
function myMessages_(roll) {
  return allMessages_().filter(m => m.roll === roll).slice(-20).reverse()
    .map(m => ({ at: m.at, text: m.text, reply: m.reply, repliedAt: m.repliedAt }));
}

/* What the instructor sees: everything unanswered, then the latest answered ones. */
function inbox_() {
  const courses = {};
  getStudentsData_().forEach(s => { courses[String(s.RollNo).trim()] = getCourses_(s).join(", "); });
  const all  = allMessages_().map(m => Object.assign({ courses: courses[m.roll] || "" }, m)).reverse();
  return all.filter(m => !m.reply).slice(0, 200).concat(all.filter(m => m.reply).slice(0, 50));
}

/* The sender is taken from the login session, never from the request. */
function submitMessage_(p) {
  const student = studentFromSession_(p.sessionToken);
  if (!student) return { status: "error", message: "Please refresh the page and log in again." };
  const text = String(p.message || "").trim().slice(0, 2000);
  if (!text) return { status: "error", message: "Please write a message first." };

  /* A repeat of the same text within 2 minutes is a retry, not a second message. */
  const cache = CacheService.getScriptCache();
  const key = "msg_" + bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, student.RollNo + "|" + text, Utilities.Charset.UTF_8)).slice(0, 40);
  if (!cache.get(key)) {
    messagesSheet_().appendRow([new Date(), student.RollNo, safeCell_(student.Name || ""), safeCell_(text), "", ""]);
    cache.put(key, "1", 120);
    cache.remove("msgs_v1");
  }
  return { status: "success", messages: myMessages_(String(student.RollNo).trim()) };
}

/* Instructor only. Sending again replaces the earlier reply. */
function replyMessage_(p) {
  const me = studentFromSession_(p.sessionToken);
  if (!me) return { status: "error", message: "Please refresh the page and log in again." };
  if (!isInstructor_(me)) return { status: "error", message: "Only the instructor can reply." };
  const id = String(p.id || ""), text = String(p.reply || "").trim().slice(0, 4000);
  if (!text) return { status: "error", message: "Please write a reply first." };

  const sh = messagesSheet_(), lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { status: "error", message: "The sheet is busy. Please try again." };
  try {
    const rows = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
    const i = rows.findIndex(r => parseDate_(r[0]) && messageId_(r[0], r[1]) === id);
    if (i < 0) return { status: "error", message: "This message is no longer in the sheet." };
    sh.getRange(i + 1, 5, 1, 2).setValues([[safeCell_(text), new Date()]]);
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  CacheService.getScriptCache().remove("msgs_v1");
  return { status: "success", inbox: inbox_() };
}

function dashboard_(sessionToken) {
  const student = studentFromSession_(sessionToken);
  if (!student) return { status: "error", code: "unauthorized", message: "Session expired. Please log in again." };
  if (!getCourses_(student).length) return { status: "error", message: "No course assigned" };
  return buildDashboard_(student);
}

function buildDashboard_(student) {
  const roll    = String(student.RollNo).trim();
  const courses = getCourses_(student);
  const isMine  = r => String(r.RollNo || "").trim() === roll && courseMatches_(r.Course, courses, false);
  const isLive  = r => isYesC_(r.Live) && courseMatches_(r.Course, courses, false);
  const newest  = (a, b) => dateMs_(b.Date) - dateMs_(a.Date);

  // Attendance: Config "attendance_open" = comma list of open courses.
  const openCourses = attOpenCourses_().filter(c => courseMatches_(c, courses, false));
  const agg   = attAggregate_();
  const marked = {}, rejected = {}, summary = {}, names = {}, open = [];
  courses.forEach(c => {
    const mark = attTodayMark_(agg, c, roll);
    if (openCourses.some(o => normCourse_(o) === normCourse_(c))) {
      open.push(c);
      marked[c]   = !!mark;
      rejected[c] = mark === "R";
    }
    const s = attSummary_(agg, c, roll, mark);
    if (s.total > 0 || s.days.length) summary[c] = s;
    const nm = attGetConfig_(c + "_name");       // optional Config key, e.g. CE311_name
    if (nm) names[c] = nm;
  });

  return {
    status: "success",
    student: { RollNo: student.RollNo, Name: student.Name, Phone: student.Phone || "NA", Courses: courses },
    courseNames:           names,
    attendanceOpenCourses: open,
    attendanceMarked:      marked,
    attendanceRejected:    rejected,
    attendanceSummary:     summary,
    marks:         getSheetData_(SHEET_MARKS).filter(isMine),
    attendance:    getSheetData_(SHEET_ATTENDANCE).filter(isMine),
    notes:         getSheetData_(SHEET_NOTES).filter(isLive),
    quizzes:       getQuizList_(courses, roll),
    messages:      myMessages_(roll),
    inbox:         isInstructor_(student) ? inbox_() : undefined,
    instructor:    isInstructor_(student) || undefined,
    announcements: getSheetData_(SHEET_ANNOUNCEMENTS).filter(isLive).sort(newest)
  };
}

/* =========================
   QUIZ CONFIG → DASHBOARD LIST
========================= */

function getQuizList_(courses, roll) {
  const fmt = d => d ? Utilities.formatDate(d, tz_(), "d MMM yyyy, h:mm a") : "";
  return quizConfigRows_()
    .filter(q => courseMatches_(q.Course, courses, true))
    .map(q => {
      const id = String(q.QuizId).trim(), marks = quizMarks_(q), meta = buildQuizMeta_(q);
      const done = quizResults_(id)[roll];
      return {
        QuizId:        id,
        QuizName:      meta.quizName,
        Course:        meta.course,
        URL:           String(q.URL || "").trim(),
        Status:        meta.status,
        OpenDate:      fmt(parseDate_(q.OpenDate)),
        CloseDate:     fmt(quizCloseDate_(q)),
        CloseAt:       meta.dueDate,
        CorrectMarks:  marks.correct,
        NegativeMarks: marks.incorrect,
        NeedsPassword: meta.needsClassPassword,
        AllowMultiple: meta.allowMultipleAttempts,
        Attempted:     !!done,
        Score:         done ? done.score : null,
        MaxMarks:      done ? done.max : null
      };
    });
}

/* =========================
   SHARED HELPERS
========================= */

function errText_(err) { return String(err && err.message ? err.message : err); }

function tz_() { return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(); }
function todayStr_() { return Utilities.formatDate(new Date(), tz_(), "yyyy-MM-dd"); }

/* Accepts a sheet date, a cached ISO string, or a date typed as text
   (2026-01-15 10:00, 25/12/2026 5:30 pm). Null if empty or unreadable. */
function parseDate_(v) {
  if (v === "" || v === null || v === undefined) return null;
  if (Object.prototype.toString.call(v) === "[object Date]") return isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  if (/^\d{4}-\d\d-\d\dT/.test(s)) { const d = new Date(s); return isNaN(d.getTime()) ? null : d; }

  let y, mo, d, rest, m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; rest = m[4]; }
  else {
    m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(.*)$/);
    if (!m) { const x = new Date(s); return isNaN(x.getTime()) ? null : x; }
    y = +m[3]; rest = m[4];
    if (+m[1] > 12) { d = +m[1]; mo = +m[2]; }   // 25/12/2026 can only be day first
    else            { mo = +m[1]; d = +m[2]; }   // same reading as the sheet's own locale (US)
  }
  let h = 0, mi = 0;
  const t = rest.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?/i);
  if (t) {
    h = +t[1]; mi = +t[2];
    if (t[3]) h = (h % 12) + (/pm/i.test(t[3]) ? 12 : 0);
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const p = n => ("0" + n).slice(-2);
  return Utilities.parseDate(y + "-" + p(mo) + "-" + p(d) + " " + p(h) + ":" + p(mi), tz_(), "yyyy-MM-dd HH:mm");
}
function dateMs_(v) { const d = parseDate_(v); return d ? d.getTime() : 0; }

/* A value that starts like a formula is stored as plain text, so nothing a student
   sends can run as a formula in the sheet. */
function safeCell_(v) {
  return (typeof v === "string" && /^[=+\-@\t\r]/.test(v)) ? "'" + v : v;
}

/* A sheet cell holds at most 50,000 characters. */
function fitCell_(json, shorter) {
  if (json.length < 49000) return json;
  return (shorter && shorter.length < 49000) ? shorter : "";
}

function normCourse_(c) { return String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }

/* "ALL" matches everyone. A blank course matches only when blankIsAll is true (quizzes). */
function courseMatches_(course, courses, blankIsAll) {
  const c = normCourse_(course);
  if (!c) return !!blankIsAll;
  return c === "ALL" || courses.some(x => normCourse_(x) === c);
}

/* Cache any JSON value, compressed and split, so large tabs still fit
   (a single cache entry is limited to 100 KB). */
function cached_(key, ttl, load) {
  const cache = CacheService.getScriptCache();
  try {
    const head = cache.get(key);
    if (head) {
      const n = Number(head.slice(0, head.indexOf("|")));
      let body = head.slice(head.indexOf("|") + 1);
      if (n > 1) {
        const keys = [];
        for (let i = 1; i < n; i++) keys.push(key + "#" + i);
        const rest = cache.getAll(keys);
        keys.forEach(k => { if (!rest[k]) throw new Error("part missing"); body += rest[k]; });
      }
      const blob = Utilities.newBlob(Utilities.base64Decode(body), "application/x-gzip");
      return JSON.parse(Utilities.ungzip(blob).getDataAsString("UTF-8"));
    }
  } catch (_) {}
  const value = load();
  if (value === null || value === undefined) return value;
  const json = JSON.stringify(value);
  try {
    const body = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(json, "text/plain")).getBytes());
    const SIZE = 90000, n = Math.max(1, Math.ceil(body.length / SIZE)), all = {};
    for (let i = 0; i < n; i++) all[i ? key + "#" + i : key] = (i ? "" : n + "|") + body.slice(i * SIZE, (i + 1) * SIZE);
    cache.putAll(all, ttl);
  } catch (_) {}
  return JSON.parse(json);     // same shape (dates as ISO text) whether cached or not
}

function readTab_(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  return sheet ? convertToObjects_(sheet.getDataRange().getValues()) : [];
}

/* Students, without the Password column (nothing in the portal needs it). */
function getStudentsData_() {
  return cached_("students_v3", TTL_STUDENTS, () => readTab_(STUDENT_TAB)
    .filter(r => String(r.RollNo || "").trim() !== "")
    .map(r => { delete r.Password; return r; }));
}

function getSheetData_(name) {
  return cached_("tab_v3_" + name, TTL_CONTENT, () => readTab_(name));
}

/* Rows as objects keyed by header; blank rows and unnamed columns are skipped. */
function convertToObjects_(values) {
  const headers = (values[0] || []).map(h => String(h).trim());
  return values.slice(1)
    .filter(row => row.some(v => v !== "" && v !== null))
    .map(row => {
      const obj = {};
      headers.forEach((h, i) => { if (h) obj[h] = row[i]; });
      return obj;
    });
}

function getCourses_(student) {
  const multi  = String(student.Courses || "").trim();
  const single = String(student.Course  || "").trim();
  if (multi)  return multi.split(",").map(c => c.trim()).filter(Boolean);
  if (single) return [single];
  return [];
}

function jsonOutput(obj, callback) {
  const json = JSON.stringify(obj);
  if (callback && /^[A-Za-z_$][\w$]*$/.test(callback)) {
    return ContentService.createTextOutput(callback + "(" + json + ")")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

/* ============================================================
   SHEET MENU + SETUP CHECK (for the instructor)
   ============================================================ */

function onOpen() {
  SpreadsheetApp.getUi().createMenu("Classroom Portal")
    .addItem("Check portal and quizzes", "setupPortal")
    .addItem("New quiz…", "newQuiz")
    .addItem("Refresh portal data now", "clearPortalCache")
    .addToUi();
}

/* Editing a tab by hand makes the portal show the change straight away. */
function onEdit(e) {
  try {
    const sh = e.range.getSheet(), name = sh.getName();
    if (name === "Messages") stampReplies_(sh, e.range);
    clearTabCache_(name);
  } catch (_) {}
}

/* A reply typed in the Messages tab gets its RepliedAt time by itself. */
function stampReplies_(sh, range) {
  if (range.getColumn() > 5 || range.getLastColumn() < 5) return;
  for (let r = Math.max(2, range.getRow()); r <= Math.min(range.getLastRow(), sh.getLastRow()); r++) {
    sh.getRange(r, 6).setValue(String(sh.getRange(r, 5).getValue()).trim() ? new Date() : "");
  }
}

function clearTabCache_(name) {
  const keys = ["tab_v3_" + name];
  if (name === STUDENT_TAB)       keys.push("students_v3", "att_students_v1");
  if (name === "Config")          keys.push("att_config_v1");
  if (name === SHEET_QUIZ_CONFIG) keys.push("quizconfig_v2");
  if (name === "Messages")        keys.push("msgs_v1");
  if (name === "AttendanceLogs")  keys.push("att_agg_v3", "att_cols_v1");
  if (name.indexOf("Q_") === 0)    keys.push("quizq_v2_" + name.slice(2));
  if (name.indexOf("Resp_") === 0) keys.push("qres_" + name.slice(5));
  CacheService.getScriptCache().removeAll(keys);
}

function clearPortalCache() {
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(s => clearTabCache_(s.getName()));
}

/* Checks the sheet; the only thing it writes is the headings of the Messages tab. Also triggers the permission prompt the first time it runs. */
function setupPortal() {
  clearPortalCache();
  const out = portalProblems_();
  const text = out.length ? "Please look at:\n\n• " + out.join("\n• ") : "Everything looks fine.";
  Logger.log(text);
  try { SpreadsheetApp.getUi().alert("Classroom Portal check", text, SpreadsheetApp.getUi().ButtonSet.OK); } catch (_) {}
  return text;
}

function portalProblems_() {
  const out = [], ss = SpreadsheetApp.getActiveSpreadsheet();
  try { UrlFetchApp.fetch("https://www.googleapis.com/oauth2/v3/certs"); }
  catch (e) { out.push("Google login cannot be verified yet: " + errText_(e)); }
  quizSecret_();
  messagesSheet_();      // adds the headings, including Reply, if they are missing

  [STUDENT_TAB, SHEET_MARKS, SHEET_ATTENDANCE, SHEET_NOTES, SHEET_ANNOUNCEMENTS, SHEET_QUIZ_CONFIG, "Config"]
    .forEach(n => { if (!ss.getSheetByName(n)) out.push('Tab "' + n + '" is missing.'); });

  const emails = {}, rolls = {};
  getStudentsData_().forEach(s => {
    const roll = String(s.RollNo).trim(), mail = String(s.GoogleEmail || "").trim().toLowerCase();
    if (!mail) out.push(roll + " has no GoogleEmail and cannot log in.");
    else if (emails[mail]) out.push(mail + " is on two rows (" + emails[mail] + ", " + roll + ").");
    else emails[mail] = roll;
    if (rolls[roll]) out.push("RollNo " + roll + " appears twice.");
    rolls[roll] = true;
    if (!getCourses_(s).length) out.push(roll + " has no course.");
  });

  const seen = {};
  quizConfigRows_().forEach(q => {
    const id = String(q.QuizId).trim(), say = t => out.push("Quiz " + id + ": " + t);
    if (seen[id]) say("appears twice in QuizConfig; only the first row is used.");
    seen[id] = true;
    ["OpenDate", "CloseDate"].forEach(h => {
      if (String(q[h] || "").trim() && !parseDate_(q[h])) say(h + ' "' + q[h] + '" is not a date.');
    });
    const qs = getQuizQuestionData_(id);
    if (!qs)        return say('the tab "Q_' + id + '" is missing.');
    if (!qs.length) return say("no questions yet.");
    qs.forEach(x => {
      if (!x.key) say(x.id + " has no valid answer key (use A, B, C or D). It would be left out of the marks.");
      if (["A", "B", "C", "D"].filter(k => String(x.options[k]).trim()).length < 2) say(x.id + " has fewer than two options.");
    });
  });
  return out;
}

/* Creates Q_<id> with its headings and a CLOSED row in QuizConfig. */
function newQuiz() {
  const ui = SpreadsheetApp.getUi(), ss = SpreadsheetApp.getActiveSpreadsheet();
  const ask = t => { const r = ui.prompt("New quiz", t, ui.ButtonSet.OK_CANCEL); return r.getSelectedButton() === ui.Button.OK ? r.getResponseText().trim() : null; };
  const id = ask("Short quiz ID, letters and numbers only (example: CE311Q1)");
  if (id === null) return;
  if (!/^\w{1,40}$/.test(id))                              return ui.alert("Use only letters, numbers and _ in the ID.");
  if (getQuizConfigRow_(id) || ss.getSheetByName("Q_" + id)) return ui.alert("A quiz with this ID already exists.");
  const name   = ask("Quiz title shown to students");           if (name === null) return;
  const course = ask("Course code (example: CE311, or ALL)");   if (course === null) return;

  const cfg = ss.getSheetByName(SHEET_QUIZ_CONFIG), col = headerIndex_(cfg), line = [];
  const vals = { QuizId: id, QuizName: name, Course: course, Status: "CLOSED", CorrectMarks: 4, NegativeMarks: -1,
                 ShowAnswers: "No", ShowSummary: "Yes", AllowMultiple: "No", ShuffleQuestions: "Yes", ShuffleOptions: "Yes", SaveForLater: 15 };
  for (let i = 0; i < cfg.getLastColumn(); i++) line.push("");
  Object.keys(vals).forEach(h => { if (col[h]) line[col[h] - 1] = safeCell_(vals[h]); });
  cfg.appendRow(line);

  const sh = ss.insertSheet("Q_" + id);
  sh.getRange(1, 1, 1, 7).setValues([["Question", "A", "B", "C", "D", "Answer", "Time"]]).setFontWeight("bold");
  sh.getRange("B:F").setNumberFormat("@");       // keep options such as 1/2 as typed
  sh.setFrozenRows(1);
  clearTabCache_(SHEET_QUIZ_CONFIG);
  ui.alert('Add the questions to "Q_' + id + '" (Answer = A, B, C or D; Time in seconds), then set Status to OPEN in QuizConfig.');
}

/* ============================================================
   ATTENDANCE — QR GENERATION & MARKING
   AttendanceLogs tab columns:
     A=DateTime  B=StudentID  C=SessionID  D=Token
     E=Timestamp F=ScanLatency G=DeviceID  H=Name
     I=Latitude  J=Longitude
   ============================================================ */

function attGenerateQR_(params) {
  /* Admin password is verified HERE, server-side. It is never sent to a client. */
  const required = String(attGetConfig_("admin_pass") || "").trim();
  const supplied = String(params.admin_pass || "").trim();
  if (!required || supplied !== required) return { status: "bad_admin_pass" };

  const session_id   = String(params.session_id || "1").trim();
  const secret       = attGetConfig_("secret_key");
  const timestampSec = Math.floor(Date.now() / 1000);
  const token        = Math.random().toString(36).substring(2, 10);
  const fullSig      = attSignature_(session_id, timestampSec, token, secret);
  const shortSig     = fullSig.substring(0, 16);
  const qrString     = [session_id, timestampSec, token, shortSig].join("|");

  CacheService.getScriptCache().put(
    "qr_token_" + token,
    JSON.stringify({ session_id, timestamp: timestampSec, signature: shortSig }),
    ATT_QR_CACHE_TTL_SEC
  );

  return {
    status:       "success",
    qr_payload:   qrString,
    server_time:  Date.now(),
    validity_sec: attQrValiditySec_(),
    grace_sec:    attQrGraceSec_()
  };
}

function attMarkAttendance_(data) {
  try {
    const student_id = String(data.student_id    || "").trim();
    const session_id = String(data.session_id    || "").trim();
    const token      = String(data.token         || "").trim();
    const signature  = String(data.signature     || "").trim();
    const device_id  = String(data.device_id     || "").trim();
    const lat        = String(data.lat           || "").trim();
    const lon        = String(data.lon           || "").trim();
    const t_gen      = Number(data.timestamp     || 0);
    const t_now      = Math.floor(Date.now() / 1000);
    const qrAge      = t_now - t_gen;

    if (!session_id || !token || !t_gen || !signature || !device_id)
      return { status: "error", message: "Incomplete parameters" };

    if (qrAge < 0)                                  return { status: "invalid_time" };
    if (qrAge > (attQrValiditySec_() + attQrGraceSec_())) return { status: "qr_stale" };
    if (qrAge > 600)                                return { status: "expired" };

    const secret      = attGetConfig_("secret_key");
    const expectedSig = attSignature_(session_id, t_gen, token, secret).substring(0, 16);
    if (signature !== expectedSig) return { status: "invalid_sig" };

    if (!CacheService.getScriptCache().get("qr_token_" + token))
      return { status: "qr_invalid" };

    /* --- Student lookup --- */
    const ss            = SpreadsheetApp.getActiveSpreadsheet();
    const studentsSheet = ss.getSheetByName(STUDENT_TAB);
    if (!studentsSheet) return { status: "error", message: "Students sheet missing" };

    const norm = (val) => {
      if (typeof val === "number") val = val.toFixed(0);
      return String(val || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
    };

    const normDevice = norm(device_id);
    const normRoll   = norm(student_id);
    const bundle     = attGetStudentsBundle_(studentsSheet);

    let finalRoll = "", studentName = "", matchedRow = -1;
    let foundMatch = false, needsReg = false, deviceChanged = false;

    if (normDevice && bundle.deviceMap[normDevice]) {
      const rec    = bundle.deviceMap[normDevice];
      finalRoll    = rec.roll;
      studentName  = rec.name;
      matchedRow   = rec.row;
      foundMatch   = true;
    } else if (normRoll && bundle.rollMap[normRoll]) {
      const rec    = bundle.rollMap[normRoll];
      finalRoll    = rec.roll;
      studentName  = rec.name;
      matchedRow   = rec.row;
      deviceChanged = !!(rec.device && rec.device !== normDevice);
      needsReg     = !rec.device;
      foundMatch   = true;

      if (deviceChanged) {
        attFlagDeviceChange_(studentsSheet, matchedRow, device_id, bundle);
      }
    }

    if (!foundMatch) return { status: "register_required" };

    /* --- First-time device registration (only if DeviceID column exists) --- */
    const devColIdx = bundle.devColIdx || 0;
    if (needsReg && devColIdx > 0) {
      const lk = LockService.getScriptLock();
      try {
        if (!lk.tryLock(2000)) return { status: "busy" };
        const existing = norm(studentsSheet.getRange(matchedRow, devColIdx).getValue());
        if (!existing) {
          studentsSheet.getRange(matchedRow, devColIdx).setValue(safeCell_(device_id));
          attInvalidateStudentsCache_();
        } else if (existing !== normDevice) {
          attFlagDeviceChange_(studentsSheet, matchedRow, device_id, bundle, false);
          return { status: "device_already_registered" };
        }
      } finally { try { lk.releaseLock(); } catch(_) {} }
    }

    /* --- Duplicate check --- */
    const logSheet = attGetOrCreateLog_(ss);
    const cache    = CacheService.getScriptCache();
    const dupKey   = "att_" + session_id + "_" + finalRoll;
    let isDuplicate = false;

    if (logSheet.getLastRow() > 1 && cache.get(dupKey)) {
      isDuplicate = true;
    } else {
      cache.put(dupKey, "1", ATT_DUPLICATE_WIN_SEC);
    }

    /* --- Write record --- */
    const row = [new Date(), finalRoll, session_id, token, t_gen, qrAge + "s", device_id, studentName, lat, lon];
    logSheet.appendRow(row.map(safeCell_));      // appendRow is atomic: no lock needed

    return { status: "success", roll: finalRoll, name: studentName, duplicate: isDuplicate, device_changed: deviceChanged };

  } catch (err) {
    return { status: "error", message: err && err.message ? err.message : String(err) };
  }
}

/* Flag a device change WITHOUT corrupting Phone/Name/Course.
   Writes only to columns located by header name:
     - DeviceStatus      (optional) → "⚠️ Device Changed"
     - DeviceChangeCount (optional) → incremented
     - DeviceID          → updated to the new device when updateDevice !== false
   If the optional columns don't exist, they're simply skipped. */
function attFlagDeviceChange_(sheet, row, device_id, bundle, updateDevice) {
  const lk = LockService.getScriptLock();
  try {
    if (!lk.tryLock(2000)) return;
    if (bundle.statusColIdx > 0) sheet.getRange(row, bundle.statusColIdx).setValue("⚠️ Device Changed");
    if (bundle.countColIdx > 0) {
      const prev = Number(sheet.getRange(row, bundle.countColIdx).getValue() || 0);
      sheet.getRange(row, bundle.countColIdx).setValue(prev + 1);
    }
    if (updateDevice !== false && bundle.devColIdx > 0) {
      sheet.getRange(row, bundle.devColIdx).setValue(safeCell_(device_id));
      attInvalidateStudentsCache_();
    }
  } finally { try { lk.releaseLock(); } catch(_) {} }
}

/* ============================================================
   DIRECT ATTENDANCE — "I'm Present" button on the dashboard.
   Per-course. Config keys:
     attendance_open           = comma list of OPEN course codes, e.g. "CE211,CE515"
                                 (the instructor's panel opens and closes it)
     class_lat, class_lon, allowed_radius = where class is held, radius in metres
     <COURSE>_lat, <COURSE>_lon, <COURSE>_radius = (optional) the same for one course
     attendance_min_present, <COURSE>_min_present = marks needed for a class day to count
     attendance_debug          = (optional) yes = log every attempt to AttnDebug.
   SessionID column stores the COURSE code. Writes to AttendanceLogs.
   ============================================================ */
function markPresent_(data) {
  const res = markPresentCore_(data);
  try { if (isYesC_(attGetConfig_("attendance_debug"))) attnDebugLog_(data, res); } catch (_) {}
  return res;
}

/* Logs every attempt to the "AttnDebug" tab, only while Config attendance_debug = yes. */
function attnDebugLog_(data, res) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName("AttnDebug");
  if (!sh) {
    sh = ss.insertSheet("AttnDebug");
    sh.appendRow(["Time", "TokenPresent", "Course", "Lat", "Lon", "Result"]);
  }
  sh.appendRow([
    new Date(), data.sessionToken ? "yes" : "no", data.course || "", data.lat || "", data.lon || "",
    res.status + (res.duplicate ? " (dup)" : "")
  ].map(safeCell_));
}

const ATT_ROUGH_M = 500;     // a reported accuracy worse than this (metres) is flagged

function attMarkKey_(course, day, roll) { return "attm_" + normCourse_(course) + "_" + day + "_" + roll; }

function markPresentCore_(data) {
  try {
    // 1. Must be logged into the classroom portal
    const student = studentFromSession_(data.sessionToken);
    if (!student) return { status: "unauthorized" };
    const roll = String(student.RollNo).trim();
    const name = String(student.Name || "").trim();

    // 2. Course must be OPEN in Config
    const wanted = normCourse_(data.course);
    if (!wanted || !attOpenCourses_().some(c => normCourse_(c) === wanted)) return { status: "closed" };

    // 3. Student must be enrolled in that course (the code is stored as in Students)
    const course = getCourses_(student).find(c => normCourse_(c) === wanted);
    if (!course) return { status: "not_enrolled" };

    // 4. Real GPS is mandatory. A doubtful location is flagged for the instructor, never refused.
    const lat = attCoord_(data.lat, 90), lon = attCoord_(data.lon, 180), acc = attAccuracy_(data.accuracy);
    if (lat === null || lon === null) return { status: "no_gps" };

    // 5. Note if already marked today — but ALLOW the mark anyway.
    const today = todayStr_(), agg = attAggregate_(), before = attTodayMark_(agg, course, roll);

    // 6. Always write the record (duplicates allowed). SessionID = course.
    const place = attCheckPlace_(attPlace_(course), lat, lon, acc);
    const now = new Date(), sh = attGetOrCreateLog_(SpreadsheetApp.getActiveSpreadsheet()), cols = attLogCols_(sh);
    const row = [now, roll, course, "DIRECT", Math.floor(now.getTime() / 1000), "0s",
                 String(data.device_id || "").trim().slice(0, 80), name, lat, lon];
    const extra = { Accuracy: acc === null ? "" : acc, DistanceM: place.distance === null ? "" : place.distance, Flags: place.reasons.join("; ") };
    Object.keys(extra).forEach(h => { while (row.length <= cols[h]) row.push(""); row[cols[h]] = extra[h]; });
    sh.appendRow(row.map(safeCell_));   // atomic: no lock needed

    // A mark the instructor has rejected stays rejected for that day until they accept it.
    const mark = before === "R" ? "R" : "1";
    CacheService.getScriptCache().put(attMarkKey_(course, today, roll), mark, 21600);

    return { status: "success", name: name, session: course, duplicate: !!before, rejected: mark === "R",
             at: now, far: place.far, rough: place.rough, distance: place.distance,
             summary: attSummary_(agg, course, roll, mark) };
  } catch (err) {
    return { status: "error", message: errText_(err) };
  }
}

/* ---------- Location checks ---------- */

function attCoord_(v, limit) {
  const t = String(v == null ? "" : v).trim(), n = Number(t);
  return t && isFinite(n) && Math.abs(n) <= limit ? n : null;
}
function attAccuracy_(v) {
  const t = String(v == null ? "" : v).trim(), n = Number(t);
  return t && isFinite(n) && n > 0 ? Math.round(n) : null;
}

/* Where the class is: Config <COURSE>_lat, <COURSE>_lon and <COURSE>_radius (metres),
   or class_lat, class_lon and allowed_radius when the course has none of its own. */
function attPlace_(course) {
  const own = attCoord_(attGetConfig_(course + "_lat"), 90) !== null && attCoord_(attGetConfig_(course + "_lon"), 180) !== null;
  const lat = attCoord_(attGetConfig_(own ? course + "_lat" : "class_lat"), 90);
  const lon = attCoord_(attGetConfig_(own ? course + "_lon" : "class_lon"), 180);
  if (lat === null || lon === null) return null;
  return { lat: lat, lon: lon, own: own, radius: Number(attGetConfig_(course + "_radius")) || Number(attGetConfig_("allowed_radius")) || 100 };
}

function attDistance_(lat1, lon1, lat2, lon2) {       // metres
  const r = Math.PI / 180, h = x => Math.pow(Math.sin(x * r / 2), 2);
  const a = h(lat2 - lat1) + Math.cos(lat1 * r) * Math.cos(lat2 * r) * h(lon2 - lon1);
  return Math.round(12742000 * Math.asin(Math.min(1, Math.sqrt(a))));
}
function attMetres_(m) { return m < 1000 ? m + " m" : (m / 1000).toFixed(1) + " km"; }

/* Far = outside the radius even after allowing for the accuracy the phone reported. */
function attCheckPlace_(place, lat, lon, acc) {
  const d = place ? attDistance_(place.lat, place.lon, lat, lon) : null, reasons = [];
  const far = d !== null && d - (acc || 0) > place.radius, rough = acc !== null && acc > ATT_ROUGH_M;
  if (far) reasons.push(attMetres_(d) + " from the classroom");
  if (rough) reasons.push("Only a rough location (within " + attMetres_(acc) + ")");
  if (acc === null) reasons.push("No accuracy was sent with the location");
  return { distance: d, far: far, rough: rough, reasons: reasons };
}

/* ---------- Live attendance panel (instructor only) ----------
   One route: every change answers with the refreshed panel.
     do = ""        show the panel
     do = "open" / "close"      start or stop attendance for the course
     do = "accept" / "reject"   decide one student's mark for that day
     do = "place"   save the classroom location for the course */
function attPanel_(p) {
  const me = studentFromSession_(p.sessionToken);
  if (!me) return { status: "error", code: "unauthorized", message: "Please refresh the page and log in again." };
  if (!isInstructor_(me)) return { status: "error", message: "Only the instructor can see this." };
  const course = getCourses_(me).find(c => normCourse_(c) === normCourse_(p.course));
  if (!course) return { status: "error", message: "This course is not on your row in Students." };
  const today = todayStr_(), day = /^\d{4}-\d{2}-\d{2}$/.test(p.day || "") ? p.day : today, act = String(p.do || "");

  if (act === "open" || act === "close") {
    attEditConfig_(get => {
      const list = get("attendance_open").split(",").map(c => c.trim()).filter(c => c && normCourse_(c) !== normCourse_(course));
      return { attendance_open: (act === "open" ? list.concat(course) : list).join(",") };
    });
  } else if (act === "place") {
    const lat = attCoord_(p.lat, 90), lon = attCoord_(p.lon, 180);
    if (lat === null || lon === null) return { status: "error", message: "The location did not arrive. Try again." };
    attEditConfig_(() => { const o = {}; o[course + "_lat"] = lat; o[course + "_lon"] = lon; return o; });
  } else if (act === "accept" || act === "reject") {
    const roll = String(p.roll || "").trim();
    if (!attDecide_(course, day, roll, act === "accept" ? "ACCEPTED" : "REJECTED", today))
      return { status: "error", message: "That mark is no longer in AttendanceLogs." };
  } else if (act) return { status: "error", message: "Invalid action" };

  return attReport_(course, day, today);
}

/* Change Config keys by name; a key that is not there yet gets a new row. */
function attEditConfig_(change) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Config"), lock = LockService.getScriptLock();
  if (!sh) throw new Error("The Config tab is missing.");
  lock.waitLock(10000);
  try {
    const rows = sh.getDataRange().getValues(), at = k => rows.findIndex(r => String(r[0]).trim() === k);
    const set = change(k => at(k) < 0 ? "" : String(rows[at(k)][1] == null ? "" : rows[at(k)][1]));
    Object.keys(set).forEach(k => {
      if (at(k) < 0) sh.appendRow([k, safeCell_(set[k])]);
      else sh.getRange(at(k) + 1, 2).setValue(safeCell_(set[k]));
    });
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  CacheService.getScriptCache().remove("att_config_v1");
}

/* The decision goes on every row of that student for that day, in the Status column. */
function attDecide_(course, day, roll, status, today) {
  const sh = attGetOrCreateLog_(SpreadsheetApp.getActiveSpreadsheet()), col = attLogCols_(sh).Status + 1;
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const rows = attLogRows_(sh).filter(r => r.roll === roll && r.day === day && r.course === normCourse_(course));
    if (!rows.length) return false;
    rows.forEach(r => sh.getRange(r.row, col).setValue(status));
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  const cache = CacheService.getScriptCache();
  cache.remove("att_agg_v3");
  if (day === today) cache.put(attMarkKey_(course, day, roll), status === "REJECTED" ? "R" : "1", 21600);
  return true;
}

function attLogRows_(sh) {
  if (sh.getLastRow() < 2) return [];
  const cols = attLogCols_(sh), tz = tz_(), dayOf = {};
  const width = Math.max(10, cols.Accuracy + 1, cols.Status + 1);
  return sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues().map((v, i) => {
    const dt = parseDate_(v[0]);
    if (!dt) return null;
    const slot = Math.floor(dt.getTime() / 1800000);
    return { row: i + 2, at: dt, day: dayOf[slot] || (dayOf[slot] = Utilities.formatDate(dt, tz, "yyyy-MM-dd")),
             roll: String(v[1]).trim().replace(/\.0$/, ""), course: normCourse_(v[2]), device: String(v[6]).trim(),
             lat: attCoord_(v[8], 90), lon: attCoord_(v[9], 180), acc: attAccuracy_(v[cols.Accuracy]),
             status: String(v[cols.Status]).trim().toUpperCase() };
  }).filter(Boolean);
}

/* Who is present, who is not, and which marks look doubtful. Everything is worked out
   again from the stored rows, so correcting the classroom location corrects past days too. */
function attReport_(course, day, today) {
  const key = normCourse_(course), place = attPlace_(course), names = {}, enrolled = [];
  attEnrolled_(course).forEach(s => { const r = String(s.RollNo).trim(); names[r] = String(s.Name || ""); enrolled.push(r); });
  const all  = attLogRows_(attGetOrCreateLog_(SpreadsheetApp.getActiveSpreadsheet()));
  const mine = all.filter(r => r.course === key && r.day === day && names[r.roll] !== undefined);

  const spot = r => r.lat === null || r.lon === null || (r.acc || 0) > 200 ? "" : r.lat.toFixed(6) + "," + r.lon.toFixed(6);
  const byDevice = {}, bySpot = {}, marks = {}, older = {};
  const add = (map, k, roll) => { if (k) { const l = map[k] || (map[k] = []); if (l.indexOf(roll) < 0) l.push(roll); } };
  mine.forEach(r => { add(byDevice, r.device, r.roll); add(bySpot, spot(r), r.roll); (marks[r.roll] || (marks[r.roll] = [])).push(r); });
  all.forEach(r => { if (r.day < day && marks[r.roll] && spot(r)) older[r.roll + "|" + spot(r)] = r.day; });

  let farCount = 0;
  const tz = tz_(), time = d => Utilities.formatDate(d, tz, "h:mm a");
  const present = Object.keys(marks).map(roll => {
    const list = marks[roll].sort((a, b) => a.at - b.at), last = list[list.length - 1], reasons = [];
    const say = t => { if (reasons.indexOf(t) < 0) reasons.push(t); };
    const others = l => l.filter(x => x !== roll).slice(0, 4).map(x => names[x] + " (" + x + ")").join(", ") + (l.length > 5 ? " and others" : "");
    list.forEach(r => {
      if (r.lat === null || r.lon === null) return;
      const c = attCheckPlace_(place, r.lat, r.lon, r.acc);
      if (r === last) { c.reasons.forEach(say); if (c.far) farCount++; }
      else if (c.far) say("An earlier mark at " + time(r.at) + " was " + attMetres_(c.distance) + " from the classroom");
    });
    list.forEach(r => {
      if (r.device && byDevice[r.device].length > 1) say("Same phone as " + others(byDevice[r.device]));
      const k = spot(r);
      if (k && bySpot[k].length > 1) say("Exactly the same point as " + others(bySpot[k]));
      if (k && older[roll + "|" + k]) say("Exactly the same point as their own mark on " + older[roll + "|" + k]);
    });
    const status = list.reduce((s, r) => r.status || s, "");
    return { roll: roll, name: names[roll], at: last.at, lat: last.lat, lon: last.lon, reasons: reasons, status: status };
  }).sort((a, b) => a.roll < b.roll ? -1 : 1);

  const agg = attAggregate_(), days = Object.keys(Object.assign({}, agg.on[key], agg.rejected[key]));
  if (days.indexOf(today) < 0) days.push(today);
  return {
    status: "success", course: course, day: day, today: today, days: days.sort().reverse(),
    open: attOpenCourses_().some(c => normCourse_(c) === key),
    enrolled: enrolled.length, present: present.filter(s => s.status !== "REJECTED").length,
    marks: present, missing: enrolled.filter(r => !marks[r]).map(r => ({ roll: r, name: names[r] })),
    place: place, placeDoubt: farCount >= 5 && farCount > present.length / 2
  };
}

function attEnrolled_(course) {
  return getStudentsData_().filter(s => !isInstructor_(s) && getCourses_(s).some(c => normCourse_(c) === normCourse_(course)));
}

/* Parse Config "attendance_open" into an array of open course codes. */
function attOpenCourses_() {
  return String(attGetConfig_("attendance_open") || "")
    .split(",").map(s => s.trim()).filter(Boolean);
}

/* Parse "Tue,Wed,Fri" → [2,3,5] (0=Sun..6=Sat). */
function attParseDays_(s) {
  const map = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  return String(s || "").split(",")
    .map(x => map[x.trim().toLowerCase().slice(0, 3)])
    .filter(n => n !== undefined);
}

/* Parse "2026-07-18" → Date at local noon (avoids weekday drift). */
function attParseYMD_(s) {
  const m = String(s || "").trim().match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], 12, 0, 0);
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/* Scan AttendanceLogs ONCE and cache the aggregation, shared across all requests.
   Returns { on: { COURSE: { "yyyy-MM-dd": [roll, …] } }, rejected: same shape }, COURSE normalised (CE311). */
function attAggregate_() {
  return cached_("att_agg_v3", 120, () => {
    const agg = { on: {}, rejected: {} }, last = {};
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("AttendanceLogs");
    if (!sh || sh.getLastRow() < 2) return agg;
    attLogRows_(sh).forEach(r => {
      if (!r.course || !r.roll) return;
      const id = r.course + "|" + r.day + "|" + r.roll;
      last[id] = r.status || last[id] || "";       // the latest decision counts for the whole day
    });
    Object.keys(last).forEach(id => {
      const k = id.split("|"), to = last[id] === "REJECTED" ? agg.rejected : agg.on, c = to[k[0]] || (to[k[0]] = {});
      (c[k[1]] || (c[k[1]] = [])).push(k[2]);
    });
    return agg;
  });
}

/* This student's mark today: "" none, "1" marked, "R" rejected by the instructor.
   The cache entry is written with the mark itself, so it is ahead of the shared scan. */
function attTodayMark_(agg, course, roll) {
  const today = todayStr_(), quick = CacheService.getScriptCache().get(attMarkKey_(course, today, roll));
  if (quick) return quick;
  const has = side => ((side[normCourse_(course)] || {})[today] || []).indexOf(String(roll)) >= 0;
  return has(agg.rejected) ? "R" : has(agg.on) ? "1" : "";
}

/* A date is a REAL class day once enough students marked it, which ignores stray marks.
   Enough = Config <COURSE>_min_present, or attendance_min_present (default 3) but never
   more than 40% of the class, so that a small class can reach it. */
function attMinPresent_(course) {
  const own = parseInt(attGetConfig_(course + "_min_present"), 10);
  if (own > 0) return own;
  const all = parseInt(attGetConfig_("attendance_min_present"), 10) || 3;
  return Math.min(all, Math.max(1, Math.ceil(attEnrolled_(course).length * 0.4)));
}

/* Attendance of one student in one course.
     With <COURSE>_start and <COURSE>_days in Config: total = scheduled class days so far.
     Without them: total = real class days so far.
     absent = real class days (in the schedule, if there is one) the student missed.
   Today joins the total when the student marks it, or, once attendance is closed,
   when it was a real class day. Until then nobody is shown absent for today.
   days = newest first: P present, A absent, R mark rejected, X marked but not a counted day. */
function attSummary_(agg, course, roll, todayMark) {
  const key = normCourse_(course), me = String(roll), today = todayStr_(), min = attMinPresent_(course);
  const on = agg.on[key] || {}, rejected = agg.rejected[key] || {};
  const state = ds => ds === today ? todayMark :
    (rejected[ds] || []).indexOf(me) >= 0 ? "R" : (on[ds] || []).indexOf(me) >= 0 ? "1" : "";
  const isOpen = attOpenCourses_().some(c => normCourse_(c) === key);

  const start   = attParseYMD_(attGetConfig_(course + "_start"));
  let   end     = attParseYMD_(attGetConfig_(course + "_end"));
  const dayNums = attParseDays_(attGetConfig_(course + "_days"));
  // Marks outside the semester dates (a trial, for example) are shown but never counted.
  const inTerm  = ds => { const d = attParseYMD_(ds); return (!start || d >= start) && (!end || d <= end); };
  const real    = ds => (on[ds] || []).length >= min && inTerm(ds);
  const planned = start && dayNums.length ? {} : null;
  if (planned) {
    const p = n => ("0" + n).slice(-2), now = attParseYMD_(today);
    if (!end || end > now) end = now;     // days still to come are not counted
    const d    = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 12);
    const endD = new Date(end.getFullYear(),   end.getMonth(),   end.getDate(),   12);
    while (d <= endD) {
      if (dayNums.indexOf(d.getDay()) >= 0) planned[d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate())] = true;
      d.setDate(d.getDate() + 1);
    }
  }

  const all = {}, days = [];
  [on, rejected, planned || {}].forEach(m => Object.keys(m).forEach(ds => { all[ds] = true; }));
  if (todayMark) all[today] = true;
  let total = 0, absent = 0;
  Object.keys(all).sort().reverse().forEach(ds => {
    const mine = state(ds);
    const held = ds === today ? (mine === "1" && inTerm(ds)) || (!isOpen && real(ds)) : real(ds);
    const counts = planned ? !!planned[ds] && (ds !== today || held) : held;
    const missed = counts && held && mine !== "1";
    if (counts) total++;
    if (missed) absent++;
    if (mine === "R") days.push([ds, "R"]);
    else if (mine)    days.push([ds, counts ? "P" : "X"]);
    else if (missed)  days.push([ds, "A"]);
  });
  return { total: total, present: total - absent, absent: absent, basis: planned ? "schedule" : "held", days: days.slice(0, 60) };
}

function attGetOrCreateLog_(ss) {
  let sh = ss.getSheetByName("AttendanceLogs");
  if (!sh) {
    sh = ss.insertSheet("AttendanceLogs");
    sh.appendRow(["DateTime","StudentID","SessionID","Token","Timestamp","ScanLatency","DeviceID","Name","Latitude","Longitude"]);
  }
  return sh;
}

/* Positions (from 0) of the extra columns. They are found by heading and added at the
   end when missing, so other columns in the tab are left alone. */
function attLogCols_(sh) {
  return cached_("att_cols_v1", 300, () => {
    const want = ["Accuracy", "DistanceM", "Flags", "Status"];
    const read = () => sh.getRange(1, 1, 1, Math.max(10, sh.getLastColumn())).getValues()[0].map(h => String(h).trim());
    let head = read();
    if (want.some(h => head.indexOf(h) < 0)) {
      const lock = LockService.getScriptLock();
      lock.waitLock(10000);
      try {
        head = read();
        const add = want.filter(h => head.indexOf(h) < 0), extra = head.length + add.length - sh.getMaxColumns();
        if (extra > 0) sh.insertColumnsAfter(sh.getMaxColumns(), extra);
        if (add.length) sh.getRange(1, head.length + 1, 1, add.length).setValues([add]);
        SpreadsheetApp.flush();
        head = head.concat(add);
      } finally { lock.releaseLock(); }
    }
    const cols = {};
    want.forEach(h => { cols[h] = head.indexOf(h); });
    return cols;
  });
}

function attGetStudentsBundle_(sheet) {
  return cached_("att_students_v1", ATT_STUDENT_CACHE_TTL, () => attBuildStudentsBundle_(sheet));
}

function attBuildStudentsBundle_(sheet) {
  const all = sheet.getDataRange().getValues();
  if (all.length < 2) return { rollMap: {}, deviceMap: {} };

  const headers  = all[0].map(h => String(h).trim());
  const rollIdx  = headers.indexOf("RollNo");
  const nameIdx  = headers.indexOf("Name");
  const devIdx   = headers.indexOf("DeviceID");
  // Optional anti-cheat tracking columns — only written to if they exist.
  const statusIdx = headers.indexOf("DeviceStatus");
  const countIdx  = headers.indexOf("DeviceChangeCount");
  const devColIdx    = devIdx    >= 0 ? devIdx    + 1 : 0;  // 1-based for getRange, 0 = not found
  const statusColIdx = statusIdx >= 0 ? statusIdx + 1 : 0;
  const countColIdx  = countIdx  >= 0 ? countIdx  + 1 : 0;

  const deviceMap = {}, rollMap = {};
  const norm = (val) => {
    if (typeof val === "number") val = val.toFixed(0);
    return String(val || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  };

  for (let i = 1; i < all.length; i++) {
    const r      = all[i];
    const roll   = rollIdx  >= 0 ? norm(r[rollIdx])  : norm(r[0]);
    const name   = nameIdx  >= 0 ? String(r[nameIdx] || "").trim() : String(r[2] || "").trim();
    const device = devIdx   >= 0 ? norm(r[devIdx])   : norm(r[3]);
    const rawRoll = rollIdx >= 0 ? String(r[rollIdx] || "").trim() : String(r[0] || "").trim();

    const rec = { row: i + 1, roll: rawRoll, name, device };
    if (roll)   rollMap[roll]     = rec;
    if (device) deviceMap[device] = rec;
  }

  return { rollMap, deviceMap, devColIdx, statusColIdx, countColIdx };
}

function attInvalidateStudentsCache_() {
  CacheService.getScriptCache().remove("att_students_v1");
}

/* QR lifetime, read from the Config sheet with a safe fallback + sane bounds */
function attQrValiditySec_() {
  const v = parseInt(attGetConfig_("qr_validity_sec"), 10);
  if (isNaN(v) || v <= 0) return ATT_QR_VALIDITY_SEC;
  return Math.min(Math.max(v, 5), 3600);   // clamp 5s..1h
}

function attQrGraceSec_() {
  const raw = attGetConfig_("qr_grace_sec");
  if (raw === "") return ATT_QR_GRACE_SEC;   // key absent → default
  const v = parseInt(raw, 10);
  if (isNaN(v) || v < 0) return ATT_QR_GRACE_SEC;
  return Math.min(v, 300);   // clamp 0..5min
}

function attGetConfig_(key) {
  const cache    = CacheService.getScriptCache();
  const cacheKey = "att_config_v1";
  let map        = cache.get(cacheKey);

  if (map) {
    map = JSON.parse(map);
    return String(map[key] || "").trim();
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Config");
  if (!sheet) return "";

  map = {};
  sheet.getDataRange().getValues().forEach(r => {
    const k = String(r[0] || "").trim();
    // A date typed in Config is a date value: keep it as 2026-01-15, the form attParseYMD_ reads.
    const isDate = Object.prototype.toString.call(r[1]) === "[object Date]";
    if (k) map[k] = isDate ? Utilities.formatDate(r[1], tz_(), "yyyy-MM-dd") : String(r[1] == null ? "" : r[1]).trim();
  });

  cache.put(cacheKey, JSON.stringify(map), ATT_CONFIG_CACHE_TTL);
  return String(map[key] || "").trim();
}

function attGetSessions_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Config");
  if (!sheet) return [];
  const data = sheet.getDataRange().getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0] || "").trim().toLowerCase() === "sessions") {
      return String(data[i][1] || "").split(",").map(s => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function attSignature_(session_id, timestamp, token, secret) {
  const raw  = session_id + "|" + timestamp + "|" + token + "|" + secret;
  const hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return hash.map(b => { const v = (b < 0 ? b + 256 : b).toString(16); return v.length === 1 ? "0" + v : v; }).join("");
}
