/* statusbar.js — the player's own status strip on the CHALLENGE page:
   playing / ready / finished, season total, school rank and class rank.
   Totals come from public.leaderboard_view, which already includes the
   game in progress (submit-answer adds points as each answer is checked).
   Rank uses the leaderboard's order: level, then total, then who started
   first. Refreshes when the on-screen score changes and every 15 s. */
(function (global) {
  function StatusBar24(el, user) {
    this.el = el;
    this.user = user;
    this.busy = false;
    this.last = null;
  }

  StatusBar24.prototype.state = function () {
    const shown = id => {
      const p = document.getElementById(id);
      return p && !p.classList.contains('hidden');
    };
    if (shown('game-panel')) return { cls: 'on', text: '🟢 กำลังเล่น' };
    if (shown('complete-panel')) return { cls: 'done', text: '🏁 จบเกมแล้ว' };
    return { cls: 'ready', text: '⏸ พร้อมเล่น' };
  };

  // Players ranked above (level, total, first_played_at) in the leaderboard order.
  function aheadFilter(me) {
    const L = Number(me.player_level) || 1;
    const S = Number(me.total_score) || 0;
    const F = me.first_played_at;
    return `player_level.gt.${L},` +
      `and(player_level.eq.${L},total_score.gt.${S}),` +
      `and(player_level.eq.${L},total_score.eq.${S},first_played_at.lt."${F}")`;
  }

  StatusBar24.prototype.fetch = async function () {
    const uid = this.user.id;
    // players active in the last ~90 s (needs the live_players function;
    // if it isn't installed yet the bar simply leaves this part out)
    const online = sb.rpc('live_players', { p_minutes: 2 }).then(({ data, error: e }) => {
      if (e || !data) return null;
      const now = Date.now();
      return data.filter(p => (now - Date.parse(p.last_active)) / 1000 <= 90).length;
    }, () => null);

    const { data: me, error } = await sb.from('leaderboard_view')
      .select('total_score, player_level, first_played_at, classroom')
      .eq('user_id', uid).maybeSingle();
    if (error) throw error;
    if (!me) return { none: true, online: await online };

    const count = q => q.then(({ count: c, error: e }) => { if (e) throw e; return c || 0; });
    const head = () => sb.from('leaderboard_view').select('user_id', { count: 'exact', head: true });
    const cls = me.classroom || '';
    const [aheadAll, totalAll, aheadClass, totalClass] = await Promise.all([
      count(head().or(aheadFilter(me))),
      count(head()),
      cls ? count(head().eq('classroom', cls).or(aheadFilter(me))) : Promise.resolve(0),
      cls ? count(head().eq('classroom', cls)) : Promise.resolve(0)
    ]);
    return {
      total: Number(me.total_score) || 0,
      level: Number(me.player_level) || 1,
      rank: aheadAll + 1, of: totalAll,
      classroom: cls, classRank: aheadClass + 1, classOf: totalClass,
      online: await online
    };
  };

  StatusBar24.prototype.paint = function (info) {
    const esc = s => UI24.escapeHtml(s == null ? '' : String(s));
    const st = this.state();
    const name = this.user.profile ? this.user.profile.name : '';
    let body;
    if (!info) {
      body = '<span class="sb-item sb-muted">กำลังโหลดคะแนน...</span>';
    } else if (info.none) {
      body = '<span class="sb-item sb-muted">ยังไม่มีคะแนนในซีซันนี้ — ตอบถูกข้อแรกแล้วจะขึ้นอันดับ</span>';
    } else {
      const prev = this.last && !this.last.none ? this.last : null;
      const up = prev && info.rank < prev.rank;
      body = `
        <span class="sb-item"><small>เลเวล</small><b>LV.${info.level}</b></span>
        <span class="sb-item"><small>คะแนนรวม</small><b class="sb-total">${info.total.toLocaleString()}</b></span>
        <span class="sb-item${up ? ' sb-up' : ''}"><small>อันดับโรงเรียน</small><b>#${info.rank}</b><small>/${info.of}</small>${up ? '<span class="sb-arrow">▲</span>' : ''}</span>
        ${info.classroom ? `<span class="sb-item"><small>อันดับห้อง ${esc(info.classroom)}</small><b>#${info.classRank}</b><small>/${info.classOf}</small></span>` : ''}`;
    }
    if (info && info.online != null) {
      body += `<a class="sb-item sb-online" href="live" title="ดูว่าใครกำลังเล่น">👥 ออนไลน์ <b>${info.online}</b> คน</a>`;
    }
    this.el.className = `status-bar sb-${st.cls}`;
    this.el.innerHTML = `<span class="sb-state">${st.text}</span><span class="sb-name">${esc(name)}</span>${body}`;
  };

  StatusBar24.prototype.refresh = async function () {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      const info = await this.fetch();
      this.paint(info);
      this.last = info;
    } catch (e) {
      console.error('[GAME24] status bar', e);
      this.paint(this.last); // keep showing the last good numbers
    } finally {
      this.busy = false;
      if (this.again) { this.again = false; this.refresh(); }
    }
  };

  StatusBar24.prototype.start = function () {
    this.paint(null);
    this.refresh();

    // Score on screen changed → points were just saved; re-read shortly after.
    const scoreEl = document.getElementById('score-value');
    let t;
    if (scoreEl) {
      new MutationObserver(() => {
        clearTimeout(t);
        t = setTimeout(() => this.refresh(), 1200);
      }).observe(scoreEl, { childList: true, characterData: true, subtree: true });
    }
    // Panel switches (start / finish) → update the state label right away.
    ['setup-panel', 'game-panel', 'complete-panel'].forEach(id => {
      const p = document.getElementById(id);
      if (p) new MutationObserver(() => this.paint(this.last)).observe(p, { attributes: true, attributeFilter: ['class'] });
    });
    setInterval(() => { if (!document.hidden) this.refresh(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.refresh(); });
  };

  global.StatusBar24 = StatusBar24;
})(window);
