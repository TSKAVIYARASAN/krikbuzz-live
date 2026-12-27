'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan' CHECK(role IN ('fan', 'admin')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'T20',
      venue TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      toss TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      max_overs INTEGER NOT NULL DEFAULT 20,
      current_innings INTEGER NOT NULL DEFAULT 1,
      target INTEGER,
      edition INTEGER NOT NULL DEFAULT 1,
      result_text TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS balls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      edition INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      legal_ball INTEGER NOT NULL,
      batter TEXT NOT NULL,
      non_striker TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs_batter INTEGER NOT NULL DEFAULT 0,
      runs_extras INTEGER NOT NULL DEFAULT 0,
      runs_total INTEGER NOT NULL DEFAULT 0,
      extra_type TEXT,
      is_wicket INTEGER NOT NULL DEFAULT 0,
      wicket_type TEXT,
      dismissed_player TEXT,
      is_boundary INTEGER NOT NULL DEFAULT 0,
      commentary TEXT,
      commentary_source TEXT,
      event_time TEXT NOT NULL,
      UNIQUE(match_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
    CREATE INDEX IF NOT EXISTS idx_balls_match_edition ON balls(match_id, edition, seq);
    CREATE INDEX IF NOT EXISTS idx_balls_match_innings_over ON balls(match_id, edition, innings, over_num);

    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      edition INTEGER NOT NULL DEFAULT 1,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
      actual_runs INTEGER,
      actual_bucket TEXT,
      points INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'scored')),
      created_at TEXT NOT NULL,
      scored_at TEXT,
      UNIQUE(match_id, edition, user_id, innings, over_num)
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_match_status ON predictions(match_id, status);
    CREATE INDEX IF NOT EXISTS idx_predictions_user ON predictions(user_id, match_id);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_match_id ON chat_messages(match_id, id);

    CREATE TABLE IF NOT EXISTS innings_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      edition INTEGER NOT NULL DEFAULT 1,
      innings INTEGER NOT NULL,
      team TEXT NOT NULL,
      score_text TEXT NOT NULL,
      highlights_json TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(match_id, edition, innings)
    );
  `);

  function mapBallRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      seq: row.seq,
      edition: row.edition,
      innings: row.innings,
      overNum: row.over_num, // 0-indexed over index (0 = over 1)
      over: row.over_num + 1, // 1-indexed over number for display/predictions
      ballInOver: row.ball_in_over,
      legalBall: Boolean(row.legal_ball),
      batter: row.batter,
      nonStriker: row.non_striker,
      bowler: row.bowler,
      runsBatter: row.runs_batter,
      runsExtras: row.runs_extras,
      runsTotal: row.runs_total,
      runs: row.runs_total,
      extraType: row.extra_type || null,
      isWicket: Boolean(row.is_wicket),
      wicketType: row.wicket_type || null,
      dismissedPlayer: row.dismissed_player || null,
      isBoundary: Boolean(row.is_boundary),
      commentary: row.commentary || null,
      commentarySource: row.commentary_source || null,
      eventTime: row.event_time,
    };
  }

  function mapMatchRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      format: row.format,
      venue: row.venue,
      teamA: row.team_a,
      teamB: row.team_b,
      toss: row.toss,
      status: row.status,
      maxOvers: row.max_overs,
      currentInnings: row.current_innings,
      target: row.target,
      edition: row.edition,
      resultText: row.result_text || null,
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  const stmts = {
    getMatch: db.prepare('SELECT * FROM matches WHERE id = ?'),
    listMatches: db.prepare('SELECT * FROM matches ORDER BY id = \'demo\' DESC, updated_at DESC'),
    insertMatch: db.prepare(`
      INSERT INTO matches (id, title, format, venue, team_a, team_b, toss, status, max_overs, current_innings, target, edition, result_text, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateMatchState: db.prepare(`
      UPDATE matches SET status = ?, current_innings = ?, target = ?, edition = ?, result_text = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `),
    getLatestSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?'),
    insertBall: db.prepare(`
      INSERT INTO balls (
        match_id, seq, edition, innings, over_num, ball_in_over, legal_ball,
        batter, non_striker, bowler, runs_batter, runs_extras, runs_total,
        extra_type, is_wicket, wicket_type, dismissed_player, is_boundary,
        commentary, commentary_source, event_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getBallsSince: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC'),
    getBallsSinceLimited: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'),
    getEditionBalls: db.prepare('SELECT * FROM balls WHERE match_id = ? AND edition = ? ORDER BY seq ASC'),
    updateBallCommentary: db.prepare('UPDATE balls SET commentary = ?, commentary_source = ? WHERE match_id = ? AND seq = ?'),
    getSummaries: db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? AND edition = ? ORDER BY innings ASC'),
    upsertSummary: db.prepare(`
      INSERT INTO innings_summaries (match_id, edition, innings, team, score_text, highlights_json, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(match_id, edition, innings) DO UPDATE SET
        score_text = excluded.score_text,
        highlights_json = excluded.highlights_json,
        source = excluded.source
    `),
    insertChat: db.prepare(`
      INSERT INTO chat_messages (match_id, user_id, user_name, user_role, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    getRecentChat: db.prepare(`
      SELECT id, match_id, user_id, user_name, user_role, text, created_at
      FROM chat_messages
      WHERE match_id = ?
      ORDER BY id DESC
      LIMIT ?
    `),
    getUserByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    getUserById: db.prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?'),
    insertUser: db.prepare(`
      INSERT INTO users (email, name, password_hash, role, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
  };

  return {
    raw: db,
    close() {
      db.close();
    },
    getMatch(id) {
      return mapMatchRow(stmts.getMatch.get(id));
    },
    listMatches() {
      return stmts.listMatches.all().map(mapMatchRow);
    },
    createMatch(match) {
      const now = new Date().toISOString();
      stmts.insertMatch.run(
        match.id,
        match.title,
        match.format || 'T20',
        match.venue,
        match.teamA,
        match.teamB,
        match.toss,
        match.status || 'live',
        match.maxOvers || 20,
        match.currentInnings || 1,
        match.target ?? null,
        match.edition || 1,
        match.resultText || null,
        JSON.stringify(match.metadata || {}),
        now,
        now
      );
      return this.getMatch(match.id);
    },
    updateMatchState(id, patch) {
      const now = new Date().toISOString();
      stmts.updateMatchState.run(
        patch.status,
        patch.currentInnings,
        patch.target ?? null,
        patch.edition,
        patch.resultText || null,
        JSON.stringify(patch.metadata || {}),
        now,
        id
      );
      return this.getMatch(id);
    },
    getLatestSeq(matchId) {
      const row = stmts.getLatestSeq.get(matchId);
      return row ? row.max_seq : 0;
    },
    insertBall(ball) {
      const eventTime = ball.eventTime || new Date().toISOString();
      const seq = this.getLatestSeq(ball.matchId) + 1;
      const result = stmts.insertBall.run(
        ball.matchId,
        seq,
        ball.edition || 1,
        ball.innings,
        ball.overNum,
        ball.ballInOver,
        ball.legalBall ? 1 : 0,
        ball.batter,
        ball.nonStriker,
        ball.bowler,
        ball.runsBatter || 0,
        ball.runsExtras || 0,
        ball.runsTotal || 0,
        ball.extraType || null,
        ball.isWicket ? 1 : 0,
        ball.wicketType || null,
        ball.dismissedPlayer || null,
        ball.isBoundary ? 1 : 0,
        ball.commentary || null,
        ball.commentarySource || null,
        eventTime
      );
      return mapBallRow({
        id: Number(result.lastInsertRowid),
        match_id: ball.matchId,
        seq,
        edition: ball.edition || 1,
        innings: ball.innings,
        over_num: ball.overNum,
        ball_in_over: ball.ballInOver,
        legal_ball: ball.legalBall ? 1 : 0,
        batter: ball.batter,
        non_striker: ball.nonStriker,
        bowler: ball.bowler,
        runs_batter: ball.runsBatter || 0,
        runs_extras: ball.runsExtras || 0,
        runs_total: ball.runsTotal || 0,
        extra_type: ball.extraType || null,
        is_wicket: ball.isWicket ? 1 : 0,
        wicket_type: ball.wicketType || null,
        dismissed_player: ball.dismissedPlayer || null,
        is_boundary: ball.isBoundary ? 1 : 0,
        commentary: ball.commentary || null,
        commentary_source: ball.commentarySource || null,
        event_time: eventTime,
      });
    },
    getBallsSince(matchId, sinceSeq = 0, limit = null) {
      const safeSince = Math.max(0, Number.parseInt(sinceSeq, 10) || 0);
      const rows = limit
        ? stmts.getBallsSinceLimited.all(matchId, safeSince, limit)
        : stmts.getBallsSince.all(matchId, safeSince);
      return rows.map(mapBallRow);
    },
    getEditionBalls(matchId, edition) {
      return stmts.getEditionBalls.all(matchId, edition).map(mapBallRow);
    },
    updateBallCommentary(matchId, seq, commentary, source) {
      stmts.updateBallCommentary.run(commentary, source, matchId, seq);
    },
    getInningsSummaries(matchId, edition) {
      return stmts.getSummaries.all(matchId, edition).map((r) => ({
        innings: r.innings,
        team: r.team,
        scoreText: r.score_text,
        highlights: JSON.parse(r.highlights_json),
        source: r.source,
        createdAt: r.created_at,
      }));
    },
    saveInningsSummary({ matchId, edition, innings, team, scoreText, highlights, source }) {
      const createdAt = new Date().toISOString();
      stmts.upsertSummary.run(
        matchId,
        edition,
        innings,
        team,
        scoreText,
        JSON.stringify(highlights),
        source,
        createdAt
      );
      return { matchId, edition, innings, team, scoreText, highlights, source, createdAt };
    },
    insertChatMessage({ matchId, userId, userName, userRole, text }) {
      const createdAt = new Date().toISOString();
      const res = stmts.insertChat.run(matchId, userId, userName, userRole, text, createdAt);
      return {
        id: Number(res.lastInsertRowid),
        matchId,
        userId,
        userName,
        userRole,
        text,
        createdAt,
      };
    },
    getRecentChatMessages(matchId, limit = 50) {
      return stmts.getRecentChat.all(matchId, limit).reverse().map((r) => ({
        id: r.id,
        matchId: r.match_id,
        userId: r.user_id,
        userName: r.user_name,
        userRole: r.user_role,
        text: r.text,
        createdAt: r.created_at,
      }));
    },
    getUserByEmail(email) {
      return stmts.getUserByEmail.get(String(email).trim().toLowerCase()) || null;
    },
    getUserById(id) {
      return stmts.getUserById.get(id) || null;
    },
    createUser({ email, name, passwordHash, role = 'fan' }) {
      const createdAt = new Date().toISOString();
      const normalized = String(email).trim().toLowerCase();
      const res = stmts.insertUser.run(normalized, String(name).trim(), passwordHash, role, createdAt);
      return {
        id: Number(res.lastInsertRowid),
        email: normalized,
        name: String(name).trim(),
        role,
        createdAt,
      };
    },
  };
}

module.exports = { createDatabase };
