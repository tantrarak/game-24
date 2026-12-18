/* leaderboard.js — public ranking page.
   Reads public.leaderboard_view (season total + unlocked level per
   non-banned player) when Supabase is configured; falls back to mock data
   otherwise so the page still works before setup is finished.
   Ranking: higher level first, then higher total score. */
(function (global) {
  const SCHOOL_NAME = 'TANTRARAK SCHOOL';

  const MOCK_DATA = [
    { name: 'Player A', grade: 'G.12', classroom: 'G.12/1', score: 12450, level: 5 },
    { name: 'Player B', grade: 'G.11', classroom: 'G.11/2', score: 11980, level: 4 },
    { name: 'Player C', grade: 'G.12', classroom: 'G.12/3', score: 11320, level: 4 },
    { name: 'Player D', grade: 'G.10', classroom: 'G.10/1', score: 10870, level: 3 },
    { name: 'Player E', grade: 'G.9', classroom: 'G.9/1', score: 9850, level: 3 },
    { name: 'Player F', grade: 'G.9', classroom: 'G.9/2', score: 9420, level: 3 },
    { name: 'Player G', grade: 'G.11', classroom: 'G.11/1', score: 9250, level: 3 },
    { name: 'Player H', grade: 'G.8', classroom: 'G.8/1', score: 9180, level: 2 },
    { name: 'Player I', grade: 'G.10', classroom: 'G.10/2', score: 8890, level: 2 },
    { name: 'Player J', grade: 'G.7', classroom: 'G.7/3', score: 8760, level: 2 },
    { name: 'Player K', grade: 'G.9', classroom: 'G.9/1', score: 8420, level: 2 },
    { name: 'Player L', grade: 'G.12', classroom: 'G.12/2', score: 8150, level: 2 },
    { name: 'Player M', grade: 'G.8', classroom: 'G.8/4', score: 8005, level: 1 },
    { name: 'Player N', grade: 'G.7', classroom: 'G.7/1', score: 7650, level: 1 },
    { name: 'Player O', grade: 'G.10', classroom: 'G.10/3', score: 7480, level: 1 },
    { name: 'Player P', grade: 'G.8', classroom: 'G.8/2', score: 7300, level: 1 },
    { name: 'Player Q', grade: 'G.11', classroom: 'G.11/3', score: 7120, level: 1 },
    { name: 'Player R', grade: 'G.9', classroom: 'G.9/3', score: 6980, level: 1 },
    { name: 'Player S', grade: 'G.7', classroom: 'G.7/2', score: 6540, level: 1 },
    { name: 'Player T', grade: 'G.12', classroom: 'G.12/4', score: 6210, level: 1 }
  ].map(row => ({ ...row, school: SCHOOL_NAME }));

  async function fetchLeaderboard({ grade = 'all', classroom = '' } = {}) {
    if (!global.SUPABASE_CONFIGURED) {
      let rows = [...MOCK_DATA];
      if (grade !== 'all') rows = rows.filter(r => r.grade === grade);
      if (classroom) rows = rows.filter(r => r.classroom.toLowerCase().includes(classroom.toLowerCase()));
      return rows.sort((a, b) => b.level - a.level || b.score - a.score);
    }

    let query = sb
      .from('leaderboard_view')
      .select('*')
      .order('player_level', { ascending: false })
      .order('total_score', { ascending: false })
      .order('first_played_at', { ascending: true }) // ties: whoever started accumulating first ranks higher
      .limit(50);
    if (grade !== 'all') query = query.eq('grade', grade);
    if (classroom) query = query.ilike('classroom', `%${classroom}%`);
    const { data, error } = await query;
    if (error) {
      console.error('[GAME24] fetchLeaderboard error', error);
      return [];
    }
    return data.map(row => ({
      id: row.user_id,
      name: row.name,
      grade: row.grade,
      classroom: row.classroom,
      school: row.school,
      score: row.total_score,
      level: row.player_level || 1
    }));
  }

  const prefersReducedMotion = () =>
    global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Counts from `from` to `to`. A fresh row counts up from 0; a live
  // update only rolls the difference, so nothing jumps back to zero.
  function animateCount(el, to, from = 0, duration = 700) {
    if (el._raf) cancelAnimationFrame(el._raf);
    if (prefersReducedMotion() || to === from) {
      el.textContent = to.toLocaleString();
      return;
    }
    const start = performance.now();
    function tick(now) {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3); // ease-out cubic
      el.textContent = Math.round(from + (to - from) * eased).toLocaleString();
      if (progress < 1) el._raf = requestAnimationFrame(tick);
    }
    el._raf = requestAnimationFrame(tick);
  }

  const rowKey = row => row.id || `${row.name}|${row.classroom}`;
  const medal = rank => (rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : String(rank));

  function buildRow(row) {
    const el = document.createElement('div');
    el.dataset.key = rowKey(row);
    el.innerHTML = `
      <div class="rank"></div>
      <div>
        <div class="rank-name"><span class="rank-level"></span><span class="rank-name-text"></span></div>
        <div class="rank-class"></div>
      </div>
      <div class="rank-score">0</div>
    `;
    el._score = 0;
    return el;
  }

  function fillRow(el, row, rank) {
    el.className = `rank-row${rank <= 3 ? ` top-${rank}` : ''}`;
    el.querySelector('.rank').textContent = medal(rank);
    el.querySelector('.rank-level').textContent = `LV.${Number(row.level) || 1}`;
    el.querySelector('.rank-name-text').textContent = row.name;
    el.querySelector('.rank-class').textContent = `${row.classroom || ''} · ${row.school || ''}`;
  }

  // view: a string naming the current filter. Same view → update rows in
  // place (no fade, no rebuild); new view → rebuild with the entry animation.
  function renderLeaderboard(container, rows, view = '') {
    const signature = JSON.stringify(rows.map(r => [rowKey(r), r.score, r.level, r.name, r.classroom]));
    if (container._view === view && container._signature === signature) return; // nothing changed
    const sameView = container._view === view && container._signature !== undefined;
    container._view = view;
    container._signature = signature;

    if (!rows.length) {
      container.innerHTML = '<p class="leaderboard-note">ยังไม่มีข้อมูลผู้เล่นในระดับชั้นนี้</p>';
      return;
    }

    if (!sameView) {
      container.innerHTML = '';
      rows.forEach((row, idx) => {
        const el = buildRow(row);
        fillRow(el, row, idx + 1);
        el.classList.add('rank-enter');
        el.style.animationDelay = `${Math.min(idx, 12) * 45}ms`;
        container.appendChild(el);
        animateCount(el.querySelector('.rank-score'), row.score);
        el._score = row.score;
      });
      return;
    }

    // Live update: reuse each player's row, move it into its new place,
    // and only touch what changed.
    const existing = new Map();
    container.querySelectorAll('.rank-row').forEach(el => existing.set(el.dataset.key, el));
    container.querySelectorAll('.leaderboard-note').forEach(el => el.remove());
    const keep = new Set();
    rows.forEach((row, idx) => {
      const key = rowKey(row);
      keep.add(key);
      let el = existing.get(key);
      const isNew = !el;
      if (isNew) el = buildRow(row);
      fillRow(el, row, idx + 1);
      if (container.children[idx] !== el) container.insertBefore(el, container.children[idx] || null);
      if (el._score !== row.score) {
        animateCount(el.querySelector('.rank-score'), row.score, el._score);
        if (!isNew) {
          el.classList.remove('rank-bump');
          void el.offsetWidth; // restart the highlight
          el.classList.add('rank-bump');
        }
        el._score = row.score;
      }
    });
    existing.forEach((el, key) => { if (!keep.has(key)) el.remove(); });
  }

  global.Leaderboard24 = { SCHOOL_NAME, fetchLeaderboard, renderLeaderboard };
})(window);
