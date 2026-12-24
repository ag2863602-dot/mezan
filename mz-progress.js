/* ============================================================
   mz-progress.js — طبقة حساب الطالب والتقدم في منصة ميزان
   بتشتغل مع firebase-init.js (MZ_AUTH / MZ_DB). لو فايربيز مش متحمّل،
   بتشتغل محليًا على نفس الجهاز من غير أي مشاكل.

   كل التقدم بيتحفظ في مستند المستخدم نفسه: users/{uid}
     users/{uid}.progress = {
       v, updatedAt,
       courses: { "<courseId>": { title, lessonsTotal, updatedAt,
                                  lessons: { "<n>": {watched:true, at} },
                                  quiz:    { "<n>": {best,total,passed,attempts,at} } } },
       training: { "<level>-<lesson>": {done:true, score, at} },
       interviews: [ {id, spec, level, score, verdict, at} ],
       certs: { "<courseId>": {code, at, name, kind} }
     }
   نفس المستند فيه كمان name / email / role / lastLogin / deviceId
   اللي login.html و firebase-init.js بيكتبوهم.
   ============================================================ */
(function () {
  'use strict';
  if (window.MZP) return;

  var LS_PROG = 'mz_progress_v1';     /* نسخة محلية — بتشتغل من غير حساب */
  var LS_QUIZ = 'mz_quiz_v1';         /* نتايج الكويز القديمة (course.html) */
  var LS_COURSES = 'meezan_courses_v2';
  var TRAINING_TOTAL = 6;             /* حصص المستوى الأول من المسار العملي */

  var state = { user: null, profile: null, prog: null, ready: false, loaded: false, err: null, dirty: false };
  var authQ = [], progQ = [];
  var flushT = null, retryT = null;

  var MZP = window.MZP = {};

  /* ---------- أدوات صغيرة ---------- */
  function now() { return Date.now(); }
  function empty() { return { v: 1, updatedAt: 0, courses: {}, training: {}, interviews: [], certs: {} }; }
  function cp(o) { return JSON.parse(JSON.stringify(o)); }
  function num(x) { x = +x; return isFinite(x) ? x : 0; }
  function nf(x) { try { return Number(x || 0).toLocaleString('ar-EG'); } catch (e) { return String(x); } }
  function arr(a) { return Array.isArray(a) ? a : []; }

  function readLocal() {
    try {
      var p = JSON.parse(localStorage.getItem(LS_PROG) || 'null');
      if (p && typeof p === 'object' && p.courses) return p;
    } catch (e) { }
    return empty();
  }
  function writeLocal(p) {
    try { localStorage.setItem(LS_PROG, JSON.stringify(p)); } catch (e) { }
  }

  function emit() {
    var p = state.prog || empty(), u = state.user, pf = state.profile;
    progQ.forEach(function (f) { try { f(p, u, pf); } catch (e) { console.warn(e); } });
  }
  function emitAuth() {
    /* المستمعين بيفضلوا مسجلين: فايربيز بينادي أول مرة بـ null وبعدها بالمستخدم،
       فلازم الصفحة تعيد الرسم لما الحساب يوصل. */
    authQ.forEach(function (f) { try { f(state.user, state.prog, state.profile); } catch (e) { console.error(e); } });
  }

  /* ---------- دمج نسختين من التقدم (محلي + سحابي) ---------- */
  function mergeCourse(a, b) {
    a = a || {}; b = b || {};
    var out = {
      title: b.title || a.title || '',
      lessonsTotal: Math.max(num(a.lessonsTotal), num(b.lessonsTotal)),
      updatedAt: Math.max(num(a.updatedAt), num(b.updatedAt)),
      lessons: {}, quiz: {}
    };
    var keys = {}, i, k;
    var la = a.lessons || {}, lb = b.lessons || {};
    for (k in la) keys[k] = 1;
    for (k in lb) keys[k] = 1;
    for (k in keys) {
      var x = la[k] || {}, y = lb[k] || {};
      if (!x.watched && !y.watched) continue;
      out.lessons[k] = { watched: true, at: Math.min(num(x.at) || 1e15, num(y.at) || 1e15) };
      if (out.lessons[k].at === 1e15) out.lessons[k].at = now();
    }
    var qa = a.quiz || {}, qb = b.quiz || {}, qk = {};
    for (k in qa) qk[k] = 1;
    for (k in qb) qk[k] = 1;
    for (k in qk) {
      var p = qa[k] || {}, q = qb[k] || {};
      var at = Math.min(num(p.at) || 1e15, num(q.at) || 1e15);
      out.quiz[k] = {
        best: Math.max(num(p.best), num(q.best)),
        total: Math.max(num(p.total), num(q.total)),
        passed: !!(p.passed || q.passed),
        attempts: Math.max(num(p.attempts), num(q.attempts)),
        at: at === 1e15 ? now() : at
      };
    }
    return out;
  }

  function mergeProg(a, b) {
    a = a || empty(); b = b || empty();
    var out = empty();
    out.updatedAt = Math.max(num(a.updatedAt), num(b.updatedAt));
    var k, ca = a.courses || {}, cb = b.courses || {}, ck = {};
    for (k in ca) ck[k] = 1;
    for (k in cb) ck[k] = 1;
    for (k in ck) out.courses[k] = mergeCourse(ca[k], cb[k]);

    var ta = a.training || {}, tb = b.training || {}, tk = {};
    for (k in ta) tk[k] = 1;
    for (k in tb) tk[k] = 1;
    for (k in tk) {
      var x = ta[k] || {}, y = tb[k] || {};
      out.training[k] = {
        done: !!(x.done || y.done),
        score: Math.max(num(x.score), num(y.score)),
        at: Math.min(num(x.at) || 1e15, num(y.at) || 1e15) === 1e15 ? now() : Math.min(num(x.at) || 1e15, num(y.at) || 1e15)
      };
    }

    var seen = {};
    out.interviews = arr(a.interviews).concat(arr(b.interviews)).filter(function (r) {
      if (!r || !r.id || seen[r.id]) return false;
      seen[r.id] = 1; return true;
    }).sort(function (x, y) { return num(y.at) - num(x.at); }).slice(0, 12);

    var za = a.certs || {}, zb = b.certs || {}, zk = {};
    for (k in za) zk[k] = 1;
    for (k in zb) zk[k] = 1;
    for (k in zk) out.certs[k] = zb[k] || za[k];
    return out;
  }

  /* ---------- قراءة/كتابة السحابة ---------- */
  function userRef() {
    if (!state.user || !window.MZ_DB) return null;
    return MZ_DB.collection('users').doc(state.user.uid);
  }

  function defaultName() {
    var u = state.user || {};
    var n = (u.displayName || '').trim();
    if (!n && u.email) n = String(u.email).split('@')[0];
    return n || 'طالب ميزان';
  }

  function loadRemote() {
    var ref = userRef();
    if (!ref) { state.ready = true; emitAuth(); emit(); return; }
    ref.get().then(function (s) {
      var d = s.exists ? s.data() : {};
      state.profile = {
        name: (d.name || '').trim() || defaultName(),
        email: d.email || (state.user && state.user.email) || '',
        role: d.role || 'student',
        createdAt: num(d.createdAt) || num(d.firstLogin) || 0,
        deviceId: d.deviceId || ''
      };
      var remote = d.progress && typeof d.progress === 'object' ? d.progress : null;
      var merged = remote ? mergeProg(state.prog, remote) : state.prog;
      state.prog = merged;
      writeLocal(merged);
      var patch = { name: state.profile.name, email: state.profile.email };
      if (!state.profile.createdAt) patch.createdAt = now();
      ref.set(patch, { merge: true }).catch(function () { });
      importLegacyQuizzes();
      state.loaded = true;
      var remoteStr = JSON.stringify(remote || null);
      var mergedStr = JSON.stringify(merged);
      if (remoteStr !== mergedStr || state.dirty) { state.dirty = true; flush(); }  /* يرفع المحلي للسحابة */
      else emit();
      state.ready = true; emitAuth();
    }).catch(function (e) {
      state.err = e;
      state.ready = true;
      state.loaded = true;   /* قراءة السحابة فشلت: نكمل بالمحلي بدل ما نعلّق الكتابة */
      if (!state.profile) state.profile = { name: defaultName(), email: (state.user && state.user.email) || '', role: 'student', createdAt: 0 };
      emitAuth(); emit();
    });
  }

  /* نتايج الكويز القديمة اللي كانت في localStorage بتترفع للحساب مرة واحدة */
  function importLegacyQuizzes() {
    var raw;
    try { raw = JSON.parse(localStorage.getItem(LS_QUIZ) || '{}') || {}; } catch (e) { raw = {}; }
    var changed = false;
    Object.keys(raw).forEach(function (k) {
      var parts = String(k).split(':'), cid = parts[0], ln = parts[1], r = raw[k] || {};
      if (!cid || !ln || !r) return;
      var c = state.prog.courses[cid] || (state.prog.courses[cid] = { title: '', lessons: {}, quiz: {}, lessonsTotal: 0, updatedAt: now() });
      c.quiz = c.quiz || {};
      var q = c.quiz[ln] || { best: 0, total: 0, passed: false, attempts: 0, at: now() };
      if (num(r.best) > num(q.best) || (r.passed && !q.passed) || num(r.total) > num(q.total)) {
        q.best = Math.max(num(q.best), num(r.best));
        q.total = Math.max(num(q.total), num(r.total));
        q.passed = !!(q.passed || r.passed);
        q.at = q.at || now();
        c.quiz[ln] = q;
        changed = true;
      }
    });
    if (changed) save();
  }

  /* ---------- الحفظ ---------- */
  function save() {
    state.dirty = true;
    if (state.prog) { state.prog.updatedAt = now(); writeLocal(state.prog); }
    clearTimeout(flushT);
    flushT = setTimeout(function () { flush(); }, 600);
    emit();
  }

  function flush(force) {
    if (!state.dirty && !force) return;
    var ref = userRef();
    if (!ref) { state.dirty = false; return; }
    /* ممنوع أي كتابة قبل ما نقرأ نسخة السحابة — الكتابة بدري كانت بتمسح تقدم الطالب */
    if (!state.loaded) { state.dirty = true; return; }
    state.dirty = false;
    var payload = cp(state.prog || empty());
    ref.set({ progress: payload }, { merge: true }).catch(function (e) {
      state.err = e;
      state.dirty = true;
      clearTimeout(retryT);
      retryT = setTimeout(function () { flush(); }, 5000);
    });
  }
  MZP.flush = flush;

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', function () { flush(); });
    document.addEventListener('visibilitychange', function () { if (document.hidden) flush(); });
  }

  /* ---------- التهيئة ---------- */
  state.prog = readLocal();

  MZP.ready = function (cb) {
    authQ.push(cb);
    if (state.ready) { try { cb(state.user, state.prog, state.profile); } catch (e) { console.error(e); } }
  };
  MZP.onAuth = MZP.ready;
  MZP.onProgress = function (f) {
    if (typeof f !== 'function') return;
    progQ.push(f);
    if (state.ready) { try { f(state.prog, state.user, state.profile); } catch (e) { } }
  };
  MZP.user = function () { return state.user; };
  MZP.profile = function () { return state.profile || { name: defaultName(), email: (state.user && state.user.email) || '', createdAt: 0 }; };
  MZP.progress = function () { return state.prog || empty(); };
  MZP.error = function () { return state.err; };
  MZP.displayName = function () { return (state.profile && state.profile.name) || defaultName(); };

  MZP.courses = function () {
    try {
      var a = JSON.parse(localStorage.getItem(LS_COURSES) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  };

  MZP.lessonCount = function (c) {
    var L = c && c.lessons;
    if (Object.prototype.toString.call(L) === '[object Array]') return L.length;
    var n = +L; return isFinite(n) ? n : 0;
  };

  /* ---------- قراءة تقدم كورس ---------- */
  MZP.course = function (cid) {
    return (MZP.progress().courses || {})[String(cid)] || null;
  };

  MZP.courseStats = function (cid, total, title) {
    var c = MZP.course(cid) || {};
    var n = num(total) || num(c.lessonsTotal) || 0;
    var lessons = c.lessons || {}, quiz = c.quiz || {};
    var watched = 0, k;
    for (k in lessons) if (lessons[k] && lessons[k].watched) watched++;
    if (n && watched > n) watched = n;
    var quizCount = 0, passed = 0, bestSum = 0, totSum = 0;
    for (k in quiz) {
      quizCount++;
      if (quiz[k].passed) passed++;
      bestSum += num(quiz[k].best);
      totSum += num(quiz[k].total);
    }
    var next = 0, i;
    for (i = 1; i <= n; i++) { if (!(lessons[i] && lessons[i].watched)) { next = i; break; } }
    var complete = n > 0 && watched >= n && passed === quizCount;
    return {
      id: String(cid), title: title || c.title || '', total: n, watched: watched,
      pct: n ? Math.round(watched / n * 100) : 0,
      quizCount: quizCount, passed: passed,
      quizAvg: totSum ? bestSum / totSum : 0,
      bestSum: bestSum, totSum: totSum,
      complete: complete, nextLesson: next, started: watched > 0 || quizCount > 0
    };
  };

  MZP.watched = function (cid, ln) {
    var c = MZP.course(cid);
    return !!(c && c.lessons && c.lessons[ln] && c.lessons[ln].watched);
  };
  MZP.quizRec = function (cid, ln) {
    var c = MZP.course(cid);
    return (c && c.quiz && c.quiz[ln]) || null;
  };

  /* ---------- تعديل التقدم ---------- */
  function touchCourse(cid, title, total) {
    var p = MZP.progress();
    p.courses = p.courses || {};
    var c = p.courses[String(cid)];
    if (!c) c = p.courses[String(cid)] = { title: '', lessonsTotal: 0, lessons: {}, quiz: {} };
    c.lessons = c.lessons || {}; c.quiz = c.quiz || {};
    if (title) c.title = title;
    if (num(total)) c.lessonsTotal = num(total);
    c.updatedAt = now();
    return c;
  }

  MZP.markWatched = function (cid, ln, title, total) {
    ln = String(ln);
    var c = touchCourse(cid, title, total);
    if (c.lessons[ln] && c.lessons[ln].watched) return false;
    c.lessons[ln] = { watched: true, at: now() };
    save();
    return true;
  };

  MZP.saveQuiz = function (cid, ln, score, total, passMark, title) {
    ln = String(ln);
    var c = touchCourse(cid, title, 0);
    var q = c.quiz[ln] || { best: 0, total: num(total), passed: false, attempts: 0, at: 0 };
    var pm = num(passMark) || Math.max(1, Math.ceil(num(total) * 2 / 3));
    q.best = Math.max(num(q.best), num(score));
    q.total = Math.max(num(q.total), num(total));
    q.attempts = num(q.attempts) + 1;
    q.passed = !!(q.passed || num(score) >= pm);
    q.at = now();
    c.quiz[ln] = q;
    save();
    return q;
  };

  MZP.markTraining = function (key, done, score) {
    var p = MZP.progress();
    p.training = p.training || {};
    if (!done) { delete p.training[key]; save(); return; }
    p.training[key] = { done: true, score: num(score), at: now() };
    save();
  };
  MZP.trainingKey = function (level, lesson) { return String(level) + '-' + String(lesson); };
  MZP.trainingStats = function () {
    var t = MZP.progress().training || {}, done = 0, k;
    for (k in t) if (t[k] && t[k].done) done++;
    return { done: done, total: Math.max(TRAINING_TOTAL, done), keys: Object.keys(t) };
  };

  MZP.saveInterview = function (rec) {
    if (!rec) return;
    var p = MZP.progress();
    p.interviews = arr(p.interviews);
    var row = {
      id: rec.id || ('iv-' + now().toString(36)),
      spec: String(rec.spec || ''), level: String(rec.level || ''),
      score: num(rec.score), verdict: String(rec.verdict || ''),
      at: num(rec.at) || now()
    };
    p.interviews = p.interviews.filter(function (x) { return x && x.id !== row.id; });
    p.interviews.unshift(row);
    p.interviews = p.interviews.slice(0, 12);
    save();
    return row;
  };
  MZP.bestInterview = function () {
    var b = 0;
    arr(MZP.progress().interviews).forEach(function (r) { if (num(r.score) > b) b = num(r.score); });
    return b;
  };

  MZP.setName = function (name) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return;
    if (!state.profile) state.profile = { name: name, email: '', createdAt: 0, role: 'student' };
    state.profile.name = name;
    var ref = userRef();
    if (ref) ref.set({ name: name }, { merge: true }).catch(function () { });
    emit();
  };

  /* ---------- تقرير الجاهزية ---------- */
  MZP.readiness = function () {
    var list = MZP.courses(), lessonsDone = 0, lessonsTotal = 0,
      bestSum = 0, totSum = 0, passed = 0, quizCount = 0, completeCourses = 0;
    list.forEach(function (c) {
      var st = MZP.courseStats(c.id, MZP.lessonCount(c), c.title);
      lessonsDone += st.watched; lessonsTotal += st.total;
      bestSum += st.bestSum; totSum += st.totSum;
      passed += st.passed; quizCount += st.quizCount;
      if (st.complete) completeCourses++;
    });
    var tr = MZP.trainingStats();
    var iv = MZP.bestInterview();
    var pQuiz = totSum ? Math.round(bestSum / totSum * 100) : 0;
    var pLessons = lessonsTotal ? Math.round(lessonsDone / lessonsTotal * 100) : 0;
    var pTraining = tr.total ? Math.round(tr.done / tr.total * 100) : 0;
    var score = Math.round(pQuiz * 0.40 + pLessons * 0.30 + pTraining * 0.15 + iv * 0.15);
    if (!lessonsTotal && !quizCount) score = 0;
    var band, bandNote;
    if (score >= 80) { band = 'جاهز للسوق'; bandNote = 'ملفك قوي — كمّل تدريب ومقابلات لحد ما تستقر النتيجة.'; }
    else if (score >= 60) { band = 'قريب من الجاهزية'; bandNote = 'الأساسيات موجودة — ركّز على اللي ناقص تحت.'; }
    else if (score >= 40) { band = 'محتاج تدريب'; bandNote = 'لسه بدري على السوق — كمّل حصص وكويزات الأول.'; }
    else { band = 'محتاج تبدأ'; bandNote = 'ابدأ بأول كورس وحصة، والنتيجة بتتحرك مع كل خطوة.'; }
    return {
      score: score, band: band, note: bandNote,
      parts: [
        { key: 'quiz', label: 'كويزات الحصص', pct: pQuiz, w: 40, detail: nf(passed) + ' نجحت من ' + nf(quizCount) },
        { key: 'lessons', label: 'حصص اتفرجت عليها', pct: pLessons, w: 30, detail: nf(lessonsDone) + ' من ' + nf(lessonsTotal) },
        { key: 'training', label: 'المسار العملي', pct: pTraining, w: 15, detail: nf(tr.done) + ' من ' + nf(tr.total) },
        { key: 'interview', label: 'مقابلات AI', pct: Math.round(iv), w: 15, detail: iv ? 'أعلى نتيجة ' + nf(Math.round(iv)) + '٪' : 'مفيش مقابلة بعد' }
      ],
      lessonsDone: lessonsDone, lessonsTotal: lessonsTotal,
      quizzesPassed: passed, quizCount: quizCount,
      training: tr, interviews: arr(MZP.progress().interviews).length,
      bestInterview: iv, completeCourses: completeCourses, courses: list.length
    };
  };

  /* ---------- الشهادات ---------- */
  function hash4(s) {
    var h = 2166136261, i;
    s = String(s);
    for (i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 16777619) >>> 0; }
    return ('0000' + h.toString(16).toUpperCase()).slice(-4);
  }
  function ymd(ts) {
    var d = new Date(ts || now());
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  }
  MZP.certCode = function (cid) {
    var uid = (state.user && state.user.uid) || 'local';
    return 'MZ-' + String(cid).slice(-4) + '-' + ymd() + '-' + hash4(uid + ':' + cid);
  };
  MZP.cert = function (cid) {
    return (MZP.progress().certs || {})[String(cid)] || null;
  };
  MZP.issueCert = function (cid, title) {
    var p = MZP.progress();
    p.certs = p.certs || {};
    var have = p.certs[String(cid)];
    if (have && have.code) {
      if (!have.title && title) { have.title = String(title); save(); }
      return have;
    }
    var rec = { code: MZP.certCode(cid), at: now(), name: MZP.displayName(), title: String(title || '') };
    p.certs[String(cid)] = rec;
    save();
    return rec;
  };

  MZP.signOut = function () {
    if (window.MZ_AUTH) return MZ_AUTH.signOut();
  };

  /* ---------- ربط حالة الدخول ---------- */
  if (window.MZ_AUTH) {
    MZ_AUTH.onAuthStateChanged(function (u) {
      var was = state.user && state.user.uid;
      state.user = u || null;
      if (!u) {
        state.profile = null;
        state.ready = true;
        emitAuth(); emit();
        return;
      }
      if (was === u.uid && state.ready) return;
      state.profile = state.profile || { name: (u.displayName || '').trim() || String(u.email || '').split('@')[0], email: u.email || '', createdAt: 0, role: 'student' };
      /* نعلن المستخدم على طول (قبل ما نقرأ Firestore) عشان الصفحات ترسم بحسابه
         من غير ما تستنى ثانية-ثانيتين وتظهر كأنه مش مسجّل */
      state.ready = true;
      emitAuth();
      loadRemote();
    });
  } else {
    state.ready = true;
    setTimeout(function () { emitAuth(); emit(); }, 0);
  }
})();
