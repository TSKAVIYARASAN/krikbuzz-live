'use strict';

const { buildMatchFactsText, getBallLabel } = require('./cricket');
const { checkLocalModeration } = require('./chat');

const ALLOWED_TRIVIA_NUMBERS = new Set(['0', '1', '2', '3', '4', '6']);

function extractNumbers(text) {
  const matches = String(text || '').match(/\d+(?:\.\d+)?/g);
  return matches || [];
}

/**
 * Verifies every numeric figure in an LLM response actually appears in the
 * grounded match facts string (or is a trivial cricket literal). Prevents hallucinations.
 */
function verifyNumericGrounding(answer, factsText) {
  const factNums = new Set(extractNumbers(factsText));
  const answerNums = extractNumbers(answer);
  for (const num of answerNums) {
    if (ALLOWED_TRIVIA_NUMBERS.has(num)) continue;
    if (factNums.has(num)) continue;
    // Also accept rounded integer match if float like 8.50 vs 8.5
    const asFloat = Number(num);
    let matchedNormalized = false;
    for (const f of factNums) {
      if (Math.abs(Number(f) - asFloat) < 0.001) {
        matchedNormalized = true;
        break;
      }
    }
    if (!matchedNormalized) {
      return { ok: false, ungroundedNumber: num };
    }
  }
  return { ok: true, ungroundedNumber: null };
}

function detectUnanswerableQuestion(question, scorecard) {
  const q = String(question || '').toLowerCase();
  const refusalPatterns = [
    {
      re: /\b(weather|rain|temperature|humidity|forecast|cloud|wind)\b/,
      reason: 'weather or pitch temperature',
    },
    {
      re: /\b(who will win|predict|guarantee|future|next ball will|final score will|odds|betting)\b/,
      reason: 'future outcomes or betting predictions',
    },
    {
      re: /\b(salary|net worth|contract|auction price|wife|girlfriend|married|age|birthday|height|born|hometown|career total|test matches|odi runs|ipl trophies)\b/,
      reason: 'off-field biography or historical career stats',
    },
    {
      re: /\b(umpire|referee|commentator|coach|owner|crowd|attendance|ticket|tv channel|streaming|broadcast|sponsor|injury|injured)\b/,
      reason: 'broadcast, crowd, umpire, or medical details',
    },
    {
      re: /\b(capital of|president of|recipe|poem|joke|code|python|javascript|math problem|bitcoin|stock price|election)\b/,
      reason: 'topics unrelated to this match',
    },
  ];

  for (const item of refusalPatterns) {
    if (item.re.test(q)) {
      return `I can only answer questions from the stored data for ${scorecard.title}. I don't have information about ${item.reason}.`;
    }
  }
  return null;
}

function generateDeterministicCommentary(ball, context = {}) {
  const overLabel = `${ball.over - 1}.${ball.legalBall ? ball.ballInOver : ball.ballInOver + '*'}`;
  const bowler = ball.bowler;
  const batter = ball.batter;

  if (ball.isWicket) {
    const how = ball.wicketType || 'out';
    const lines = [
      `WICKET! ${overLabel} ${bowler} strikes — ${ball.dismissedPlayer || batter} is ${how}!`,
      `BIG BLOW! ${ball.dismissedPlayer || batter} departs (${how}) off ${bowler} at ${overLabel}.`,
      `OUT! ${bowler} breaks through at ${overLabel}; ${ball.dismissedPlayer || batter} walks back (${how}).`,
    ];
    return lines[ball.seq % lines.length];
  }
  if (ball.extraType === 'wide') {
    return `${overLabel} Wide called from ${bowler} to ${batter} — ${ball.runsTotal} extra${ball.runsTotal > 1 ? 's' : ''} added.`;
  }
  if (ball.extraType === 'noball') {
    return `${overLabel} No-ball by ${bowler}! ${ball.runsBatter > 0 ? `${batter} adds ${ball.runsBatter} off the bat.` : 'Free hit energy rising!'}`;
  }
  if (ball.extraType === 'bye' || ball.extraType === 'legbye') {
    return `${overLabel} ${ball.runsTotal} ${ball.extraType}${ball.runsTotal > 1 ? 's' : ''} taken off ${bowler} to ${batter}.`;
  }
  if (ball.runsBatter === 6) {
    const lines = [
      `SIX! ${overLabel} ${batter} launches ${bowler} into the stands for a maximum!`,
      `SIX! MASSIVE! ${batter} sends ${bowler} sailing over the ropes at ${overLabel}.`,
    ];
    return lines[ball.seq % lines.length];
  }
  if (ball.runsBatter === 4) {
    const lines = [
      `FOUR! ${overLabel} ${batter} finds the gap off ${bowler} and races to the rope.`,
      `FOUR! CRUNCHED! ${batter} picks up a boundary off ${bowler} at ${overLabel}.`,
    ];
    return lines[ball.seq % lines.length];
  }
  if (ball.runsTotal === 0) {
    const lines = [
      `${overLabel} Dot ball. ${bowler} keeps it tight to ${batter}.`,
      `${overLabel} No run — disciplined line from ${bowler} against ${batter}.`,
    ];
    return lines[ball.seq % lines.length];
  }
  return `${overLabel} ${batter} takes ${ball.runsTotal} run${ball.runsTotal > 1 ? 's' : ''} off ${bowler}.`;
}

function answerQuestionFromData(question, match, scorecard, editionBalls) {
  const refusal = detectUnanswerableQuestion(question, scorecard);
  if (refusal) {
    return { answer: refusal, refused: true, source: 'grounded-guardrail' };
  }

  const q = String(question || '').toLowerCase().trim();
  const i1 = scorecard.innings1;
  const i2 = scorecard.innings2;
  const allBatters = [...i1.battingCard, ...i2.battingCard];
  const allBowlers = [...i1.bowlingCard, ...i2.bowlingCard];

  if (editionBalls.length === 0) {
    return {
      answer: `No balls have been bowled yet in ${match.title}. Toss: ${match.toss}.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Specific player lookup (match full name or unique surname/first name)
  for (const b of allBatters) {
    const parts = b.name.toLowerCase().split(' ');
    const mentioned = q.includes(b.name.toLowerCase()) || parts.some((p) => p.length >= 4 && q.includes(p));
    if (mentioned && !/\b(top|best|highest|most|leading|leader)\b/.test(q)) {
      const bowl = allBowlers.find((bw) => bw.name === b.name);
      const batLine = `${b.name} has scored ${b.runs} run${b.runs === 1 ? '' : 's'} off ${b.balls} ball${b.balls === 1 ? '' : 's'} (${b.fours} fours, ${b.sixes} sixes, SR ${b.strikeRate}, ${b.out ? b.dismissal : 'not out'})`;
      const bowlLine = bowl
        ? ` and bowled ${bowl.overs} overs for ${bowl.runs} runs and ${bowl.wickets} wicket${bowl.wickets === 1 ? '' : 's'} (Econ ${bowl.economy})`
        : '';
      return {
        answer: `From stored match data: ${batLine}${bowlLine}.`,
        refused: false,
        source: 'grounded-data',
      };
    }
  }
  for (const bw of allBowlers) {
    const parts = bw.name.toLowerCase().split(' ');
    const mentioned = q.includes(bw.name.toLowerCase()) || parts.some((p) => p.length >= 4 && q.includes(p));
    if (mentioned && !/\b(top|best|highest|most|leading|leader)\b/.test(q)) {
      return {
        answer: `From stored match data: ${bw.name} has bowled ${bw.overs} overs, conceded ${bw.runs} runs, and taken ${bw.wickets} wicket${bw.wickets === 1 ? '' : 's'} (Econ ${bw.economy}).`,
        refused: false,
        source: 'grounded-data',
      };
    }
  }

  // Top scorer / leading run getter
  if (/\b(top|highest|most|best|leading)\b/.test(q) && /\b(scorer|run|bat|batter|batsman)\b/.test(q)) {
    const sorted = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = sorted[0];
    if (!top) {
      return { answer: 'No batting figures are recorded yet.', refused: false, source: 'grounded-data' };
    }
    const runnerUp = sorted[1];
    return {
      answer: `The top scorer so far is ${top.name} with ${top.runs} runs off ${top.balls} balls (${top.fours}x4, ${top.sixes}x6, SR ${top.strikeRate})${runnerUp ? `. Next highest is ${runnerUp.name} with ${runnerUp.runs}(${runnerUp.balls}).` : '.'}`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Top wicket taker / best bowler
  if (/\b(top|highest|most|best|leading)\b/.test(q) && /\b(wicket|bowler|bowling)\b/.test(q)) {
    const sorted = [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.economy - b.economy);
    const top = sorted[0];
    if (!top) {
      return { answer: 'No bowling figures are recorded yet.', refused: false, source: 'grounded-data' };
    }
    if (top.wickets === 0) {
      return {
        answer: `No bowler has taken a wicket yet. The most economical bowler so far is ${top.name} (${top.overs}-${top.runs}-${top.wickets}, Econ ${top.economy}).`,
        refused: false,
        source: 'grounded-data',
      };
    }
    return {
      answer: `The leading wicket-taker is ${top.name} with ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} for ${top.runs} runs in ${top.overs} overs (Econ ${top.economy}).`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Target / required run rate / chase
  if (/\b(target|need|required|chase|rrr)\b/.test(q)) {
    if (scorecard.chaseInfo) {
      const c = scorecard.chaseInfo;
      return {
        answer: `The target is ${c.target}. ${scorecard.battingTeam} need ${c.needed} runs from ${c.ballsRemaining} balls (required run rate: ${c.requiredRunRate}).`,
        refused: false,
        source: 'grounded-data',
      };
    }
    return {
      answer: `There is no target yet because Innings 1 is still in progress (${i1.battingTeam} are ${i1.runs}/${i1.wickets} in ${i1.overs} overs).`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Extras
  if (/\b(extra|wide|no-?ball|bye|leg\s*bye)\b/.test(q)) {
    const totalWides = i1.extras.wides + i2.extras.wides;
    const totalNoballs = i1.extras.noballs + i2.extras.noballs;
    const totalByes = i1.extras.byes + i2.extras.byes;
    const totalLegbyes = i1.extras.legbyes + i2.extras.legbyes;
    const total = i1.extras.total + i2.extras.total;
    return {
      answer: `Total extras across the match: ${total} (wides: ${totalWides}, no-balls: ${totalNoballs}, byes: ${totalByes}, leg-byes: ${totalLegbyes}).`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Fours / sixes / boundaries
  if (/\b(six|sixes|four|fours|boundar)\b/.test(q)) {
    const fours = allBatters.reduce((s, b) => s + b.fours, 0);
    const sixes = allBatters.reduce((s, b) => s + b.sixes, 0);
    return {
      answer: `So far in this match, there have been ${fours} fours and ${sixes} sixes (${fours + sixes} total boundaries).`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Fall of wickets
  if (/\b(fall of wicket|wickets fell|last wicket)\b/.test(q)) {
    const active = scorecard.currentInnings === 2 ? i2 : i1;
    if (active.fallOfWickets.length === 0) {
      return {
        answer: `No wickets have fallen yet in Innings ${active.innings} (${active.battingTeam}: ${active.runs}/0 in ${active.overs} overs).`,
        refused: false,
        source: 'grounded-data',
      };
    }
    const list = active.fallOfWickets.map((f) => `${f.wicket}-${f.runs} (${f.player}, ${f.overs})`).join(', ');
    return {
      answer: `Fall of wickets for ${active.battingTeam}: ${list}.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Last ball / recent balls
  if (/\b(last ball|latest ball|recent ball|what just happened)\b/.test(q)) {
    const last = editionBalls[editionBalls.length - 1];
    return {
      answer: `Latest delivery (seq ${last.seq}, Inn ${last.innings} Ov ${last.over}.${last.legalBall ? last.ballInOver : 'ex'}): ${last.bowler} to ${last.batter} — ${getBallLabel(last)} (${last.runsTotal} run${last.runsTotal === 1 ? '' : 's'}${last.isWicket ? `, WICKET: ${last.wicketType}` : ''}).`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Who is batting / bowling right now
  if (/\b(who is batting|who's batting|on strike|crease|current bowler|who is bowling|who's bowling)\b/.test(q)) {
    return {
      answer: `Currently at the crease for ${scorecard.battingTeam}: ${scorecard.striker || 'N/A'} (striker) and ${scorecard.nonStriker || 'N/A'} (non-striker), facing bowler ${scorecard.currentBowler || 'N/A'}. Partnership: ${scorecard.partnership.runs} runs off ${scorecard.partnership.balls} balls.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Toss / venue
  if (/\b(toss|venue|stadium|where is|ground)\b/.test(q)) {
    return {
      answer: `${match.title} is being played at ${match.venue}. Toss: ${match.toss}.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Highest scoring over
  if (/\b(best over|biggest over|highest over|expensive over)\b/.test(q)) {
    const overs = [
      ...i1.overSummaries.map((o) => ({ ...o, innings: 1 })),
      ...i2.overSummaries.map((o) => ({ ...o, innings: 2 })),
    ].sort((a, b) => b.runs - a.runs);
    if (!overs.length) {
      return { answer: 'No overs have been bowled yet.', refused: false, source: 'grounded-data' };
    }
    const top = overs[0];
    return {
      answer: `The highest-scoring over so far is Innings ${top.innings}, Over ${top.over} with ${top.runs} runs.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Current score / run rate / overs / match summary / result
  if (/\b(score|run rate|rr|overs|status|summary|result|won|winning|how many balls|who)\b/.test(q)) {
    const parts = [
      `${scorecard.battingTeam} are ${scorecard.runs}/${scorecard.wickets} in ${scorecard.overs} overs (RR ${scorecard.runRate})`,
    ];
    if (scorecard.chaseInfo) {
      parts.push(
        `chasing ${scorecard.chaseInfo.target} (need ${scorecard.chaseInfo.needed} from ${scorecard.chaseInfo.ballsRemaining} balls)`
      );
    }
    if (match.resultText) {
      parts.push(`Result: ${match.resultText}`);
    }
    return {
      answer: `${parts.join('; ')}. Total deliveries recorded: ${editionBalls.length}.`,
      refused: false,
      source: 'grounded-data',
    };
  }

  // Unknown / unsupported question -> explicitly refuse instead of guessing!
  return {
    answer: `I can't answer that from the stored data for ${match.title}. Try asking about the score, top scorer, leading wicket-taker, extras, boundaries, target, current batters/bowler, toss, venue, or fall of wickets.`,
    refused: true,
    source: 'grounded-guardrail',
  };
}

function buildDeterministicInningsSummary(inningsState) {
  const topBatter = [...inningsState.battingCard].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  const topBowler = [...inningsState.bowlingCard].sort((a, b) => b.wickets - a.wickets || a.economy - b.economy)[0];
  const bestOver = [...inningsState.overSummaries].sort((a, b) => b.runs - a.runs)[0];
  const totalFours = inningsState.battingCard.reduce((s, b) => s + b.fours, 0);
  const totalSixes = inningsState.battingCard.reduce((s, b) => s + b.sixes, 0);

  const highlights = [
    topBatter
      ? `Top knock: ${topBatter.name} made ${topBatter.runs} (${topBatter.balls} balls, ${topBatter.fours}x4, ${topBatter.sixes}x6, SR ${topBatter.strikeRate}).`
      : `${inningsState.battingTeam} posted ${inningsState.runs}/${inningsState.wickets} in ${inningsState.overs} overs.`,
    topBowler
      ? `Bowling highlight: ${topBowler.name} finished with ${topBowler.wickets}/${topBowler.runs} in ${topBowler.overs} overs (Econ ${topBowler.economy}).`
      : `Extras conceded: ${inningsState.extras.total}.`,
    bestOver
      ? `Biggest over: Over ${bestOver.over} yielded ${bestOver.runs} runs (${totalFours} fours & ${totalSixes} sixes in the innings).`
      : `Boundary tally: ${totalFours} fours and ${totalSixes} sixes.`,
  ];

  return {
    scoreText: `${inningsState.runs}/${inningsState.wickets} (${inningsState.overs} ov, RR ${inningsState.runRate})`,
    highlights,
    source: 'grounded-data',
  };
}

function createAIService(config) {
  function pickProvider() {
    if (config.aiProvider === 'gemini' && config.geminiApiKey) return 'gemini';
    if (config.aiProvider === 'groq' && config.groqApiKey) return 'groq';
    if (config.aiProvider === 'openrouter' && config.openRouterApiKey) return 'openrouter';
    if (config.aiProvider === 'auto') {
      if (config.geminiApiKey) return 'gemini';
      if (config.groqApiKey) return 'groq';
      if (config.openRouterApiKey) return 'openrouter';
    }
    return null;
  }

  async function callLLM(systemPrompt, userPrompt, maxTokens = 160, timeoutMs = 6000) {
    const provider = pickProvider();
    if (!provider) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      if (provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ parts: [{ text: userPrompt }] }],
            generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens },
          }),
        });
        if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
        const data = await resp.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        return text ? { text, source: `gemini:${config.geminiModel}` } : null;
      }

      const endpoint =
        provider === 'groq'
          ? 'https://api.groq.com/openai/v1/chat/completions'
          : 'https://openrouter.ai/api/v1/chat/completions';
      const apiKey = provider === 'groq' ? config.groqApiKey : config.openRouterApiKey;
      const model = provider === 'groq' ? config.groqModel : config.openRouterModel;

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!resp.ok) throw new Error(`${provider} HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data?.choices?.[0]?.message?.content?.trim();
      return text ? { text, source: `${provider}:${model}` } : null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateCommentary(ball, context = {}) {
    const fallback = generateDeterministicCommentary(ball, context);
    const provider = pickProvider();
    if (!provider) {
      return { commentary: fallback, source: 'grounded-template' };
    }

    const facts = JSON.stringify({
      over: `${ball.over - 1}.${ball.legalBall ? ball.ballInOver : ball.ballInOver + '*'}`,
      bowler: ball.bowler,
      batter: ball.batter,
      runsTotal: ball.runsTotal,
      runsBatter: ball.runsBatter,
      extraType: ball.extraType,
      isWicket: ball.isWicket,
      wicketType: ball.wicketType,
      dismissedPlayer: ball.dismissedPlayer,
      score: context.scoreText || undefined,
    });

    try {
      const llm = await callLLM(
        'You are a crisp cricket commentator. Write exactly ONE punchy line (max 20 words) using ONLY the facts provided. Never invent shots, fielding positions, speeds, or numbers not in the data.',
        `Ball data: ${facts}`,
        60,
        4000
      );
      if (llm && llm.text) {
        const clean = llm.text.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '');
        if (verifyNumericGrounding(clean, facts).ok) {
          return { commentary: clean, source: llm.source };
        }
      }
    } catch {
      // Never block or fail the live feed when LLM commentary fails
    }

    return { commentary: fallback, source: 'grounded-template' };
  }

  async function askMatch({ question, match, scorecard, editionBalls }) {
    const cleanQ = String(question || '').trim();
    if (!cleanQ) {
      const err = new Error('question is required.');
      err.status = 400;
      throw err;
    }

    // Always check hard refusal guardrail first so we never leak speculation
    const hardRefusal = detectUnanswerableQuestion(cleanQ, scorecard);
    if (hardRefusal) {
      return { answer: hardRefusal, refused: true, source: 'grounded-guardrail', grounded: true };
    }

    const factsText = buildMatchFactsText(match, scorecard, editionBalls);
    const provider = pickProvider();
    if (provider && editionBalls.length > 0) {
      try {
        const llm = await callLLM(
          'You are Krikbuzz Match AI. Answer the user question using ONLY the provided match data. Never invent any number or fact. If the provided data cannot answer the question, reply starting with "I cannot answer that from the stored match data." Keep answers concise (1-3 sentences).',
          `MATCH DATA:\n${factsText}\n\nQUESTION: ${cleanQ}`,
          180,
          6000
        );
        if (llm && llm.text) {
          const check = verifyNumericGrounding(llm.text, factsText);
          if (check.ok) {
            const refused = /cannot answer|don't have|not available in the stored/i.test(llm.text);
            return { answer: llm.text, refused, source: llm.source, grounded: true };
          }
          // LLM hallucinated a number -> fall back strictly to verified deterministic answer!
        }
      } catch {
        // Fallback below
      }
    }

    const fallback = answerQuestionFromData(cleanQ, match, scorecard, editionBalls);
    return { ...fallback, grounded: true };
  }

  async function moderateMessage(text) {
    // 1. Instant local guardrail (always enforced)
    const local = checkLocalModeration(text);
    if (!local.allowed) return local;

    // 2. Optional LLM secondary check for subtle harassment/hate speech
    const provider = pickProvider();
    if (!provider) return local;

    try {
      const llm = await callLLM(
        'You are a strict live-sports chat moderator. Classify if the message contains abuse, harassment, slurs, threats, hate speech, or spam. Reply with ONLY JSON: {"allowed":true} or {"allowed":false,"category":"abuse","reason":"short reason"}.',
        `Message: ${JSON.stringify(text)}`,
        60,
        2500
      );
      if (llm && llm.text) {
        const jsonMatch = llm.text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.allowed === false) {
            return {
              allowed: false,
              category: parsed.category || 'abuse',
              reason: parsed.reason || 'Message blocked by AI moderation.',
              source: llm.source,
            };
          }
        }
      }
    } catch {
      // Fail open to local guardrail result if external LLM times out
    }
    return local;
  }

  async function generateInningsSummary(inningsState) {
    const fallback = buildDeterministicInningsSummary(inningsState);
    const provider = pickProvider();
    if (!provider) return fallback;

    const facts = JSON.stringify({
      team: inningsState.battingTeam,
      score: fallback.scoreText,
      topBatters: [...inningsState.battingCard].sort((a, b) => b.runs - a.runs).slice(0, 3),
      topBowlers: [...inningsState.bowlingCard].sort((a, b) => b.wickets - a.wickets || a.economy - b.economy).slice(0, 3),
      extras: inningsState.extras,
      bestOver: [...inningsState.overSummaries].sort((a, b) => b.runs - a.runs)[0] || null,
    });

    try {
      const llm = await callLLM(
        'Summarize this cricket innings with exactly 3 short highlight bullets as a JSON array of 3 strings. Use ONLY numbers from the JSON provided.',
        facts,
        200,
        5000
      );
      if (llm && llm.text) {
        const arrMatch = llm.text.match(/\[[\s\S]*\]/);
        if (arrMatch) {
          const parsed = JSON.parse(arrMatch[0]);
          if (
            Array.isArray(parsed) &&
            parsed.length === 3 &&
            parsed.every((s) => typeof s === 'string' && verifyNumericGrounding(s, facts).ok)
          ) {
            return {
              scoreText: fallback.scoreText,
              highlights: parsed,
              source: llm.source,
            };
          }
        }
      }
    } catch {
      // Use deterministic grounded summary
    }
    return fallback;
  }

  return {
    getActiveProvider: () => pickProvider() || 'grounded-local',
    generateCommentary,
    askMatch,
    moderateMessage,
    generateInningsSummary,
    verifyNumericGrounding,
    detectUnanswerableQuestion,
  };
}

module.exports = {
  createAIService,
  verifyNumericGrounding,
  detectUnanswerableQuestion,
  generateDeterministicCommentary,
  answerQuestionFromData,
  buildDeterministicInningsSummary,
};
