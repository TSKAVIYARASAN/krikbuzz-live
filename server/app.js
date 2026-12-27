'use strict';

const path = require('node:path');
const express = require('express');
const { computeScorecard } = require('./cricket');

function createApp({ db, authService, predictionService, chatService, aiService, simulator, pubsub, getWsCount, config }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  // Basic CORS for local testing / separate frontends
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // --- Health contract ---
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      instanceId: config.instanceId,
      pubsubMode: pubsub.getMode(),
      aiProvider: aiService.getActiveProvider(),
      wsClients: getWsCount ? getWsCount() : 0,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // --- Auth contract ---
  app.post('/api/auth/signup', (req, res, next) => {
    try {
      const result = authService.signup(req.body || {});
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', (req, res, next) => {
    try {
      const result = authService.login(req.body || {});
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/auth/me', authService.requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  // --- Matches & live feed contract ---
  app.get('/api/matches', (_req, res) => {
    const matches = db.listMatches().map((match) => {
      const editionBalls = db.getEditionBalls(match.id, match.edition);
      const scorecard = computeScorecard(match, editionBalls);
      return {
        ...match,
        latestSeq: scorecard.latestSeq,
        scoreSummary: {
          battingTeam: scorecard.battingTeam,
          bowlingTeam: scorecard.bowlingTeam,
          runs: scorecard.runs,
          wickets: scorecard.wickets,
          overs: scorecard.overs,
          runRate: scorecard.runRate,
          currentInnings: scorecard.currentInnings,
          target: scorecard.target,
          chaseInfo: scorecard.chaseInfo,
        },
      };
    });
    res.json({ matches });
  });

  app.get('/api/matches/:id', (req, res) => {
    const match = db.getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const editionBalls = db.getEditionBalls(match.id, match.edition);
    const scorecard = computeScorecard(match, editionBalls);
    const summaries = db.getInningsSummaries(match.id, match.edition);
    res.json({ match, scorecard, summaries, latestSeq: scorecard.latestSeq });
  });

  app.get('/api/matches/:id/balls', (req, res) => {
    const match = db.getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found.' });

    const since = Number.parseInt(req.query.since ?? '0', 10);
    const safeSince = Number.isFinite(since) && since >= 0 ? since : 0;
    const limit = req.query.limit ? Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 100)) : null;

    const balls = db.getBallsSince(match.id, safeSince, limit);
    const latestSeq = db.getLatestSeq(match.id);
    res.json({
      matchId: match.id,
      since: safeSince,
      latestSeq,
      balls,
    });
  });

  // --- Predictions & leaderboard contract ---
  app.post('/api/matches/:id/predictions', authService.requireAuth, async (req, res, next) => {
    try {
      const prediction = predictionService.submitPrediction({
        matchId: req.params.id,
        userId: req.user.id,
        innings: req.body?.innings,
        over: req.body?.over,
        bucket: req.body?.bucket,
      });
      res.status(201).json({ prediction });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/matches/:id/predictions/me', authService.requireAuth, (req, res) => {
    const match = db.getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const predictions = predictionService.getUserPredictions(match.id, req.user.id, match.edition);
    res.json({ matchId: match.id, predictions });
  });

  app.get('/api/matches/:id/leaderboard', (req, res) => {
    const match = db.getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const leaderboard = predictionService.getLeaderboard(match.id);
    res.json({ matchId: match.id, leaderboard });
  });

  // --- Fan chat contract ---
  app.get('/api/matches/:id/chat', (req, res) => {
    const match = db.getMatch(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const limit = Number.parseInt(req.query.limit || '50', 10) || 50;
    const messages = chatService.getMessages(match.id, limit);
    res.json({ matchId: match.id, messages });
  });

  app.post('/api/matches/:id/chat', authService.requireAuth, async (req, res, next) => {
    try {
      const result = await chatService.postMessage({
        matchId: req.params.id,
        user: req.user,
        text: req.body?.text,
      });
      await pubsub.publish({
        type: 'chat',
        matchId: req.params.id,
        message: result.message,
      });
      res.status(201).json({
        message: result.message,
        rateRemaining: result.rateRemaining,
        moderationSource: result.moderationSource,
      });
    } catch (err) {
      if (err.status === 429 && err.retryAfterSeconds) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
      }
      next(err);
    }
  });

  // --- Ask the match AI contract ---
  app.post('/api/matches/:id/ask', async (req, res, next) => {
    try {
      const match = db.getMatch(req.params.id);
      if (!match) return res.status(404).json({ error: 'Match not found.' });
      const editionBalls = db.getEditionBalls(match.id, match.edition);
      const scorecard = computeScorecard(match, editionBalls);
      const result = await aiService.askMatch({
        question: req.body?.question,
        match,
        scorecard,
        editionBalls,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- Admin-only simulate contract ---
  app.post('/api/matches/:id/simulate', authService.requireAuth, authService.requireAdmin, async (req, res, next) => {
    try {
      const allowedOutcomes = ['dot', 'one', 'two', 'three', 'four', 'six', 'wide', 'noball', 'bye', 'legbye', 'wicket'];
      const outcome = req.body?.outcome && allowedOutcomes.includes(req.body.outcome) ? req.body.outcome : undefined;
      const result = await simulator.stepBall(req.params.id, { outcome, force: true });
      if (!result) return res.status(409).json({ error: 'Simulation step skipped; try again.' });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- Static PWA frontend ---
  const publicDir = path.resolve(__dirname, '..', 'public');
  app.use(express.static(publicDir, { extensions: ['html'] }));

  app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // --- Error handler ---
  app.use((err, _req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) {
      console.error('[api] error:', err);
    }
    const payload = { error: err.message || 'Internal server error.' };
    if (err.code) payload.code = err.code;
    if (err.category) payload.category = err.category;
    res.status(status).json(payload);
  });

  return app;
}

module.exports = { createApp };
