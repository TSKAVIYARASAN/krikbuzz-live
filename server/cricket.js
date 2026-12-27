'use strict';

const SQUADS = {
  'Mumbai Challengers': {
    short: 'MUM',
    color: '#2563eb',
    batters: [
      'Aarav Sharma',
      'Rohan Verma',
      'Surya Nair',
      'Kabir Iyer',
      'Dev Patel',
      'Ishaan Malhotra',
      'Karan Deshmukh',
      'Vikram Joshi',
      'Nikhil Rao',
      'Arjun Kulkarni',
      'Siddharth Mehta',
    ],
    bowlers: [
      'Arjun Kulkarni',
      'Vikram Joshi',
      'Siddharth Mehta',
      'Karan Deshmukh',
      'Nikhil Rao',
    ],
  },
  'Chennai Royals': {
    short: 'CHE',
    color: '#eab308',
    batters: [
      'Rithvik Reddy',
      'Varun Krishnan',
      'Aditya Menon',
      'Pranav Subramanian',
      'Harshvardhan Rao',
      'Karthik Sundaram',
      'Deepak Chaharwal',
      'Tushar Srinivasan',
      'Naveen Natarajan',
      'Yashwant Kumar',
      'Manish Venkat',
    ],
    bowlers: [
      'Deepak Chaharwal',
      'Naveen Natarajan',
      'Yashwant Kumar',
      'Tushar Srinivasan',
      'Manish Venkat',
    ],
  },
};

function formatOvers(legalBalls) {
  const safe = Math.max(0, Number(legalBalls) || 0);
  return `${Math.floor(safe / 6)}.${safe % 6}`;
}

function computeRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function computeStrikeRate(runs, balls) {
  if (!balls || balls <= 0) return 0;
  return Number(((runs * 100) / balls).toFixed(2));
}

function computeEconomy(runsConceded, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runsConceded * 6) / legalBalls).toFixed(2));
}

function getBallLabel(ball) {
  if (ball.isWicket) return 'W';
  if (ball.extraType === 'wide') {
    return ball.runsTotal > 1 ? `${ball.runsTotal}wd` : 'WD';
  }
  if (ball.extraType === 'noball') {
    return ball.runsBatter > 0 ? `${ball.runsTotal}nb` : 'NB';
  }
  if (ball.extraType === 'bye') return `${ball.runsTotal}b`;
  if (ball.extraType === 'legbye') return `${ball.runsTotal}lb`;
  if (ball.runsTotal === 0) return '•';
  return String(ball.runsTotal);
}

function getRunsBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function computeInningsState(allBalls, innings, battingTeam, bowlingTeam, maxOvers = 20) {
  const balls = allBalls.filter((b) => b.innings === innings);
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  const extras = { total: 0, wides: 0, noballs: 0, byes: 0, legbyes: 0 };

  const battersMap = new Map();
  const bowlersMap = new Map();
  const fallOfWickets = [];
  const overRuns = new Map(); // 0-indexed over_num -> total runs
  const overLegalBalls = new Map(); // 0-indexed over_num -> legal balls count
  const overBallsList = new Map(); // 0-indexed over_num -> ball[]

  let lastBall = null;
  let partnershipRuns = 0;
  let partnershipBalls = 0;

  function ensureBatter(name) {
    if (!battersMap.has(name)) {
      battersMap.set(name, {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        out: false,
        dismissal: 'not out',
      });
    }
    return battersMap.get(name);
  }

  function ensureBowler(name) {
    if (!bowlersMap.has(name)) {
      bowlersMap.set(name, {
        name,
        legalBalls: 0,
        overs: '0.0',
        runs: 0,
        wickets: 0,
        wides: 0,
        noballs: 0,
        dots: 0,
        economy: 0,
      });
    }
    return bowlersMap.get(name);
  }

  for (const ball of balls) {
    lastBall = ball;
    const batter = ensureBatter(ball.batter);
    ensureBatter(ball.nonStriker);
    const bowler = ensureBowler(ball.bowler);

    runs += ball.runsTotal;
    partnershipRuns += ball.runsTotal;
    if (ball.legalBall) {
      legalBalls += 1;
      partnershipBalls += 1;
      bowler.legalBalls += 1;
      overLegalBalls.set(ball.overNum, (overLegalBalls.get(ball.overNum) || 0) + 1);
    }

    overRuns.set(ball.overNum, (overRuns.get(ball.overNum) || 0) + ball.runsTotal);
    if (!overBallsList.has(ball.overNum)) overBallsList.set(ball.overNum, []);
    overBallsList.get(ball.overNum).push(ball);

    // Extras accounting
    if (ball.runsExtras > 0) {
      extras.total += ball.runsExtras;
      if (ball.extraType === 'wide') {
        extras.wides += ball.runsExtras;
        bowler.wides += ball.runsExtras;
      } else if (ball.extraType === 'noball') {
        extras.noballs += ball.runsExtras;
        bowler.noballs += 1;
      } else if (ball.extraType === 'bye') {
        extras.byes += ball.runsExtras;
      } else if (ball.extraType === 'legbye') {
        extras.legbyes += ball.runsExtras;
      }
    }

    // Batter runs & balls faced (wides don't count as ball faced)
    batter.runs += ball.runsBatter;
    if (ball.extraType !== 'wide') {
      batter.balls += 1;
    }
    if (ball.runsBatter === 4) batter.fours += 1;
    if (ball.runsBatter === 6) batter.sixes += 1;

    // Bowler runs conceded (byes & legbyes don't charge bowler)
    const bowlerCharge =
      ball.extraType === 'bye' || ball.extraType === 'legbye' ? 0 : ball.runsTotal;
    bowler.runs += bowlerCharge;
    if (ball.legalBall && bowlerCharge === 0) {
      bowler.dots += 1;
    }

    // Wicket handling
    if (ball.isWicket) {
      wickets += 1;
      const outName = ball.dismissedPlayer || ball.batter;
      const outBatter = ensureBatter(outName);
      outBatter.out = true;
      outBatter.dismissal =
        ball.wicketType === 'run out'
          ? 'run out'
          : ball.wicketType === 'caught'
          ? `c field b ${ball.bowler}`
          : ball.wicketType === 'lbw'
          ? `lbw b ${ball.bowler}`
          : ball.wicketType === 'stumped'
          ? `st wk b ${ball.bowler}`
          : `b ${ball.bowler}`;

      if (ball.wicketType !== 'run out') {
        bowler.wickets += 1;
      }
      fallOfWickets.push({
        wicket: wickets,
        runs,
        overs: formatOvers(legalBalls),
        player: outName,
      });
      partnershipRuns = 0;
      partnershipBalls = 0;
    }
  }

  const battingCard = Array.from(battersMap.values()).map((b) => ({
    ...b,
    strikeRate: computeStrikeRate(b.runs, b.balls),
  }));

  const bowlingCard = Array.from(bowlersMap.values()).map((bw) => ({
    ...bw,
    overs: formatOvers(bw.legalBalls),
    economy: computeEconomy(bw.runs, bw.legalBalls),
  }));

  const completedOvers = {};
  for (const [overIdx, lbCount] of overLegalBalls.entries()) {
    if (lbCount >= 6) {
      completedOvers[overIdx + 1] = overRuns.get(overIdx) || 0;
    }
  }

  const currentOverIdx = Math.floor(legalBalls / 6);
  const currentOverBalls = (overBallsList.get(currentOverIdx) || []).map((b) => ({
    seq: b.seq,
    label: getBallLabel(b),
    runsTotal: b.runsTotal,
    isWicket: b.isWicket,
    isBoundary: b.isBoundary,
    extraType: b.extraType,
  }));

  const isInningsComplete = wickets >= 10 || legalBalls >= maxOvers * 6;
  const completedOverCount = Math.floor(legalBalls / 6);
  const activeOverNumber = completedOverCount + 1; // 1-indexed over currently in progress (or about to start)

  // Determine active batters / bowler for display
  const notOutBatters = battingCard.filter((b) => !b.out);
  const striker = lastBall
    ? notOutBatters.find((b) => b.name === lastBall.batter)?.name || notOutBatters[0]?.name || null
    : null;
  const nonStriker = lastBall
    ? notOutBatters.find((b) => b.name !== striker)?.name || null
    : null;

  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: computeRunRate(runs, legalBalls),
    extras,
    battingCard,
    bowlingCard,
    fallOfWickets,
    completedOvers,
    currentOverNumber: activeOverNumber,
    currentOverBalls,
    partnership: { runs: partnershipRuns, balls: partnershipBalls },
    striker,
    nonStriker,
    currentBowler: lastBall ? lastBall.bowler : null,
    isInningsComplete,
    ballCount: balls.length,
    overSummaries: Array.from(overRuns.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([idx, total]) => ({
        over: idx + 1,
        runs: total,
        legalBalls: overLegalBalls.get(idx) || 0,
        complete: (overLegalBalls.get(idx) || 0) >= 6,
      })),
  };
}

function computeScorecard(match, editionBalls) {
  const maxOvers = match.maxOvers || 20;
  const meta = match.metadata || {};
  const firstTeam = meta.innings1BattingTeam || match.teamA;
  const secondTeam = meta.innings2BattingTeam || match.teamB;

  const innings1 = computeInningsState(editionBalls, 1, firstTeam, secondTeam, maxOvers);
  const innings2 = computeInningsState(editionBalls, 2, secondTeam, firstTeam, maxOvers);
  const target = innings1.isInningsComplete ? innings1.runs + 1 : match.target || null;

  const currentInningsNum = match.currentInnings || (innings1.isInningsComplete ? 2 : 1);
  const active = currentInningsNum === 2 ? innings2 : innings1;

  let chaseInfo = null;
  if (currentInningsNum === 2 && target !== null) {
    const needed = Math.max(0, target - innings2.runs);
    const ballsRemaining = Math.max(0, maxOvers * 6 - innings2.legalBalls);
    const requiredRunRate =
      ballsRemaining > 0 && needed > 0 ? Number(((needed * 6) / ballsRemaining).toFixed(2)) : 0;
    chaseInfo = { target, needed, ballsRemaining, requiredRunRate };
  }

  // Next predictable over (1-indexed): must NOT have started yet!
  // If current innings has legalBalls = 0 -> over 1 hasn't started yet -> predictable over 1 (or any future over <= maxOvers).
  // Once any ball is bowled in over N (including wide/noball), over N is locked, so next predictable over is N+1.
  const startedOversInCurrentInnings = new Set(
    editionBalls.filter((b) => b.innings === currentInningsNum).map((b) => b.overNum + 1)
  );
  let nextPredictableOver = active.currentOverNumber;
  while (startedOversInCurrentInnings.has(nextPredictableOver)) {
    nextPredictableOver += 1;
  }
  const canPredictCurrentInnings =
    nextPredictableOver <= maxOvers && !active.isInningsComplete && match.status === 'live';

  const lastBall = editionBalls.length > 0 ? editionBalls[editionBalls.length - 1] : null;

  return {
    matchId: match.id,
    title: match.title,
    format: match.format,
    venue: match.venue,
    teamA: match.teamA,
    teamB: match.teamB,
    teamAShort: SQUADS[match.teamA]?.short || match.teamA.slice(0, 3).toUpperCase(),
    teamBShort: SQUADS[match.teamB]?.short || match.teamB.slice(0, 3).toUpperCase(),
    toss: match.toss,
    status: match.status,
    maxOvers,
    edition: match.edition,
    currentInnings: currentInningsNum,
    target,
    chaseInfo,
    resultText: match.resultText || null,
    latestSeq: lastBall ? lastBall.seq : 0,
    runs: active.runs,
    wickets: active.wickets,
    overs: active.overs,
    legalBalls: active.legalBalls,
    runRate: active.runRate,
    battingTeam: active.battingTeam,
    bowlingTeam: active.bowlingTeam,
    currentOverBalls: active.currentOverBalls,
    striker: active.striker,
    nonStriker: active.nonStriker,
    currentBowler: active.currentBowler,
    partnership: active.partnership,
    predictionWindow: {
      innings: currentInningsNum,
      nextOver: canPredictCurrentInnings ? nextPredictableOver : null,
      lockedOvers: Array.from(startedOversInCurrentInnings).sort((a, b) => a - b),
      maxOvers,
      open: canPredictCurrentInnings,
    },
    innings1,
    innings2,
    recentBalls: editionBalls.slice(-12).reverse(),
  };
}

function buildMatchFactsText(match, scorecard, editionBalls) {
  const i1 = scorecard.innings1;
  const i2 = scorecard.innings2;
  const lines = [
    `Match: ${match.title} (${match.format})`,
    `Venue: ${match.venue}`,
    `Toss: ${match.toss}`,
    `Status: ${match.status}${match.resultText ? ` — ${match.resultText}` : ''}`,
    `Max Overs per innings: ${match.maxOvers}`,
    `Total deliveries bowled in current match: ${editionBalls.length}`,
    '',
    `Innings 1 — ${i1.battingTeam}: ${i1.runs}/${i1.wickets} in ${i1.overs} overs (RR: ${i1.runRate}) | Extras: ${i1.extras.total} (wd ${i1.extras.wides}, nb ${i1.extras.noballs}, b ${i1.extras.byes}, lb ${i1.extras.legbyes})`,
    `  Batting: ${i1.battingCard.map((b) => `${b.name} ${b.runs}(${b.balls}) [${b.fours}x4, ${b.sixes}x6, SR ${b.strikeRate}${b.out ? ', out: ' + b.dismissal : ', not out'}]`).join('; ') || 'none yet'}`,
    `  Bowling: ${i1.bowlingCard.map((bw) => `${bw.name} ${bw.overs}-${bw.runs}-${bw.wickets} (Econ ${bw.economy})`).join('; ') || 'none yet'}`,
  ];

  if (i2.ballCount > 0 || scorecard.target !== null) {
    lines.push(
      '',
      `Target: ${scorecard.target ?? 'N/A'}`,
      `Innings 2 — ${i2.battingTeam}: ${i2.runs}/${i2.wickets} in ${i2.overs} overs (RR: ${i2.runRate}) | Extras: ${i2.extras.total}`
    );
    if (scorecard.chaseInfo) {
      lines.push(
        `  Chase equation: Need ${scorecard.chaseInfo.needed} runs from ${scorecard.chaseInfo.ballsRemaining} balls (RRR ${scorecard.chaseInfo.requiredRunRate})`
      );
    }
    lines.push(
      `  Batting: ${i2.battingCard.map((b) => `${b.name} ${b.runs}(${b.balls}) [${b.fours}x4, ${b.sixes}x6, SR ${b.strikeRate}${b.out ? ', out: ' + b.dismissal : ', not out'}]`).join('; ') || 'none yet'}`,
      `  Bowling: ${i2.bowlingCard.map((bw) => `${bw.name} ${bw.overs}-${bw.runs}-${bw.wickets} (Econ ${bw.economy})`).join('; ') || 'none yet'}`
    );
  }

  const last5 = editionBalls.slice(-5).map((b) =>
    `seq ${b.seq} (Inn ${b.innings} Ov ${b.over}.${b.legalBall ? b.ballInOver : 'ex'}): ${b.bowler} to ${b.batter} -> ${getBallLabel(b)} (${b.runsTotal} runs${b.isWicket ? `, WICKET ${b.wicketType}` : ''})`
  );
  if (last5.length > 0) {
    lines.push('', 'Last 5 balls:', ...last5);
  }

  return lines.join('\n');
}

module.exports = {
  SQUADS,
  formatOvers,
  computeRunRate,
  computeStrikeRate,
  computeEconomy,
  getBallLabel,
  getRunsBucket,
  computeInningsState,
  computeScorecard,
  buildMatchFactsText,
};
