'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { startServer } = require('../server/index');

function waitForOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

function collectMessagesUntil(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS message. Got ${messages.length} msgs.`));
    }, timeoutMs);

    function onMsg(raw) {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      if (predicate(msg, messages)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(messages);
      }
    }
    ws.on('message', onMsg);
  });
}

test('Krikbuzz Live full REST + WebSocket contract suite', async () => {
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    simulatorEnabled: false,
    demoMaxOvers: 2,
    redisUrl: '',
    geminiApiKey: '',
    groqApiKey: '',
    openRouterApiKey: '',
  });

  const base = `http://127.0.0.1:${srv.port}`;
  const wsBase = `ws://127.0.0.1:${srv.port}`;

  try {
    // 1. Health contract
    let res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.status, 'ok');

    // 2. Auth contract: signup enforces 'fan' even if role:'admin' is sent
    res = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'fan1@test.com',
        password: 'password123',
        name: 'Fan One',
        role: 'admin',
      }),
    });
    assert.equal(res.status, 201);
    const fan1 = await res.json();
    assert.ok(fan1.token);
    assert.equal(fan1.user.role, 'fan');

    // Login wrong password -> 401
    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan1@test.com', password: 'wrong' }),
    });
    assert.equal(res.status, 401);

    // Login seeded admin
    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'Admin@123' }),
    });
    assert.equal(res.status, 200);
    const admin = await res.json();
    assert.equal(admin.user.role, 'admin');

    // 3. Simulate endpoint is admin-only
    res = await fetch(`${base}/api/matches/demo/simulate`, { method: 'POST' });
    assert.equal(res.status, 401);

    res = await fetch(`${base}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1.token}` },
    });
    assert.equal(res.status, 403);

    // 4. Predictions before over 1 starts: exact / adjacent / duplicate / invalid
    const fan2Res = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fan2@test.com', password: 'password123', name: 'Fan Two' }),
    });
    const fan2 = await fan2Res.json();

    // Invalid bucket -> 400
    res = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan1.token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '99+' }),
    });
    assert.equal(res.status, 400);

    // fan1 picks 6-10 for Inn 1 Over 1
    res = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan1.token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(res.status, 201);

    // Duplicate prediction rejected -> 409
    res = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan1.token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    });
    assert.equal(res.status, 409);

    // fan2 picks 0-5 for Inn 1 Over 1
    res = await fetch(`${base}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan2.token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    });
    assert.equal(res.status, 201);

    // 5. Simulate over 1 with exact total 8 runs (4 + 1 + 1 + 1 + 1 + 0 = 8 -> bucket '6-10')
    // fan1 gets 10 pts (exact), fan2 gets 3 pts (adjacent)
    const outcomes = ['four', 'one', 'one', 'one', 'one', 'dot'];
    for (let i = 0; i < outcomes.length; i++) {
      res = await fetch(`${base}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
        body: JSON.stringify({ outcome: outcomes[i] }),
      });
      assert.equal(res.status, 200);
      if (i === 0) {
        // Now over 1 has started -> new prediction for over 1 must be LOCKED (409)!
        const lockRes = await fetch(`${base}/api/matches/demo/predictions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
        });
        assert.equal(lockRes.status, 409);
      }
    }

    // Check leaderboard scoring
    res = await fetch(`${base}/api/matches/demo/leaderboard`);
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.leaderboard[0].name, 'Fan One');
    assert.equal(body.leaderboard[0].points, 10);
    assert.equal(body.leaderboard[1].name, 'Fan Two');
    assert.equal(body.leaderboard[1].points, 3);

    // 6. GET /api/matches & /api/matches/demo/balls?since=2
    res = await fetch(`${base}/api/matches`);
    body = await res.json();
    assert.ok(body.matches.some((m) => m.id === 'demo'));

    res = await fetch(`${base}/api/matches/demo/balls?since=2`);
    body = await res.json();
    assert.deepEqual(
      body.balls.map((b) => b.seq),
      [3, 4, 5, 6]
    );

    // 7. WebSocket reconnect replay contract: since=2 must replay seq 3,4,5,6 in order BEFORE live seq 7!
    const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=2`);
    const replayPromise = collectMessagesUntil(ws, (m) => m.type === 'replay_complete');
    await waitForOpen(ws);
    const replayMsgs = await replayPromise;
    const replayedBalls = replayMsgs.filter((m) => m.type === 'ball');
    assert.deepEqual(
      replayedBalls.map((m) => m.seq),
      [3, 4, 5, 6]
    );

    // Trigger live ball seq 7 and verify it arrives over WS
    const livePromise = collectMessagesUntil(ws, (m) => m.type === 'ball' && m.seq === 7);
    await fetch(`${base}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ outcome: 'six' }),
    });
    const liveMsgs = await livePromise;
    assert.ok(liveMsgs.some((m) => m.type === 'ball' && m.seq === 7));
    ws.close();

    // 8. Complete innings 1 (demoMaxOvers=2) and verify AI innings summary (3 highlights)
    const wsSummary = new WebSocket(`${wsBase}/ws?matchId=demo`);
    const summaryPromise = collectMessagesUntil(wsSummary, (m) => m.type === 'innings_summary', 4000);
    await waitForOpen(wsSummary);
    for (let i = 0; i < 5; i++) {
      await fetch(`${base}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
        body: JSON.stringify({ outcome: 'two' }),
      });
    }
    const summaryMsgs = await summaryPromise;
    const summaryEvent = summaryMsgs.find((m) => m.type === 'innings_summary');
    assert.equal(summaryEvent.summary.innings, 1);
    assert.equal(summaryEvent.summary.highlights.length, 3);
    wsSummary.close();

    // 9. Chat moderation (422) & rate limit (5 msgs / 10s -> 6th returns 429)
    res = await fetch(`${base}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan1.token}` },
      body: JSON.stringify({ text: 'You are an idiot moron' }),
    });
    assert.equal(res.status, 422);

    // Send 5 valid messages for fan2 (note: failed moderated message above did NOT consume fan2's quota)
    for (let i = 1; i <= 5; i++) {
      res = await fetch(`${base}/api/matches/demo/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan2.token}` },
        body: JSON.stringify({ text: `Great shot number ${i}!` }),
      });
      assert.equal(res.status, 201);
    }
    // 6th within 10s -> 429
    res = await fetch(`${base}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan2.token}` },
      body: JSON.stringify({ text: 'One too many!' }),
    });
    assert.equal(res.status, 429);

    // 10. Ask the match AI grounded answer + refusal guardrail
    res = await fetch(`${base}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Who is the top scorer?' }),
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.refused, false);
    assert.ok(body.answer.length > 10);

    res = await fetch(`${base}/api/matches/demo/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What is the weather forecast tomorrow?' }),
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.refused, true);
  } finally {
    await srv.shutdown();
  }
});
