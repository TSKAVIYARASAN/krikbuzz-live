'use strict';

const { SQUADS, computeScorecard, getBallLabel } = require('./cricket');

const DEMO_MATCH_ID = 'demo';

const OUTCOME_WEIGHTS = [
  { key: 'dot', weight: 26 },
  { key: 'one', weight: 29 },
  { key: 'two', weight: 10 },
  { key: 'three', weight: 2 },
  { key: 'four', weight: 13 },
  { key: 'six', weight: 7 },
  { key: 'wide', weight: 4 },
  { key: 'noball', weight: 2 },
  { key: 'legbye', weight: 2 },
  { key: 'wicket', weight: 5 },
];

const WICKET_TYPES = ['caught', 'bowled', 'lbw', 'caught', 'run out', 'stumped'];

function pickWeightedOutcome(rng = Math.random) {
  const total = OUTCOME_WEIGHTS.reduce((s, o) => s + o.weight, 0);
  let r = rng() * total;
  for (const item of OUTCOME_WEIGHTS) {
    r -= item.weight;
    if (r <= 0) return item.key;
  }
  return 'one';
}

function getActiveCreaseState(battingTeam, bowlingTeam, editionBalls, innings) {
  const batters = SQUADS[battingTeam]?.batters || SQUADS['Mumbai Challengers'].batters;
  const bowlers = SQUADS[bowlingTeam]?.bowlers || SQUADS['Chennai Royals'].bowlers;
  const innBalls = editionBalls.filter((b) => b.innings === innings);

  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextIdx = 2;
  let legalBalls = 0;

  for (const ball of innBalls) {
    if (ball.legalBall) {
      legalBalls += 1;
    }

    if (ball.isWicket) {
      const dismissed = ball.dismissedPlayer || ball.batter;
      if (batters[strikerIdx] === dismissed) {
        strikerIdx = nextIdx < batters.length ? nextIdx++ : strikerIdx;
      } else if (batters[nonStrikerIdx] === dismissed) {
        nonStrikerIdx = nextIdx < batters.length ? nextIdx++ : nonStrikerIdx;
      }
    } else if (ball.extraType !== 'wide' && ball.extraType !== 'noball') {
      if (ball.runsBatter % 2 === 1 || (ball.extraType === 'legbye' && ball.runsExtras % 2 === 1)) {
        [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
      }
    } else if (ball.extraType === 'noball' && ball.runsBatter % 2 === 1) {
      [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
    }

    // End of over strike swap
    if (ball.legalBall && legalBalls % 6 === 0) {
      [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
    }
  }

  const overNum = Math.floor(legalBalls / 6);
  const ballInOver = (legalBalls % 6) + 1;
  const bowler = bowlers[overNum % bowlers.length];

  return {
    overNum,
    ballInOver,
    legalBallsBefore: legalBalls,
    batter: batters[strikerIdx] || batters[0],
    nonStriker: batters[nonStrikerIdx] || batters[1],
    bowler,
  };
}

function buildDeliveryFromOutcome(outcome, crease, rng = Math.random) {
  let legalBall = true;
  let runsBatter = 0;
  let runsExtras = 0;
  let extraType = null;
  let isWicket = false;
  let wicketType = null;
  let dismissedPlayer = null;
  let isBoundary = false;

  switch (outcome) {
    case 'dot':
      break;
    case 'one':
      runsBatter = 1;
      break;
    case 'two':
      runsBatter = 2;
      break;
    case 'three':
      runsBatter = 3;
      break;
    case 'four':
      runsBatter = 4;
      isBoundary = true;
      break;
    case 'six':
      runsBatter = 6;
      isBoundary = true;
      break;
    case 'wide':
      legalBall = false;
      runsExtras = rng() < 0.15 ? 2 : 1;
      extraType = 'wide';
      break;
    case 'noball':
      legalBall = false;
      runsExtras = 1;
      extraType = 'noball';
      runsBatter = rng() < 0.4 ? 1 : rng() < 0.65 ? 4 : 0;
      if (runsBatter === 4) isBoundary = true;
      break;
    case 'legbye':
      runsExtras = rng() < 0.3 ? 2 : 1;
      extraType = 'legbye';
      break;
    case 'bye':
      runsExtras = 1;
      extraType = 'bye';
      break;
    case 'wicket':
      isWicket = true;
      wicketType = WICKET_TYPES[Math.floor(rng() * WICKET_TYPES.length)];
      dismissedPlayer = crease.batter;
      break;
    default:
      runsBatter = 1;
  }

  return {
    legalBall,
    runsBatter,
    runsExtras,
    runsTotal: runsBatter + runsExtras,
    extraType,
    isWicket,
    wicketType,
    dismissedPlayer,
    isBoundary,
  };
}

function createMatchSimulator({ db, config, predictionService, aiService, pubsub }) {
  let timer = null;
  let ticking = false;
  let loopPauseTicks = 0;

  function ensureDemoMatch() {
    let match = db.getMatch(DEMO_MATCH_ID);
    if (!match) {
      match = db.createMatch({
        id: DEMO_MATCH_ID,
        title: 'Mumbai Challengers vs Chennai Royals',
        format: 'T20',
        venue: 'Wankhede Stadium, Mumbai',
        teamA: 'Mumbai Challengers',
        teamB: 'Chennai Royals',
        toss: 'Mumbai Challengers won the toss and elected to bat first',
        status: 'live',
        maxOvers: config.demoMaxOvers || 20,
        currentInnings: 1,
        target: null,
        edition: 1,
        resultText: null,
        metadata: {
          innings1BattingTeam: 'Mumbai Challengers',
          innings2BattingTeam: 'Chennai Royals',
        },
      });
    }
    return match;
  }

  function startNewEdition(match) {
    const nextEdition = match.edition + 1;
    const swap = nextEdition % 2 === 0;
    const first = swap ? match.teamB : match.teamA;
    const second = swap ? match.teamA : match.teamB;
    return db.updateMatchState(match.id, {
      status: 'live',
      currentInnings: 1,
      target: null,
      edition: nextEdition,
      resultText: null,
      metadata: {
        innings1BattingTeam: first,
        innings2BattingTeam: second,
      },
    });
  }

  async function stepBall(matchId = DEMO_MATCH_ID, options = {}) {
    if (ticking && !options.force) return null;
    ticking = true;
    try {
      let match = db.getMatch(matchId);
      if (!match) {
        if (matchId === DEMO_MATCH_ID) {
          match = ensureDemoMatch();
        } else {
          const err = new Error('Match not found.');
          err.status = 404;
          throw err;
        }
      }

      // If previous edition finished, pause briefly on auto-tick, or immediately restart on manual simulate
      if (match.status === 'completed') {
        if (options.auto && loopPauseTicks > 0) {
          loopPauseTicks -= 1;
          return { match, status: 'loop_pause' };
        }
        match = startNewEdition(match);
        const resetBalls = db.getEditionBalls(match.id, match.edition);
        const resetCard = computeScorecard(match, resetBalls);
        await pubsub.publish({
          type: 'match_reset',
          matchId: match.id,
          edition: match.edition,
          scorecard: resetCard,
          message: `New match starting: ${match.metadata.innings1BattingTeam} batting first!`,
        });
      }

      const editionBalls = db.getEditionBalls(match.id, match.edition);
      const currentInnings = match.currentInnings || 1;
      const meta = match.metadata || {};
      const battingTeam =
        currentInnings === 1
          ? meta.innings1BattingTeam || match.teamA
          : meta.innings2BattingTeam || match.teamB;
      const bowlingTeam =
        currentInnings === 1
          ? meta.innings2BattingTeam || match.teamB
          : meta.innings1BattingTeam || match.teamA;

      const crease = getActiveCreaseState(battingTeam, bowlingTeam, editionBalls, currentInnings);
      const chosenOutcome = options.outcome || pickWeightedOutcome();
      const delivery = buildDeliveryFromOutcome(chosenOutcome, crease);

      // Persist ball FIRST with strictly increasing seq
      const savedBall = db.insertBall({
        matchId: match.id,
        edition: match.edition,
        innings: currentInnings,
        overNum: crease.overNum,
        ballInOver: delivery.legalBall ? crease.ballInOver : crease.ballInOver - 1,
        legalBall: delivery.legalBall,
        batter: crease.batter,
        nonStriker: crease.nonStriker,
        bowler: crease.bowler,
        runsBatter: delivery.runsBatter,
        runsExtras: delivery.runsExtras,
        runsTotal: delivery.runsTotal,
        extraType: delivery.extraType,
        isWicket: delivery.isWicket,
        wicketType: delivery.wicketType,
        dismissedPlayer: delivery.dismissedPlayer,
        isBoundary: delivery.isBoundary,
      });

      const updatedEditionBalls = [...editionBalls, savedBall];
      let scorecard = computeScorecard(match, updatedEditionBalls);
      const activeInn = currentInnings === 2 ? scorecard.innings2 : scorecard.innings1;

      // Check if an over just completed -> score predictions immediately!
      let predictionScoring = null;
      if (delivery.legalBall && activeInn.legalBalls % 6 === 0) {
        predictionScoring = predictionService.scoreCompletedOver(
          match.id,
          match.edition,
          currentInnings,
          crease.overNum
        );
      }

      // Check innings transition or match completion
      let inningsSummary = null;
      if (currentInnings === 1 && activeInn.isInningsComplete) {
        const target = activeInn.runs + 1;
        match = db.updateMatchState(match.id, {
          status: 'live',
          currentInnings: 2,
          target,
          edition: match.edition,
          resultText: null,
          metadata: meta,
        });
        scorecard = computeScorecard(match, updatedEditionBalls);
        inningsSummary = { innings: 1, team: battingTeam, state: activeInn };
      } else if (currentInnings === 2) {
        const target = match.target || scorecard.innings1.runs + 1;
        const chasedDown = activeInn.runs >= target;
        if (chasedDown || activeInn.isInningsComplete) {
          let resultText;
          if (chasedDown) {
            const wicketsLeft = Math.max(0, 10 - activeInn.wickets);
            resultText = `${battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
          } else if (activeInn.runs === target - 1) {
            resultText = 'Match tied!';
          } else {
            const margin = target - 1 - activeInn.runs;
            resultText = `${bowlingTeam} won by ${margin} run${margin === 1 ? '' : 's'}`;
          }
          match = db.updateMatchState(match.id, {
            status: 'completed',
            currentInnings: 2,
            target,
            edition: match.edition,
            resultText,
            metadata: meta,
          });
          scorecard = computeScorecard(match, updatedEditionBalls);
          inningsSummary = { innings: 2, team: battingTeam, state: activeInn };
          loopPauseTicks = 3; // brief celebration before looping forever
        }
      }

      const ballEvent = {
        type: 'ball',
        matchId: match.id,
        seq: savedBall.seq,
        label: getBallLabel(savedBall),
        ball: savedBall,
        scorecard,
        timestamp: Date.now(),
      };

      // Fan out ball IMMEDIATELY — never blocked by AI commentary or innings summary!
      await pubsub.publish(ballEvent);

      // If predictions scored for the completed over, broadcast live leaderboard update
      if (predictionScoring && predictionScoring.scoredCount >= 0 && delivery.legalBall && activeInn.legalBalls % 6 === 0) {
        const leaderboard = predictionService.getLeaderboard(match.id);
        await pubsub.publish({
          type: 'leaderboard',
          matchId: match.id,
          overScored: predictionScoring,
          leaderboard,
        });
      }

      // Async AI commentary (fire-and-forget; never blocks live ball broadcast!)
      if (aiService) {
        const scoreText = `${activeInn.battingTeam} ${activeInn.runs}/${activeInn.wickets} (${activeInn.overs})`;
        setImmediate(async () => {
          try {
            const { commentary, source } = await aiService.generateCommentary(savedBall, { scoreText });
            db.updateBallCommentary(match.id, savedBall.seq, commentary, source);
            await pubsub.publish({
              type: 'commentary',
              matchId: match.id,
              seq: savedBall.seq,
              commentary,
              source,
            });
          } catch (err) {
            console.error('[ai-commentary] error:', err.message);
          }
        });
      }

      // Async AI innings summary (G2: 3 highlights when an innings ends)
      if (inningsSummary && aiService) {
        const snap = inningsSummary;
        const editionSnap = match.edition;
        setImmediate(async () => {
          try {
            const summary = await aiService.generateInningsSummary(snap.state);
            const saved = db.saveInningsSummary({
              matchId: match.id,
              edition: editionSnap,
              innings: snap.innings,
              team: snap.team,
              scoreText: summary.scoreText,
              highlights: summary.highlights,
              source: summary.source,
            });
            await pubsub.publish({
              type: 'innings_summary',
              matchId: match.id,
              summary: saved,
            });
          } catch (err) {
            console.error('[ai-summary] error:', err.message);
          }
        });
      }

      return { ball: savedBall, scorecard, predictionScoring };
    } finally {
      ticking = false;
    }
  }

  function start() {
    ensureDemoMatch();
    if (!config.simulatorEnabled || timer) return;
    console.log(`[simulator] Started always-live '${DEMO_MATCH_ID}' match (every ${config.simulatorIntervalMs}ms)`);
    timer = setInterval(() => {
      stepBall(DEMO_MATCH_ID, { auto: true }).catch((err) => {
        console.error('[simulator] tick error:', err.message);
      });
    }, config.simulatorIntervalMs);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    DEMO_MATCH_ID,
    ensureDemoMatch,
    stepBall,
    start,
    stop,
    isRunning: () => timer !== null,
  };
}

module.exports = {
  DEMO_MATCH_ID,
  pickWeightedOutcome,
  getActiveCreaseState,
  buildDeliveryFromOutcome,
  createMatchSimulator,
};
