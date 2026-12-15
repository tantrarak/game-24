/* research-admin.js — admin side of the research test (research.html):
   which classes sit it, the standard puzzle set, open/close, progress,
   and the Excel export of all research data with codes instead of names. */
(function (global) {
  const SITTINGS = [1, 2, 3];
  const DIFF_TH = { easy: 'ง่าย', medium: 'ปานกลาง', hard: 'ยาก', unsolvable: '-' };
  const OUTCOME_TH = { correct: 'ถูก', wrong: 'ผิด', invalid: 'คำนวณไม่ได้', skip: 'ข้าม', time_up: 'หมดเวลา' };

  const sortKey = nums => [...nums].sort((a, b) => a - b).join(',');

  async function fetchAllRows(makeQuery) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await makeQuery().range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  }

  async function getConfig() {
    const { data, error } = await sb.from('research_config').select('*').eq('id', true).single();
    if (error) throw error;
    return data;
  }

  async function saveConfig(patch) {
    const { error } = await sb
      .from('research_config')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', true);
    if (error) throw error;
  }

  async function getDifficultyMap() {
    const rows = await fetchAllRows(() => sb.from('puzzle_difficulty').select('numbers, solution_count, difficulty'));
    return new Map(rows.map(r => [sortKey(r.numbers), r]));
  }

  async function getItems() {
    const { data, error } = await sb.from('research_items').select('id, position, numbers').order('position');
    if (error) throw error;
    return data;
  }

  function shuffle(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // n puzzles split as evenly as possible across easy / medium / hard,
  // no repeats, mixed order.
  async function generateItems(n) {
    const diff = await getDifficultyMap();
    const bands = { easy: [], medium: [], hard: [] };
    for (const r of diff.values()) if (bands[r.difficulty]) bands[r.difficulty].push(r);
    const names = ['easy', 'medium', 'hard'];
    const picked = [];
    names.forEach((band, i) => {
      const count = Math.floor(n / 3) + (i < n % 3 ? 1 : 0);
      picked.push(...shuffle(bands[band]).slice(0, count));
    });
    return shuffle(picked).map(r => ({ numbers: shuffle(r.numbers), solution_count: r.solution_count, difficulty: r.difficulty }));
  }

  // Replaces the whole set. research_answers → research_items is ON
  // DELETE RESTRICT, so this fails once any student has answered.
  async function saveItems(items) {
    const { count, error: cErr } = await sb.from('research_answers').select('id', { count: 'exact', head: true });
    if (cErr) throw cErr;
    if (count > 0) return { ok: false, message: 'มีนักเรียนทำชุดนี้แล้ว จึงเปลี่ยนชุดโจทย์ไม่ได้ (ข้อมูลจะเทียบกันไม่ได้)' };
    const { error: dErr } = await sb.from('research_items').delete().gte('id', 0);
    if (dErr) throw dErr;
    const { error } = await sb
      .from('research_items')
      .insert(items.map((it, i) => ({ position: i + 1, numbers: it.numbers })));
    if (error) throw error;
    return { ok: true };
  }

  async function getResearchStudents(classrooms) {
    if (!classrooms.length) return [];
    const rows = await fetchAllRows(() =>
      sb.from('profiles').select('id, name, classroom, student_id, is_admin').in('classroom', classrooms)
    );
    return rows
      .filter(p => !p.is_admin)
      .sort(
        (a, b) =>
          (a.classroom || '').localeCompare(b.classroom || '', 'th', { numeric: true }) ||
          (a.student_id || '').localeCompare(b.student_id || '', 'th', { numeric: true }) ||
          (a.name || '').localeCompare(b.name || '', 'th')
      )
      .map((p, i) => ({ ...p, code: `S${String(i + 1).padStart(3, '0')}` }));
  }

  async function getAnswers(userIds) {
    if (!userIds.length) return [];
    return fetchAllRows(() =>
      sb.from('research_answers').select('*').in('user_id', userIds).order('issued_at')
    );
  }

  // Per student: { sitting: { answered, correct } }
  async function loadProgress(classrooms) {
    const students = await getResearchStudents(classrooms);
    const answers = await getAnswers(students.map(s => s.id));
    const agg = new Map();
    for (const a of answers) {
      if (!a.answered_at) continue;
      const m = agg.get(a.user_id) || {};
      const s = m[a.sitting_no] || { answered: 0, correct: 0 };
      s.answered++;
      if (a.outcome === 'correct') s.correct++;
      m[a.sitting_no] = s;
      agg.set(a.user_id, m);
    }
    return students.map(s => ({ ...s, sittings: agg.get(s.id) || {} }));
  }

  async function resetSitting(userId, sittingNo) {
    const { error } = await sb.from('research_answers').delete().eq('user_id', userId).eq('sitting_no', sittingNo);
    if (error) throw error;
  }

  // ---------- Excel export ----------
  let xlsxLoading = null;
  function loadSheetJs() {
    if (global.XLSX) return Promise.resolve(global.XLSX);
    if (!xlsxLoading) {
      xlsxLoading = new Promise((resolve, reject) => {
        const tag = document.createElement('script');
        tag.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
        tag.onload = () => resolve(global.XLSX);
        tag.onerror = () => {
          xlsxLoading = null;
          reject(new Error('could not load SheetJS'));
        };
        document.head.appendChild(tag);
      });
    }
    return xlsxLoading;
  }

  const thDateTime = d =>
    d ? new Date(d).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  const secs = ms => (ms == null ? '' : Math.round(ms / 100) / 10);
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : '');

  // Monday of the week (Thailand time) as YYYY-MM-DD.
  function weekStart(iso) {
    const d = new Date(new Date(iso).getTime() + 7 * 3600 * 1000);
    const day = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - day);
    return d.toISOString().slice(0, 10);
  }

  async function exportResearchXlsx(classrooms) {
    const [XLSX, students, diff, items] = await Promise.all([
      loadSheetJs(),
      getResearchStudents(classrooms),
      getDifficultyMap(),
      getItems()
    ]);
    if (!students.length) return 0;
    const ids = students.map(s => s.id);
    const byId = new Map(students.map(s => [s.id, s]));
    const [answers, rounds, attempts] = await Promise.all([
      getAnswers(ids),
      fetchAllRows(() => sb.from('rounds').select('id, user_id, numbers, correct, used, wrong_attempts, created_at, answered_at, level').in('user_id', ids).order('created_at')),
      fetchAllRows(() => sb.from('round_attempts').select('user_id, round_id, expression, value, outcome, error_code, ms_since_issued, created_at').in('user_id', ids).order('created_at'))
    ]);
    const itemNo = new Map(items.map(i => [i.id, i.position]));
    const d = nums => diff.get(sortKey(nums)) || {};
    const total = items.length;

    // 1) per student: the three sittings + in-game totals
    const sit = new Map();
    for (const a of answers) {
      if (!a.answered_at) continue;
      const m = sit.get(a.user_id) || { 1: 0, 2: 0, 3: 0, n1: 0, n2: 0, n3: 0 };
      m[`n${a.sitting_no}`]++;
      if (a.outcome === 'correct') m[a.sitting_no]++;
      sit.set(a.user_id, m);
    }
    const game = new Map();
    for (const r of rounds) {
      const g = game.get(r.user_id) || { n: 0, c: 0 };
      if (r.used || r.answered_at) {
        g.n++;
        if (r.correct) g.c++;
      }
      game.set(r.user_id, g);
    }
    const summary = [[
      'รหัสวิจัย', 'ห้อง',
      `ครั้งที่ 1 ถูก (เต็ม ${total})`, `ครั้งที่ 2 ถูก (เต็ม ${total})`, `ครั้งที่ 3 ถูก (เต็ม ${total})`,
      'ครั้งที่ 1 ทำ (ข้อ)', 'ครั้งที่ 2 ทำ (ข้อ)', 'ครั้งที่ 3 ทำ (ข้อ)',
      'ในเกม: ข้อที่เล่น', 'ในเกม: ตอบถูก', 'ในเกม: % ถูก'
    ]];
    for (const s of students) {
      const m = sit.get(s.id) || { 1: 0, 2: 0, 3: 0, n1: 0, n2: 0, n3: 0 };
      const g = game.get(s.id) || { n: 0, c: 0 };
      summary.push([s.code, s.classroom, m[1], m[2], m[3], m.n1, m.n2, m.n3, g.n, g.c, pct(g.c, g.n)]);
    }

    // 2) every test answer
    const testRows = [['รหัสวิจัย', 'ห้อง', 'ครั้งที่', 'ลำดับที่ทำ', 'ข้อที่ (ในชุด)', 'ตัวเลข', 'ความยาก', 'จำนวนวิธีทำ', 'ผล', 'ถูก (1/0)', 'นิพจน์ที่ตอบ', 'ค่าที่ได้', 'เวลาที่ใช้ (วินาที)', 'เวลาจำกัด (วินาที)', 'วันเวลา']];
    for (const a of answers) {
      const s = byId.get(a.user_id);
      const dd = d(a.numbers);
      testRows.push([s.code, s.classroom, a.sitting_no, a.item_order, itemNo.get(a.item_id) || '', a.numbers.join(' '),
        DIFF_TH[dd.difficulty] || '', dd.solution_count ?? '', a.answered_at ? OUTCOME_TH[a.outcome] || a.outcome : 'ยังไม่ตอบ',
        a.outcome === 'correct' ? 1 : 0, a.expression || '', a.value ?? '', secs(a.ms_taken), a.time_limit_s, thDateTime(a.issued_at)]);
    }

    // 3) in-game play per week (learning curve / E1)
    const weekly = new Map();
    for (const r of rounds) {
      if (!(r.used || r.answered_at)) continue;
      const key = `${r.user_id}|${weekStart(r.created_at)}`;
      const w = weekly.get(key) || { user: r.user_id, week: weekStart(r.created_at), n: 0, c: 0, ms: 0, hn: 0, hc: 0 };
      const dd = d(r.numbers);
      w.n++;
      if (r.correct) {
        w.c++;
        w.ms += new Date(r.answered_at) - new Date(r.created_at);
      }
      if (dd.difficulty === 'hard') {
        w.hn++;
        if (r.correct) w.hc++;
      }
      weekly.set(key, w);
    }
    const weekRows = [['รหัสวิจัย', 'ห้อง', 'สัปดาห์ (เริ่มวันจันทร์)', 'ข้อที่เล่น', 'ตอบถูก', '% ถูก', 'เวลาเฉลี่ยข้อที่ถูก (วินาที)', 'ข้อยากที่เล่น', 'ข้อยากที่ถูก', '% ถูกข้อยาก']];
    [...weekly.values()]
      .sort((a, b) => byId.get(a.user).code.localeCompare(byId.get(b.user).code) || a.week.localeCompare(b.week))
      .forEach(w => {
        const s = byId.get(w.user);
        weekRows.push([s.code, s.classroom, w.week, w.n, w.c, pct(w.c, w.n), w.c ? secs(w.ms / w.c) : '', w.hn, w.hc, pct(w.hc, w.hn)]);
      });

    // 4) every expression typed in Challenge (error analysis)
    const roundNums = new Map(rounds.map(r => [r.id, r.numbers]));
    const attemptRows = [['รหัสวิจัย', 'ห้อง', 'วันเวลา', 'ตัวเลข', 'ความยาก', 'นิพจน์', 'ค่าที่ได้', 'ผล', 'สาเหตุ (ถ้าคำนวณไม่ได้)', 'เวลาตั้งแต่ได้โจทย์ (วินาที)']];
    for (const a of attempts) {
      const s = byId.get(a.user_id);
      const nums = roundNums.get(a.round_id) || [];
      attemptRows.push([s.code, s.classroom, thDateTime(a.created_at), nums.join(' '), DIFF_TH[d(nums).difficulty] || '',
        a.expression, a.value ?? '', OUTCOME_TH[a.outcome] || a.outcome, a.error_code || '', secs(a.ms_since_issued)]);
    }

    // 5) the item set
    const itemRows = [['ข้อที่', 'ตัวเลข', 'ความยาก', 'จำนวนวิธีทำ']];
    for (const it of items) {
      const dd = d(it.numbers);
      itemRows.push([it.position, it.numbers.join(' '), DIFF_TH[dd.difficulty] || '', dd.solution_count ?? '']);
    }

    // 6) code → name key, kept apart so the data sheets stay anonymous
    const keyRows = [['รหัสวิจัย', 'ห้อง', 'เลขประจำตัว', 'ชื่อ-นามสกุล']];
    for (const s of students) keyRows.push([s.code, s.classroom, s.student_id || '', s.name]);

    const wb = XLSX.utils.book_new();
    const add = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
    add('สรุปรายคน', summary);
    add('ชุดโจทย์มาตรฐาน รายข้อ', testRows);
    add('เล่นเกม รายสัปดาห์', weekRows);
    add('นิพจน์ในเกม', attemptRows);
    add('ชุดโจทย์', itemRows);
    add('รหัส-ชื่อ (ลับ)', keyRows);
    XLSX.writeFile(wb, `game24-research-${new Date().toISOString().slice(0, 10)}.xlsx`);
    return students.length;
  }

  // ---------- Challenge-only research export ----------
  // Research data straight from normal Challenge play, no separate test.
  // Measures chosen to avoid the traps of raw game scores:
  //   first-try correct  — solved with no wrong answer first (retries
  //                        up to 8 would otherwise count as "correct")
  //   difficulty         — every puzzle rated easy/medium/hard, and an
  //                        adjusted accuracy that weights the bands equally
  //   skipped            — rounds left unanswered, so skipping hard ones
  //                        is visible instead of hidden
  //   level / time limit — higher levels give less time per puzzle
  //   in class / outside — from the class timetable the teacher enters

  const DAYS = { 'อา': 0, 'จ': 1, 'อ': 2, 'พ': 3, 'พฤ': 4, 'ศ': 5, 'ส': 6 };
  const LEVEL_TIME = { 1: 0, 2: 90, 3: 75, 4: 60, 5: 45, 6: 35, 7: 25, 8: 18, 9: 12 };

  // "จ 09:30-10:20, พ 13:00-13:50" → [{day, from, to}] (minutes)
  function parseTimetable(text) {
    const slots = [];
    for (const part of String(text || '').split(/[,\n;]+/)) {
      const m = part.trim().match(/^(อา|พฤ|จ|อ|พ|ศ|ส)\.?\s*(\d{1,2})[:.](\d{2})\s*[-–]\s*(\d{1,2})[:.](\d{2})$/);
      if (!m) continue;
      slots.push({ day: DAYS[m[1]], from: +m[2] * 60 + +m[3], to: +m[4] * 60 + +m[5] });
    }
    return slots;
  }

  // Thailand local time parts of an ISO timestamp.
  function bkk(iso) {
    const d = new Date(new Date(iso).getTime() + 7 * 3600 * 1000);
    return { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes(), date: d.toISOString().slice(0, 10) };
  }

  const inClass = (iso, slots) => {
    const t = bkk(iso);
    return slots.some(s => s.day === t.day && t.min >= s.from && t.min <= s.to);
  };

  const median = list => {
    if (!list.length) return '';
    const a = [...list].sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };

  // Accuracy, first-try accuracy, and difficulty-adjusted first-try
  // accuracy (mean of the easy/medium/hard rates, each band needing at
  // least 3 answered rounds) for a list of rounds.
  function measure(list) {
    const answered = list.filter(r => r.status !== 'skip' && r.status !== 'ended');
    const first = answered.filter(r => r.firstTry);
    const bands = {};
    for (const r of answered) {
      const b = (bands[r.difficulty] = bands[r.difficulty] || { n: 0, c: 0 });
      b.n++;
      if (r.firstTry) b.c++;
    }
    const rates = ['easy', 'medium', 'hard'].filter(k => bands[k] && bands[k].n >= 3).map(k => bands[k].c / bands[k].n);
    const solveSecs = list.filter(r => r.solved).map(r => r.seconds);
    const band = k => (bands[k] ? pct(bands[k].c, bands[k].n) : '');
    return {
      played: list.length,
      answered: answered.length,
      firstTry: first.length,
      firstPct: pct(first.length, answered.length),
      adjPct: rates.length === 3 ? Math.round((rates.reduce((a, b) => a + b, 0) / 3) * 1000) / 10 : '',
      easy: band('easy'),
      medium: band('medium'),
      hard: band('hard'),
      skipped: list.filter(r => r.status === 'skip').length,
      skipPct: pct(list.filter(r => r.status === 'skip').length, list.length),
      medianSecs: solveSecs.length ? Math.round(median(solveSecs) * 10) / 10 : '',
      days: new Set(list.map(r => r.date)).size
    };
  }

  // opts: { start: 'YYYY-MM-DD', end: 'YYYY-MM-DD', timetable: text,
  //         onlyClass: bool, level: '' | '1'..'9' }
  async function exportChallengeXlsx(classrooms, opts) {
    const [XLSX, students, diff] = await Promise.all([loadSheetJs(), getResearchStudents(classrooms), getDifficultyMap()]);
    if (!students.length) return 0;
    const ids = students.map(s => s.id);
    const byId = new Map(students.map(s => [s.id, s]));
    const slots = parseTimetable(opts.timetable);
    const startMs = Date.parse(`${opts.start}T00:00:00+07:00`);
    const endMs = Date.parse(`${opts.end}T23:59:59+07:00`);

    const [rawRounds, attempts] = await Promise.all([
      fetchAllRows(() =>
        sb.from('rounds').select('id, user_id, session_id, level, numbers, correct, used, wrong_attempts, created_at, answered_at')
          .in('user_id', ids).gte('created_at', new Date(startMs).toISOString()).lte('created_at', new Date(endMs).toISOString())
          .order('created_at')
      ),
      fetchAllRows(() =>
        sb.from('round_attempts').select('user_id, round_id, expression, value, outcome, error_code, ms_since_issued, created_at')
          .in('user_id', ids).gte('created_at', new Date(startMs).toISOString()).lte('created_at', new Date(endMs).toISOString())
          .order('created_at')
      )
    ]);

    // The last round of a session left unanswered = the game ended there
    // (time up / closed); any other unanswered round = skipped.
    const lastOfSession = new Map();
    for (const r of rawRounds) lastOfSession.set(r.session_id, r.id);

    const rounds = rawRounds.map(r => {
      const d = diff.get(sortKey(r.numbers)) || {};
      const t = bkk(r.created_at);
      // tried at least once (wrong tries count even if they then skipped)
      const answered = !!r.answered_at || r.used || (r.wrong_attempts || 0) > 0;
      const status = r.correct ? 'solved' : answered ? 'failed' : lastOfSession.get(r.session_id) === r.id ? 'ended' : 'skip';
      return {
        ...r,
        difficulty: d.difficulty || '',
        solutions: d.solution_count ?? '',
        week: Math.floor((Date.parse(`${t.date}T00:00:00+07:00`) - startMs) / (7 * 86400000)) + 1,
        date: t.date,
        inClass: inClass(r.created_at, slots),
        status,
        solved: !!r.correct,
        firstTry: !!r.correct && (r.wrong_attempts || 0) === 0,
        seconds: r.answered_at ? (new Date(r.answered_at) - new Date(r.created_at)) / 1000 : null
      };
    });
    const weeks = Math.max(1, Math.floor((endMs - startMs) / (7 * 86400000)) + 1);
    const STATUS_TH = { solved: 'ตอบถูก', failed: 'ตอบผิด ไม่ได้คำตอบ', skip: 'ข้าม', ended: 'จบเกมที่ข้อนี้' };

    // filtered view used for the weekly / before-after sheets
    const counted = rounds.filter(r => (!opts.onlyClass || r.inClass) && (!opts.level || String(r.level) === String(opts.level)));
    const filterNote = [
      `ช่วงวิจัย ${opts.start} ถึง ${opts.end} (${weeks} สัปดาห์)`,
      opts.onlyClass ? 'นับเฉพาะการเล่นในคาบ' : 'นับทั้งในคาบและนอกคาบ',
      opts.level ? `เฉพาะเลเวล ${opts.level}` : 'ทุกเลเวล'
    ].join(' · ');

    // 1) every round (raw, unfiltered)
    const raw = [['รหัสวิจัย', 'ห้อง', 'วันที่', 'เวลา', 'สัปดาห์ที่', 'ในคาบ (1/0)', 'เลเวล', 'เวลาจำกัด (วินาที)', 'ตัวเลข', 'ความยาก',
      'จำนวนวิธีทำ', 'ผล', 'ถูกครั้งแรก (1/0)', 'ถูกในที่สุด (1/0)', 'ตอบผิดก่อน (ครั้ง)', 'เวลาที่ใช้ (วินาที)']];
    for (const r of rounds) {
      const s = byId.get(r.user_id);
      const t = bkk(r.created_at);
      const hm = `${String(Math.floor(t.min / 60)).padStart(2, '0')}:${String(t.min % 60).padStart(2, '0')}`;
      raw.push([s.code, s.classroom, r.date, hm, r.week, r.inClass ? 1 : 0, r.level, LEVEL_TIME[r.level] || 'ไม่จับเวลา', r.numbers.join(' '),
        DIFF_TH[r.difficulty] || '', r.solutions, STATUS_TH[r.status], r.firstTry ? 1 : 0, r.solved ? 1 : 0, r.wrong_attempts || 0,
        r.seconds == null ? '' : Math.round(r.seconds * 10) / 10]);
    }

    const MEASURE_HEAD = ['ข้อที่ได้', 'ข้อที่ตอบ', 'ถูกครั้งแรก', '% ถูกครั้งแรก', '% ถูกครั้งแรก (ปรับความยาก)',
      '% ถูก ข้อง่าย', '% ถูก ข้อปานกลาง', '% ถูก ข้อยาก', 'ข้าม (ข้อ)', '% ข้าม', 'เวลากลางที่ใช้ข้อที่ถูก (วินาที)', 'จำนวนวันที่เล่น'];
    const measureRow = m => [m.played, m.answered, m.firstTry, m.firstPct, m.adjPct, m.easy, m.medium, m.hard, m.skipped, m.skipPct, m.medianSecs, m.days];
    const groupBy = (list, key) => {
      const g = new Map();
      for (const r of list) {
        const k = key(r);
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(r);
      }
      return g;
    };

    // 2) per student per week
    const weekly = [[filterNote], ['รหัสวิจัย', 'ห้อง', 'สัปดาห์ที่', ...MEASURE_HEAD]];
    const perStudent = groupBy(counted, r => r.user_id);
    for (const s of students) {
      const byWeek = groupBy(perStudent.get(s.id) || [], r => r.week);
      for (let w = 1; w <= weeks; w++) weekly.push([s.code, s.classroom, w, ...measureRow(measure(byWeek.get(w) || []))]);
    }

    // 3) before / after: first two weeks vs last two weeks (paired t-test)
    const span = Math.min(2, Math.floor(weeks / 2)) || 1;
    const prePost = [[filterNote + ` · ช่วงแรก = สัปดาห์ 1–${span} · ช่วงหลัง = สัปดาห์ ${weeks - span + 1}–${weeks}`],
      ['รหัสวิจัย', 'ห้อง', ...MEASURE_HEAD.map(h => `ช่วงแรก: ${h}`), ...MEASURE_HEAD.map(h => `ช่วงหลัง: ${h}`)]];
    for (const s of students) {
      const mine = perStudent.get(s.id) || [];
      const pre = measure(mine.filter(r => r.week <= span));
      const post = measure(mine.filter(r => r.week > weeks - span));
      prePost.push([s.code, s.classroom, ...measureRow(pre), ...measureRow(post)]);
    }

    // 4) whole class per week (for the learning-curve graph)
    const classWeek = [[filterNote], ['สัปดาห์ที่', 'จำนวนนักเรียนที่เล่น', ...MEASURE_HEAD]];
    const byWeekAll = groupBy(counted, r => r.week);
    for (let w = 1; w <= weeks; w++) {
      const list = byWeekAll.get(w) || [];
      classWeek.push([w, new Set(list.map(r => r.user_id)).size, ...measureRow(measure(list))]);
    }

    // 5) in class vs outside, per student (amount of play = "dosage")
    const dose = [['รหัสวิจัย', 'ห้อง', 'ข้อที่เล่นในคาบ', 'ข้อที่เล่นนอกคาบ', 'วันที่เข้าเล่นนอกคาบ', '% ถูกครั้งแรก ในคาบ', '% ถูกครั้งแรก นอกคาบ']];
    const allBy = groupBy(rounds, r => r.user_id);
    for (const s of students) {
      const mine = allBy.get(s.id) || [];
      const a = measure(mine.filter(r => r.inClass));
      const b = measure(mine.filter(r => !r.inClass));
      dose.push([s.code, s.classroom, a.played, b.played, b.days, a.firstPct, b.firstPct]);
    }

    // 6) every expression typed (error analysis)
    const numsOf = new Map(rawRounds.map(r => [r.id, r.numbers]));
    const exprRows = [['รหัสวิจัย', 'ห้อง', 'วันเวลา', 'ตัวเลข', 'ความยาก', 'นิพจน์', 'ค่าที่ได้', 'ผล', 'สาเหตุ (ถ้าคำนวณไม่ได้)', 'เวลาตั้งแต่ได้โจทย์ (วินาที)']];
    for (const a of attempts) {
      const s = byId.get(a.user_id);
      const nums = numsOf.get(a.round_id) || [];
      const dd = diff.get(sortKey(nums)) || {};
      exprRows.push([s.code, s.classroom, thDateTime(a.created_at), nums.join(' '), DIFF_TH[dd.difficulty] || '',
        a.expression, a.value ?? '', OUTCOME_TH[a.outcome] || a.outcome, a.error_code || '', secs(a.ms_since_issued)]);
    }

    // 7) code → name key, kept apart so the data sheets stay anonymous
    const keyRows = [['รหัสวิจัย', 'ห้อง', 'เลขประจำตัว', 'ชื่อ-นามสกุล']];
    for (const s of students) keyRows.push([s.code, s.classroom, s.student_id || '', s.name]);

    const wb = XLSX.utils.book_new();
    const add = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
    add('ก่อน-หลัง รายคน', prePost);
    add('รายสัปดาห์ รายคน', weekly);
    add('รายสัปดาห์ ทั้งห้อง', classWeek);
    add('ในคาบ-นอกคาบ', dose);
    add('ทุกข้อที่เล่น (ดิบ)', raw);
    add('นิพจน์ที่พิมพ์', exprRows);
    add('รหัส-ชื่อ (ลับ)', keyRows);
    XLSX.writeFile(wb, `game24-research-challenge-${opts.start}_${opts.end}.xlsx`);
    return students.length;
  }

  global.Research24 = {
    exportChallengeXlsx,
    parseTimetable,
    SITTINGS,
    DIFF_TH,
    getConfig,
    saveConfig,
    getItems,
    getDifficultyMap,
    generateItems,
    saveItems,
    loadProgress,
    resetSitting,
    exportResearchXlsx,
    sortKey
  };
})(window);
