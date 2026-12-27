'use strict';

const { getRunsBucket } = require('./cricket');

const VALID_BUCKETS = ['0-5', '6-10', '11+'];

function scorePrediction(predictedBucket, actualRuns) {
  const actualBucket = getRunsBucket(actualRuns);
  if (predictedBucket === actualBucket) {
    return { actualBucket, points: 10, outcome: 'exact' };
  }
  const predIdx = VALID_BUCKETS.indexOf(predictedBucket);
  const actualIdx = VALID_BUCKETS.indexOf(actualBucket);
  if (predIdx !== -1 && actualIdx !== -1 && Math.abs(predIdx - actualIdx) === 1) {
    return { actualBucket, points: 3, outcome: 'adjacent' };
  }
  return { actualBucket, points: 0, outcome: 'miss' };
}

function createPredictionService(db) {
  const stmts = {
    hasBallInOver: db.raw.prepare(
      'SELECT COUNT(*) AS cnt FROM balls WHERE match_id = ? AND edition = ? AND innings = ? AND over_num = ?'
    ),
    findExisting: db.raw.prepare(
      'SELECT id FROM predictions WHERE match_id = ? AND edition = ? AND user_id = ? AND innings = ? AND over_num = ?'
    ),
    insertPrediction: db.raw.prepare(`
      INSERT INTO predictions (match_id, edition, user_id, innings, over_num, bucket, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `),
    getPendingForOver: db.raw.prepare(`
      SELECT * FROM predictions
      WHERE match_id = ? AND edition = ? AND innings = ? AND over_num = ? AND status = 'pending'
    `),
    scoreById: db.raw.prepare(`
      UPDATE predictions
      SET actual_runs = ?, actual_bucket = ?, points = ?, status = 'scored', scored_at = ?
      WHERE id = ?
    `),
    getOverTotals: db.raw.prepare(`
      SELECT COALESCE(SUM(runs_total), 0) AS total_runs,
             COALESCE(SUM(legal_ball), 0) AS legal_balls
      FROM balls
      WHERE match_id = ? AND edition = ? AND innings = ? AND over_num = ?
    `),
    getUserPredictions: db.raw.prepare(`
      SELECT p.*, u.name AS user_name
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ? AND p.user_id = ? AND p.edition = ?
      ORDER BY p.innings ASC, p.over_num ASC
    `),
    getLeaderboard: db.raw.prepare(`
      SELECT
        u.id AS user_id,
        u.name AS name,
        u.email AS email,
        COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0) AS points,
        COUNT(p.id) AS total_predictions,
        SUM(CASE WHEN p.status = 'scored' THEN 1 ELSE 0 END) AS scored_predictions,
        SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exact_hits,
        SUM(CASE WHEN p.points = 3 THEN 1 ELSE 0 END) AS adjacent_hits
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY u.id
      ORDER BY points DESC, exact_hits DESC, adjacent_hits DESC, u.name ASC
      LIMIT 100
    `),
  };

  function submitPrediction({ matchId, userId, innings, over, bucket }) {
    const match = db.getMatch(matchId);
    if (!match) {
      const err = new Error('Match not found.');
      err.status = 404;
      throw err;
    }

    const inn = Number.parseInt(innings, 10);
    const overNumber = Number.parseInt(over, 10); // 1-indexed (1..maxOvers)
    const cleanBucket = String(bucket || '').trim();

    if (![1, 2].includes(inn)) {
      const err = new Error('innings must be 1 or 2.');
      err.status = 400;
      throw err;
    }
    if (!Number.isFinite(overNumber) || overNumber < 1 || overNumber > match.maxOvers) {
      const err = new Error(`over must be an integer between 1 and ${match.maxOvers}.`);
      err.status = 400;
      throw err;
    }
    if (!VALID_BUCKETS.includes(cleanBucket)) {
      const err = new Error(`bucket must be one of: ${VALID_BUCKETS.join(', ')}.`);
      err.status = 400;
      throw err;
    }

    if (match.status !== 'live') {
      const err = new Error('Predictions are closed because the match is not currently live.');
      err.status = 409;
      throw err;
    }

    if (inn < match.currentInnings) {
      const err = new Error(`Predictions for innings ${inn} are locked (innings already completed).`);
      err.status = 409;
      throw err;
    }

    // Lock once the over has started (even a single ball — legal or extra — locks the over!)
    const startedRow = stmts.hasBallInOver.get(matchId, match.edition, inn, overNumber - 1);
    if (startedRow && startedRow.cnt > 0) {
      const err = new Error(`Predictions for innings ${inn}, over ${overNumber} are locked because the over has started.`);
      err.status = 409;
      throw err;
    }

    const existing = stmts.findExisting.get(matchId, match.edition, userId, inn, overNumber);
    if (existing) {
      const err = new Error(`You have already submitted a prediction for innings ${inn}, over ${overNumber}.`);
      err.status = 409;
      throw err;
    }

    const createdAt = new Date().toISOString();
    const res = stmts.insertPrediction.run(
      matchId,
      match.edition,
      userId,
      inn,
      overNumber,
      cleanBucket,
      createdAt
    );

    return {
      id: Number(res.lastInsertRowid),
      matchId,
      edition: match.edition,
      userId,
      innings: inn,
      over: overNumber,
      bucket: cleanBucket,
      status: 'pending',
      points: null,
      actualRuns: null,
      actualBucket: null,
      createdAt,
    };
  }

  function scoreCompletedOver(matchId, edition, innings, overZeroIndexed) {
    const totals = stmts.getOverTotals.get(matchId, edition, innings, overZeroIndexed);
    if (!totals || totals.legal_balls < 6) {
      return { scoredCount: 0, over: overZeroIndexed + 1, actualRuns: totals?.total_runs || 0, results: [] };
    }
    const overNumber = overZeroIndexed + 1;
    const actualRuns = totals.total_runs;
    const pending = stmts.getPendingForOver.all(matchId, edition, innings, overNumber);
    if (!pending.length) {
      return { scoredCount: 0, over: overNumber, actualRuns, actualBucket: getRunsBucket(actualRuns), results: [] };
    }

    const now = new Date().toISOString();
    const results = [];
    db.raw.exec('BEGIN');
    try {
      for (const pred of pending) {
        const { actualBucket, points, outcome } = scorePrediction(pred.bucket, actualRuns);
        stmts.scoreById.run(actualRuns, actualBucket, points, now, pred.id);
        results.push({
          id: pred.id,
          userId: pred.user_id,
          innings,
          over: overNumber,
          bucket: pred.bucket,
          actualRuns,
          actualBucket,
          points,
          outcome,
        });
      }
      db.raw.exec('COMMIT');
    } catch (err) {
      db.raw.exec('ROLLBACK');
      throw err;
    }

    return {
      scoredCount: results.length,
      over: overNumber,
      actualRuns,
      actualBucket: getRunsBucket(actualRuns),
      results,
    };
  }

  function getLeaderboard(matchId) {
    const rows = stmts.getLeaderboard.all(matchId);
    return rows.map((r, idx) => ({
      rank: idx + 1,
      userId: r.user_id,
      name: r.name,
      points: Number(r.points) || 0,
      totalPredictions: Number(r.total_predictions) || 0,
      scoredPredictions: Number(r.scored_predictions) || 0,
      exactHits: Number(r.exact_hits) || 0,
      adjacentHits: Number(r.adjacent_hits) || 0,
    }));
  }

  function getUserPredictions(matchId, userId, edition) {
    const match = db.getMatch(matchId);
    if (!match) return [];
    const ed = edition ?? match.edition;
    return stmts.getUserPredictions.all(matchId, userId, ed).map((r) => ({
      id: r.id,
      matchId: r.match_id,
      edition: r.edition,
      userId: r.user_id,
      innings: r.innings,
      over: r.over_num,
      bucket: r.bucket,
      actualRuns: r.actual_runs,
      actualBucket: r.actual_bucket,
      points: r.points,
      status: r.status,
      createdAt: r.created_at,
      scoredAt: r.scored_at,
    }));
  }

  return {
    VALID_BUCKETS,
    scorePrediction,
    submitPrediction,
    scoreCompletedOver,
    getLeaderboard,
    getUserPredictions,
  };
}

module.exports = { VALID_BUCKETS, scorePrediction, createPredictionService };
