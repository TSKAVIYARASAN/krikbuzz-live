'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatOvers, computeRunRate, computeInningsState } = require('../server/cricket');
const { scorePrediction } = require('../server/predictions');
const { SlidingWindowRateLimiter, checkLocalModeration } = require('../server/chat');
const {
  verifyNumericGrounding,
  detectUnanswerableQuestion,
  generateDeterministicCommentary,
  buildDeterministicInningsSummary,
} = require('../server/ai');

test('formatOvers and computeRunRate count legal balls accurately', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(19), '3.1');
  assert.equal(computeRunRate(12, 6), 12);
  assert.equal(computeRunRate(15, 10), 9);
  assert.equal(computeRunRate(0, 0), 0);
});

test('computeInningsState excludes wides/noballs from legal balls and handles run outs/byes properly', () => {
  const balls = [
    { seq: 1, innings: 1, overNum: 0, ballInOver: 1, legalBall: true, batter: 'A', nonStriker: 'B', bowler: 'X', runsBatter: 4, runsExtras: 0, runsTotal: 4, extraType: null, isWicket: false, wicketType: null, dismissedPlayer: null, isBoundary: true },
    { seq: 2, innings: 1, overNum: 0, ballInOver: 1, legalBall: false, batter: 'A', nonStriker: 'B', bowler: 'X', runsBatter: 0, runsExtras: 1, runsTotal: 1, extraType: 'wide', isWicket: false, wicketType: null, dismissedPlayer: null, isBoundary: false },
    { seq: 3, innings: 1, overNum: 0, ballInOver: 2, legalBall: false, batter: 'A', nonStriker: 'B', bowler: 'X', runsBatter: 2, runsExtras: 1, runsTotal: 3, extraType: 'noball', isWicket: false, wicketType: null, dismissedPlayer: null, isBoundary: false },
    { seq: 4, innings: 1, overNum: 0, ballInOver: 2, legalBall: true, batter: 'A', nonStriker: 'B', bowler: 'X', runsBatter: 0, runsExtras: 2, runsTotal: 2, extraType: 'bye', isWicket: false, wicketType: null, dismissedPlayer: null, isBoundary: false },
    { seq: 5, innings: 1, overNum: 0, ballInOver: 3, legalBall: true, batter: 'A', nonStriker: 'B', bowler: 'X', runsBatter: 0, runsExtras: 0, runsTotal: 0, extraType: null, isWicket: true, wicketType: 'run out', dismissedPlayer: 'B', isBoundary: false },
  ];

  const state = computeInningsState(balls, 1, 'Team 1', 'Team 2', 20);
  assert.equal(state.runs, 10);
  assert.equal(state.wickets, 1);
  assert.equal(state.legalBalls, 3);
  assert.equal(state.overs, '0.3');
  assert.equal(state.runRate, 20);
  assert.equal(state.extras.wides, 1);
  assert.equal(state.extras.noballs, 1);
  assert.equal(state.extras.byes, 2);

  const batterA = state.battingCard.find((b) => b.name === 'A');
  assert.equal(batterA.runs, 6);
  assert.equal(batterA.balls, 4); // wide excluded!

  const bowlerX = state.bowlingCard.find((bw) => bw.name === 'X');
  assert.equal(bowlerX.wickets, 0); // run out excluded!
  assert.equal(bowlerX.runs, 8); // 2 byes excluded from bowler!
  assert.equal(bowlerX.overs, '0.3');
});

test('scorePrediction awards 10 exact, 3 adjacent, 0 miss across buckets', () => {
  assert.deepEqual(scorePrediction('0-5', 3), { actualBucket: '0-5', points: 10, outcome: 'exact' });
  assert.deepEqual(scorePrediction('0-5', 7), { actualBucket: '6-10', points: 3, outcome: 'adjacent' });
  assert.deepEqual(scorePrediction('0-5', 14), { actualBucket: '11+', points: 0, outcome: 'miss' });

  assert.deepEqual(scorePrediction('6-10', 5), { actualBucket: '0-5', points: 3, outcome: 'adjacent' });
  assert.deepEqual(scorePrediction('6-10', 6), { actualBucket: '6-10', points: 10, outcome: 'exact' });
  assert.deepEqual(scorePrediction('6-10', 11), { actualBucket: '11+', points: 3, outcome: 'adjacent' });

  assert.deepEqual(scorePrediction('11+', 2), { actualBucket: '0-5', points: 0, outcome: 'miss' });
  assert.deepEqual(scorePrediction('11+', 10), { actualBucket: '6-10', points: 3, outcome: 'adjacent' });
  assert.deepEqual(scorePrediction('11+', 18), { actualBucket: '11+', points: 10, outcome: 'exact' });
});

test('SlidingWindowRateLimiter enforces 5 messages per 10 seconds', () => {
  const limiter = new SlidingWindowRateLimiter(5, 10_000);
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) {
    assert.equal(limiter.check('u1', t0 + i * 500).allowed, true);
  }
  const blocked = limiter.check('u1', t0 + 3000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  // After 10 seconds from first message, window frees a slot
  assert.equal(limiter.check('u1', t0 + 10_001).allowed, true);
});

test('checkLocalModeration blocks abuse and leetspeak while allowing cricket banter', () => {
  assert.equal(checkLocalModeration('What a massive six by Aarav!!').allowed, true);
  assert.equal(checkLocalModeration('Close match, loving this chase!').allowed, true);

  assert.equal(checkLocalModeration('You are an idiot loser').allowed, false);
  assert.equal(checkLocalModeration('f*u*c*k this umpire').allowed, false);
  assert.equal(checkLocalModeration('go die kys').allowed, false);
  assert.equal(checkLocalModeration('free crypto click here to win').allowed, false);
});

test('AI grounding verifies numbers, refuses unanswerable prompts, and builds 3-point summary', () => {
  const facts = 'Aarav Sharma 42(24) [5x4, 2x6, SR 175]. Score: 88/2 in 10.0 overs.';
  assert.equal(verifyNumericGrounding('Aarav has 42 runs off 24 balls.', facts).ok, true);
  assert.equal(verifyNumericGrounding('Aarav has 99 runs off 24 balls.', facts).ok, false);

  const mockCard = { title: 'Mumbai vs Chennai' };
  assert.ok(detectUnanswerableQuestion('What is the weather tomorrow?', mockCard));
  assert.ok(detectUnanswerableQuestion('Who will win the match?', mockCard));
  assert.ok(detectUnanswerableQuestion('What is his salary?', mockCard));
  assert.equal(detectUnanswerableQuestion('Who is the top scorer?', mockCard), null);

  const comm = generateDeterministicCommentary({
    seq: 1,
    over: 1,
    ballInOver: 3,
    legalBall: true,
    bowler: 'Deepak',
    batter: 'Aarav',
    runsBatter: 6,
    runsTotal: 6,
    extraType: null,
    isWicket: false,
  });
  assert.ok(comm.includes('SIX') && comm.includes('Aarav'));

  const summary = buildDeterministicInningsSummary({
    battingTeam: 'Mumbai Challengers',
    runs: 45,
    wickets: 2,
    overs: '3.0',
    runRate: 15,
    extras: { total: 3 },
    battingCard: [{ name: 'Aarav', runs: 30, balls: 12, fours: 3, sixes: 2, strikeRate: 250 }],
    bowlingCard: [{ name: 'Deepak', wickets: 1, runs: 15, overs: '1.0', economy: 15 }],
    overSummaries: [{ over: 1, runs: 18 }],
  });
  assert.equal(summary.highlights.length, 3);
});
