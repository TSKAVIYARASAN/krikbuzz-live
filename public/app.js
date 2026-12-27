'use strict';

(() => {
  const MATCH_ID = new URLSearchParams(location.search).get('matchId') || 'demo';
  const STORAGE_KEY_AUTH = 'krikbuzz_auth_v1';
  const STORAGE_KEY_CACHE = `krikbuzz_cache_${MATCH_ID}_v1`;

  const state = {
    token: null,
    user: null,
    authMode: 'login',
    matchId: MATCH_ID,
    lastSeq: 0,
    scorecard: null,
    balls: [], // newest first in UI
    ballsBySeq: new Map(),
    summaries: [],
    leaderboard: [],
    myPredictions: [],
    chatMessages: [],
    feedFilter: 'all',
    scorecardInnings: 1,
    alertsEnabled: localStorage.getItem('krikbuzz_alerts') === 'true',
    ws: null,
    reconnectAttempts: 0,
    reconnectTimer: null,
  };

  // DOM helper
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatLabel(ball) {
    if (ball.isWicket) return 'W';
    if (ball.extraType === 'wide') return ball.runsTotal > 1 ? `${ball.runsTotal}wd` : 'WD';
    if (ball.extraType === 'noball') return ball.runsBatter > 0 ? `${ball.runsTotal}nb` : 'NB';
    if (ball.extraType === 'bye') return `${ball.runsTotal}b`;
    if (ball.extraType === 'legbye') return `${ball.runsTotal}lb`;
    if (ball.runsTotal === 0) return '•';
    return String(ball.runsTotal);
  }

  function ballClass(ball) {
    if (ball.isWicket) return 'is-wicket';
    if (ball.runsBatter === 6) return 'is-six';
    if (ball.runsBatter === 4) return 'is-four';
    if (ball.extraType) return 'is-extra';
    if (ball.runsTotal === 0) return 'is-dot';
    return '';
  }

  function toast(msg, kind = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${kind === 'wicket' ? 'toast-wicket' : kind === 'warn' ? 'toast-warn' : ''}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 4200);
  }

  function setFeedback(elId, msg, isError = false) {
    const el = $(elId);
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `feedback ${isError ? 'feedback-error' : 'feedback-ok'}`;
    el.textContent = msg;
  }

  // --- Offline Snapshot Persistence (Bonus PWA) ---
  function saveCache() {
    try {
      const payload = {
        lastSeq: state.lastSeq,
        scorecard: state.scorecard,
        balls: state.balls.slice(0, 40),
        summaries: state.summaries,
        savedAt: Date.now(),
      };
      localStorage.setItem(STORAGE_KEY_CACHE, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }

  function loadCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CACHE);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.scorecard) state.scorecard = data.scorecard;
      if (typeof data.lastSeq === 'number') state.lastSeq = data.lastSeq;
      if (Array.isArray(data.balls)) {
        for (const b of data.balls) {
          if (!state.ballsBySeq.has(b.seq)) {
            state.ballsBySeq.set(b.seq, b);
          }
        }
        rebuildBallsList();
      }
      if (Array.isArray(data.summaries)) state.summaries = data.summaries;
    } catch {
      // ignore bad cache
    }
  }

  function rebuildBallsList() {
    state.balls = Array.from(state.ballsBySeq.values()).sort((a, b) => b.seq - a.seq).slice(0, 120);
  }

  function upsertBall(ball) {
    const existed = state.ballsBySeq.has(ball.seq);
    const prev = state.ballsBySeq.get(ball.seq);
    state.ballsBySeq.set(ball.seq, prev ? { ...prev, ...ball } : ball);
    if (ball.seq > state.lastSeq) state.lastSeq = ball.seq;
    rebuildBallsList();
    return !existed;
  }

  // --- Auth Persistence ---
  function loadAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_AUTH);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.token && data.user) {
        state.token = data.token;
        state.user = data.user;
      }
    } catch {}
  }

  function saveAuth(token, user) {
    state.token = token;
    state.user = user;
    if (token && user) {
      localStorage.setItem(STORAGE_KEY_AUTH, JSON.stringify({ token, user }));
    } else {
      localStorage.removeItem(STORAGE_KEY_AUTH);
    }
    renderAuthUI();
    renderPredictionWindow();
    if (token) fetchMyPredictions();
    else {
      state.myPredictions = [];
      renderMyPredictions();
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const resp = await fetch(url, { ...options, headers });
    let data = null;
    try {
      data = await resp.json();
    } catch {}
    if (!resp.ok) {
      const err = new Error(data?.error || `Request failed (${resp.status})`);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // --- Connection Status ---
  function setConnStatus(status) {
    const pill = $('conn-pill');
    const text = $('conn-text');
    pill.className = `conn-pill conn-${status}`;
    if (status === 'live') {
      text.textContent = 'LIVE';
      $('offline-banner').classList.add('hidden');
    } else if (status === 'connecting') {
      text.textContent = 'Syncing';
    } else {
      text.textContent = 'Offline';
      $('offline-banner').classList.remove('hidden');
    }
  }

  // --- Rendering ---
  function renderScoreboard(flashKind = null) {
    const sc = state.scorecard;
    if (!sc) return;

    $('match-title').textContent = sc.title;
    $('match-venue').textContent = sc.venue;
    $('batting-team').textContent = sc.battingTeam;
    $('innings-tag').textContent = `Innings ${sc.currentInnings}`;
    $('score-runs-wkts').textContent = `${sc.runs}/${sc.wickets}`;
    $('score-overs').textContent = `(${sc.overs} ov)`;
    $('stat-crr').textContent = Number(sc.runRate || 0).toFixed(2);
    $('stat-seq').textContent = `#${state.lastSeq}`;

    const liveBadge = $('live-badge');
    if (sc.status === 'completed') {
      liveBadge.textContent = 'FINAL';
      liveBadge.className = 'badge badge-done';
    } else {
      liveBadge.textContent = 'LIVE';
      liveBadge.className = 'badge badge-live';
    }

    if (sc.chaseInfo) {
      $('chase-line').classList.remove('hidden');
      $('chase-line').textContent = `Need ${sc.chaseInfo.needed} runs from ${sc.chaseInfo.ballsRemaining} balls`;
      $('stat-target-box').classList.remove('hidden');
      $('stat-rrr-box').classList.remove('hidden');
      $('stat-target').textContent = String(sc.chaseInfo.target);
      $('stat-rrr').textContent = Number(sc.chaseInfo.requiredRunRate).toFixed(2);
    } else {
      $('chase-line').classList.add('hidden');
      $('stat-target-box').classList.add('hidden');
      $('stat-rrr-box').classList.add('hidden');
    }

    const batterParts = [];
    if (sc.striker) batterParts.push(`${sc.striker}*`);
    if (sc.nonStriker) batterParts.push(sc.nonStriker);
    $('crease-batters').textContent = batterParts.join(' · ') || '—';
    $('crease-bowler').textContent = sc.currentBowler || '—';
    $('crease-pship').textContent = sc.partnership ? `${sc.partnership.runs} (${sc.partnership.balls})` : '0 (0)';

    const chips = sc.currentOverBalls || [];
    $('over-chips').innerHTML = chips.length
      ? chips
          .map((c) => {
            const cls = c.isWicket
              ? 'is-wicket'
              : c.label === '6'
              ? 'is-six'
              : c.label === '4'
              ? 'is-four'
              : c.extraType
              ? 'is-extra'
              : c.runsTotal === 0
              ? 'is-dot'
              : '';
            return `<span class="ball-chip ${cls}">${escapeHtml(c.label)}</span>`;
          })
          .join('')
      : '<span class="muted-small">New over starting…</span>';

    if (sc.resultText) {
      $('result-banner').classList.remove('hidden');
      $('result-banner').textContent = `🏆 ${sc.resultText}`;
    } else {
      $('result-banner').classList.add('hidden');
    }

    if (flashKind) {
      const card = document.querySelector('.scoreboard-card');
      card.classList.remove('flash-wicket', 'flash-boundary');
      void card.offsetWidth;
      card.classList.add(flashKind === 'wicket' ? 'flash-wicket' : 'flash-boundary');
      setTimeout(() => card.classList.remove('flash-wicket', 'flash-boundary'), 900);
    }

    renderPredictionWindow();
    renderFullScorecard();
  }

  function renderSummaries() {
    const section = $('innings-summary-section');
    const list = $('innings-summaries-list');
    if (!state.summaries.length) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    $('summary-source').textContent = state.summaries[state.summaries.length - 1].source || '';
    list.innerHTML = state.summaries
      .map(
        (s) => `
        <div class="summary-block">
          <h3>Innings ${s.innings}: ${escapeHtml(s.team)} — ${escapeHtml(s.scoreText)}</h3>
          <ul>${(s.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul>
        </div>`
      )
      .join('');
  }

  function renderFeed() {
    const el = $('feed-list');
    let list = state.balls;
    if (state.feedFilter === 'boundaries') {
      list = list.filter((b) => b.runsBatter === 4 || b.runsBatter === 6);
    } else if (state.feedFilter === 'wickets') {
      list = list.filter((b) => b.isWicket);
    }

    if (!list.length) {
      el.innerHTML = `<div class="empty-state">${
        state.feedFilter === 'all' ? 'Waiting for first delivery…' : 'No matching deliveries yet.'
      }</div>`;
      return;
    }

    el.innerHTML = list
      .slice(0, 60)
      .map((ball) => {
        const overDisp = `${ball.over - 1}.${ball.legalBall ? ball.ballInOver : `${ball.ballInOver}*`}`;
        const label = formatLabel(ball);
        const cls = ballClass(ball);
        const comm = ball.commentary
          ? `<div class="feed-commentary">${escapeHtml(ball.commentary)}</div>`
          : `<div class="feed-commentary pending">Generating AI commentary…</div>`;
        return `
          <article class="feed-item ${cls}">
            <div class="feed-meta">
              <span class="feed-over">${escapeHtml(overDisp)}</span>
              <span class="ball-chip ${cls}">${escapeHtml(label)}</span>
            </div>
            <div class="feed-body">
              <div class="feed-headline">
                <span>${escapeHtml(ball.bowler)} to ${escapeHtml(ball.batter)}</span>
                <span class="feed-seq">#${ball.seq}</span>
              </div>
              ${comm}
            </div>
          </article>`;
      })
      .join('');
  }

  function renderFullScorecard() {
    const body = $('scorecard-body');
    const sc = state.scorecard;
    if (!sc) return;

    const inn = state.scorecardInnings === 2 ? sc.innings2 : sc.innings1;
    if (!inn || inn.ballCount === 0) {
      body.innerHTML = `<div class="card"><div class="empty-state">Innings ${state.scorecardInnings} hasn't started yet.</div></div>`;
      return;
    }

    const batRows = inn.battingCard
      .map(
        (b) => `
        <tr>
          <td>
            <strong>${escapeHtml(b.name)}${!b.out && b.name === inn.striker ? '*' : ''}</strong>
            <span class="dismissal-note">${escapeHtml(b.dismissal)}</span>
          </td>
          <td><strong>${b.runs}</strong></td>
          <td>${b.balls}</td>
          <td>${b.fours}</td>
          <td>${b.sixes}</td>
          <td>${Number(b.strikeRate).toFixed(1)}</td>
        </tr>`
      )
      .join('');

    const bowlRows = inn.bowlingCard
      .map(
        (bw) => `
        <tr>
          <td><strong>${escapeHtml(bw.name)}</strong></td>
          <td>${escapeHtml(bw.overs)}</td>
          <td>${bw.runs}</td>
          <td><strong>${bw.wickets}</strong></td>
          <td>${Number(bw.economy).toFixed(2)}</td>
        </tr>`
      )
      .join('');

    const fow = inn.fallOfWickets.length
      ? inn.fallOfWickets.map((f) => `${f.wicket}-${f.runs} (${escapeHtml(f.player)}, ${f.overs})`).join(' · ')
      : 'No wickets fallen yet.';

    body.innerHTML = `
      <div class="card">
        <div class="panel-header">
          <h3>${escapeHtml(inn.battingTeam)} Batting</h3>
          <span><strong>${inn.runs}/${inn.wickets}</strong> (${inn.overs} ov)</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
            <tbody>${batRows}</tbody>
          </table>
        </div>
        <div class="extras-line">Extras: <strong>${inn.extras.total}</strong> (wd ${inn.extras.wides}, nb ${inn.extras.noballs}, b ${inn.extras.byes}, lb ${inn.extras.legbyes})</div>
      </div>

      <div class="card">
        <h3>${escapeHtml(inn.bowlingTeam)} Bowling</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Bowler</th><th>O</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
            <tbody>${bowlRows}</tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h3>Fall of Wickets</h3>
        <div class="fow-line">${fow}</div>
      </div>`;
  }

  function renderPredictionWindow() {
    const info = $('predict-window-info');
    const authNote = $('predict-auth-note');
    const buttons = document.querySelectorAll('.bucket-btn');
    const pw = state.scorecard?.predictionWindow;

    if (!state.user) authNote.classList.remove('hidden');
    else authNote.classList.add('hidden');

    if (!pw || !pw.open || !pw.nextOver) {
      info.textContent = 'Predictions are currently locked between innings or after match end.';
      buttons.forEach((b) => (b.disabled = true));
      return;
    }

    const alreadyPredicted = state.myPredictions.find(
      (p) => p.innings === pw.innings && p.over === pw.nextOver
    );

    if (alreadyPredicted) {
      info.textContent = `Locked in! You predicted ${alreadyPredicted.bucket} runs for Innings ${pw.innings}, Over ${pw.nextOver}.`;
      buttons.forEach((b) => (b.disabled = true));
    } else {
      info.textContent = `Open now: Predict runs in Innings ${pw.innings}, Over ${pw.nextOver} (locks automatically on the first ball of Over ${pw.nextOver}).`;
      buttons.forEach((b) => (b.disabled = !state.user));
    }
  }

  function renderMyPredictions() {
    const el = $('my-predictions-list');
    if (!state.user) {
      el.innerHTML = '<div class="empty-state">Sign in to track your predictions.</div>';
      return;
    }
    if (!state.myPredictions.length) {
      el.innerHTML = '<div class="empty-state">No predictions yet for this match. Pick a bucket above!</div>';
      return;
    }
    el.innerHTML = [...state.myPredictions]
      .reverse()
      .map((p) => {
        const badge =
          p.status === 'pending'
            ? '<span class="pts-pill pts-pending">Pending</span>'
            : `<span class="pts-pill pts-${p.points}">+${p.points} pts</span>`;
        const detail =
          p.status === 'scored' ? ` · Actual: ${p.actualRuns} runs (${p.actualBucket})` : ' · Waiting for over end';
        return `
          <div class="list-row">
            <div>
              <strong>Inn ${p.innings}, Over ${p.over}</strong> — Predicted <strong>${escapeHtml(p.bucket)}</strong>
              <div class="muted-small">${escapeHtml(detail)}</div>
            </div>
            ${badge}
          </div>`;
      })
      .join('');
    renderPredictionWindow();
  }

  function renderLeaderboard() {
    const el = $('leaderboard-list');
    if (!state.leaderboard.length) {
      el.innerHTML = '<div class="empty-state">No predictions on the board yet. Make your pick!</div>';
      return;
    }
    el.innerHTML = state.leaderboard
      .map((row) => {
        const medal = row.rank === 1 ? '🥇' : row.rank === 2 ? '🥈' : row.rank === 3 ? '🥉' : `#${row.rank}`;
        return `
          <div class="list-row">
            <div>
              <strong>${medal} ${escapeHtml(row.name)}</strong>
              <div class="muted-small">${row.exactHits} exact · ${row.adjacentHits} adjacent · ${row.totalPredictions} picks</div>
            </div>
            <span class="pts-pill pts-10">${row.points} pts</span>
          </div>`;
      })
      .join('');
  }

  function renderChat() {
    const el = $('chat-messages');
    if (!state.chatMessages.length) {
      el.innerHTML = '<div class="empty-state">No messages yet. Say hi to the stadium!</div>';
      return;
    }
    el.innerHTML = state.chatMessages
      .map((m) => {
        const mine = state.user && m.userId === state.user.id;
        const time = new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const roleTag = m.userRole === 'admin' ? ' <span class="role-badge">admin</span>' : '';
        return `
          <div class="chat-bubble ${mine ? 'mine' : ''}">
            <div class="chat-head">
              <span class="chat-author">${escapeHtml(m.userName)}${roleTag}</span>
              <span>${escapeHtml(time)}</span>
            </div>
            <div>${escapeHtml(m.text)}</div>
          </div>`;
      })
      .join('');
    el.scrollTop = el.scrollHeight;
  }

  function renderAuthUI() {
    const btn = $('auth-btn');
    const adminPanel = $('admin-panel');
    if (state.user) {
      btn.textContent = state.user.name.split(' ')[0];
      $('auth-forms').classList.add('hidden');
      $('auth-logged-in').classList.remove('hidden');
      $('auth-user-name').textContent = state.user.name;
      $('auth-user-email').textContent = state.user.email;
      $('auth-user-role').textContent = state.user.role;
      adminPanel.classList.toggle('hidden', state.user.role !== 'admin');
    } else {
      btn.textContent = 'Sign in';
      $('auth-forms').classList.remove('hidden');
      $('auth-logged-in').classList.add('hidden');
      adminPanel.classList.add('hidden');
    }
  }

  // --- Data fetching ---
  async function fetchInitialData() {
    try {
      const [matchRes, leaderRes, chatRes] = await Promise.all([
        apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}`),
        apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/leaderboard`),
        apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/chat?limit=50`),
      ]);
      if (matchRes.scorecard) {
        state.scorecard = matchRes.scorecard;
        state.summaries = matchRes.summaries || [];
        (matchRes.scorecard.recentBalls || []).forEach((b) => upsertBall(b));
        renderScoreboard();
        renderSummaries();
        renderFeed();
      }
      state.leaderboard = leaderRes.leaderboard || [];
      renderLeaderboard();
      state.chatMessages = chatRes.messages || [];
      renderChat();
      if (state.token) await fetchMyPredictions();
      saveCache();
    } catch {
      setConnStatus('offline');
    }
  }

  async function fetchLeaderboard() {
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/leaderboard`);
      state.leaderboard = res.leaderboard || [];
      renderLeaderboard();
    } catch {}
  }

  async function fetchMyPredictions() {
    if (!state.token) return;
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/predictions/me`);
      state.myPredictions = res.predictions || [];
      renderMyPredictions();
    } catch {}
  }

  // --- WebSocket with Ordered Replay Catch-up ---
  function connectWebSocket() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    setConnStatus('connecting');

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const since = state.lastSeq || 0;
    const url = `${proto}//${location.host}/ws?matchId=${encodeURIComponent(state.matchId)}&since=${since}`;
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectAttempts = 0;
      setConnStatus('live');
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        if (msg.scorecard) {
          state.scorecard = msg.scorecard;
          renderScoreboard();
        }
        if (Array.isArray(msg.summaries)) {
          state.summaries = msg.summaries;
          renderSummaries();
        }
      } else if (msg.type === 'replay_complete') {
        if (msg.replayedCount > 0) {
          const banner = $('replay-banner');
          banner.textContent = `Reconnected & caught up on ${msg.replayedCount} missed ball${msg.replayedCount === 1 ? '' : 's'} in exact order (up to #${msg.lastSeq}).`;
          banner.classList.remove('hidden');
          setTimeout(() => banner.classList.add('hidden'), 5000);
        }
        saveCache();
      } else if (msg.type === 'ball') {
        const isNew = upsertBall(msg.ball);
        if (msg.scorecard) state.scorecard = msg.scorecard;
        let flash = null;
        if (isNew && !msg.replayed) {
          if (msg.ball.isWicket) {
            flash = 'wicket';
            toast(`WICKET! ${msg.ball.dismissedPlayer || msg.ball.batter} is ${msg.ball.wicketType || 'out'}!`, 'wicket');
            notifyWicket(msg.ball);
          } else if (msg.ball.runsBatter === 6) {
            flash = 'boundary';
            toast(`SIX! ${msg.ball.batter} launches it!`, 'info');
          }
        }
        renderScoreboard(flash);
        renderFeed();
        saveCache();
      } else if (msg.type === 'commentary') {
        const existing = state.ballsBySeq.get(msg.seq);
        if (existing) {
          existing.commentary = msg.commentary;
          existing.commentarySource = msg.source;
          rebuildBallsList();
          renderFeed();
          saveCache();
        }
      } else if (msg.type === 'leaderboard') {
        state.leaderboard = msg.leaderboard || [];
        renderLeaderboard();
        if (msg.overScored?.scoredCount > 0) {
          toast(`Over ${msg.overScored.over} scored (${msg.overScored.actualRuns} runs)! Leaderboard updated.`, 'info');
          fetchMyPredictions();
        }
      } else if (msg.type === 'chat') {
        if (msg.message && !state.chatMessages.some((m) => m.id === msg.message.id)) {
          state.chatMessages.push(msg.message);
          if (state.chatMessages.length > 100) state.chatMessages.shift();
          renderChat();
        }
      } else if (msg.type === 'innings_summary') {
        if (msg.summary) {
          state.summaries = state.summaries.filter((s) => s.innings !== msg.summary.innings);
          state.summaries.push(msg.summary);
          state.summaries.sort((a, b) => a.innings - b.innings);
          renderSummaries();
          toast(`Innings ${msg.summary.innings} AI summary ready!`, 'info');
          saveCache();
        }
      } else if (msg.type === 'match_reset') {
        state.ballsBySeq.clear();
        state.balls = [];
        state.summaries = [];
        state.scorecard = msg.scorecard;
        renderScoreboard();
        renderSummaries();
        renderFeed();
        fetchMyPredictions();
        toast(msg.message || 'New match started!', 'info');
        saveCache();
      }
    });

    ws.addEventListener('close', () => {
      if (state.ws !== ws) return;
      setConnStatus('offline');
      const delay = Math.min(10000, 1000 * Math.pow(1.6, state.reconnectAttempts++));
      state.reconnectTimer = setTimeout(connectWebSocket, delay);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  // --- Bonus: Wicket Push Notifications ---
  function renderAlertsButton() {
    const btn = $('alerts-btn');
    btn.setAttribute('aria-pressed', String(state.alertsEnabled));
    btn.title = state.alertsEnabled ? 'Wicket alerts ON (click to mute)' : 'Enable wicket push notifications';
  }

  function notifyWicket(ball) {
    if (!state.alertsEnabled || !('Notification' in window) || Notification.permission !== 'granted') return;
    new Notification('WICKET on Krikbuzz Live!', {
      body: `${ball.dismissedPlayer || ball.batter} (${ball.wicketType || 'out'}) b ${ball.bowler}`,
      icon: '/icons/icon.svg',
      tag: `wicket-${ball.seq}`,
    });
  }

  $('alerts-btn').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      toast('Push notifications are not supported in this browser.', 'warn');
      return;
    }
    if (!state.alertsEnabled) {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        state.alertsEnabled = true;
        localStorage.setItem('krikbuzz_alerts', 'true');
        toast('Wicket push notifications enabled!');
      } else {
        toast('Notification permission denied.', 'warn');
      }
    } else {
      state.alertsEnabled = false;
      localStorage.setItem('krikbuzz_alerts', 'false');
      toast('Wicket push notifications muted.');
    }
    renderAlertsButton();
  });

  // --- UI Event Wiring ---
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('hidden', p.id !== `panel-${target}`);
      });
      if (target === 'leaders') fetchLeaderboard();
      if (target === 'predict' && state.token) fetchMyPredictions();
    });
  });

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.feedFilter = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderFeed();
    });
  });

  document.querySelectorAll('[data-sc-inn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.scorecardInnings = Number(btn.dataset.scInn);
      document.querySelectorAll('[data-sc-inn]').forEach((b) => b.classList.toggle('active', b === btn));
      renderFullScorecard();
    });
  });

  // Prediction buttons
  document.querySelectorAll('.bucket-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.token) {
        openAuthModal('login');
        return;
      }
      const pw = state.scorecard?.predictionWindow;
      if (!pw || !pw.open || !pw.nextOver) return;
      try {
        const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/predictions`, {
          method: 'POST',
          body: JSON.stringify({
            innings: pw.innings,
            over: pw.nextOver,
            bucket: btn.dataset.bucket,
          }),
        });
        state.myPredictions.push(res.prediction);
        renderMyPredictions();
        setFeedback('predict-feedback', `Prediction saved: ${res.prediction.bucket} runs for Innings ${res.prediction.innings}, Over ${res.prediction.over}!`, false);
      } catch (err) {
        setFeedback('predict-feedback', err.message, true);
      }
    });
  });

  $('refresh-leaders-btn').addEventListener('click', fetchLeaderboard);

  // Fan chat
  $('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.token) {
      openAuthModal('login');
      return;
    }
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;
    $('chat-send-btn').disabled = true;
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      input.value = '';
      setFeedback('chat-feedback', '');
      if (res.message && !state.chatMessages.some((m) => m.id === res.message.id)) {
        state.chatMessages.push(res.message);
        renderChat();
      }
    } catch (err) {
      setFeedback('chat-feedback', err.message, true);
    } finally {
      $('chat-send-btn').disabled = false;
      input.focus();
    }
  });

  // Ask the match AI
  function appendAskMessage(kind, text, meta = '', refused = false) {
    const history = $('ask-history');
    const empty = history.querySelector('.empty-state');
    if (empty) empty.remove();
    const div = document.createElement('div');
    if (kind === 'q') {
      div.className = 'ask-bubble-q';
      div.textContent = text;
    } else {
      div.className = `ask-bubble-a ${refused ? 'refused' : ''}`;
      div.innerHTML = `<div>${escapeHtml(text)}</div><div class="ask-meta">${escapeHtml(meta)}</div>`;
    }
    history.appendChild(div);
    history.scrollTop = history.scrollHeight;
  }

  async function submitAsk(question) {
    const q = question.trim();
    if (!q) return;
    appendAskMessage('q', q);
    $('ask-input').value = '';
    $('ask-send-btn').disabled = true;
    try {
      const res = await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: q }),
      });
      const label = res.refused ? `Refused · ${res.source}` : `Grounded · ${res.source}`;
      appendAskMessage('a', res.answer, label, res.refused);
      if ($('speak-toggle').checked && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(res.answer));
      }
    } catch (err) {
      appendAskMessage('a', `Error: ${err.message}`, 'failed', true);
    } finally {
      $('ask-send-btn').disabled = false;
    }
  }

  $('ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitAsk($('ask-input').value);
  });

  document.querySelectorAll('[data-prompt]').forEach((chip) => {
    chip.addEventListener('click', () => submitAsk(chip.dataset.prompt));
  });

  // Bonus: Voice "Ask the match" via Web Speech API
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  $('voice-btn').addEventListener('click', () => {
    if (!SpeechRec) {
      toast('Voice input requires Chrome/Edge Web Speech API.', 'warn');
      return;
    }
    if (recognition) {
      recognition.stop();
      recognition = null;
      $('voice-btn').classList.remove('listening');
      return;
    }
    recognition = new SpeechRec();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    $('voice-btn').classList.add('listening');
    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      $('ask-input').value = transcript;
      submitAsk(transcript);
    };
    recognition.onerror = () => {
      toast('Could not hear voice clearly. Try again.', 'warn');
    };
    recognition.onend = () => {
      $('voice-btn').classList.remove('listening');
      recognition = null;
    };
    recognition.start();
  });

  // Admin simulator controls
  document.querySelectorAll('[data-sim]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const outcome = btn.dataset.sim || undefined;
        await apiFetch(`/api/matches/${encodeURIComponent(state.matchId)}/simulate`, {
          method: 'POST',
          body: JSON.stringify(outcome ? { outcome } : {}),
        });
      } catch (err) {
        toast(err.message, 'warn');
      }
    });
  });

  // Auth modal
  function openAuthModal(mode = 'login') {
    state.authMode = mode;
    updateAuthModalMode();
    $('auth-error').classList.add('hidden');
    $('auth-modal').classList.remove('hidden');
  }

  function closeAuthModal() {
    $('auth-modal').classList.add('hidden');
  }

  function updateAuthModalMode() {
    const isSignup = state.authMode === 'signup';
    document.querySelectorAll('.auth-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.authMode === state.authMode);
    });
    $('auth-name-group').classList.toggle('hidden', !isSignup);
    $('auth-name').required = isSignup;
    $('auth-submit-btn').textContent = isSignup ? 'Create account' : 'Log in';
  }

  $('auth-btn').addEventListener('click', () => openAuthModal('login'));
  $('auth-close-btn').addEventListener('click', closeAuthModal);
  $('auth-modal').addEventListener('click', (e) => {
    if (e.target === $('auth-modal')) closeAuthModal();
  });
  document.querySelectorAll('[data-open-auth]').forEach((b) => {
    b.addEventListener('click', () => openAuthModal('login'));
  });
  document.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.authMode = tab.dataset.authMode;
      updateAuthModalMode();
      $('auth-error').classList.add('hidden');
    });
  });

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const isSignup = state.authMode === 'signup';
    const payload = {
      email: $('auth-email').value.trim(),
      password: $('auth-password').value,
    };
    if (isSignup) payload.name = $('auth-name').value.trim();

    try {
      const res = await apiFetch(isSignup ? '/api/auth/signup' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      saveAuth(res.token, res.user);
      closeAuthModal();
      toast(`Welcome, ${res.user.name}!`);
    } catch (err) {
      setFeedback('auth-error', err.message, true);
    }
  });

  $('logout-btn').addEventListener('click', () => {
    saveAuth(null, null);
    closeAuthModal();
    toast('Signed out.');
  });

  // --- Register PWA Service Worker ---
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  window.addEventListener('offline', () => setConnStatus('offline'));
  window.addEventListener('online', () => connectWebSocket());

  // --- Boot ---
  loadAuth();
  loadCache();
  renderAuthUI();
  renderAlertsButton();
  renderScoreboard();
  renderSummaries();
  renderFeed();
  fetchInitialData();
  connectWebSocket();
})();
