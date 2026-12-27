'use strict';

/**
 * Evaluation load test:
 * 1) Connects 50 simultaneous WebSocket clients to /ws?matchId=demo
 * 2) Fires live balls via admin POST /api/matches/demo/simulate
 * 3) Asserts ALL 50 clients receive every ball within 1000 ms
 * 4) Disconnects 10 clients, emits 5 balls, reconnects with since=<lastSeq>,
 *    and verifies exact ordered gap-free replay before live delivery.
 */
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { startServer } = require('../server/index');

const CLIENT_COUNT = 50;

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const state = { ws, received: [], seqTimes: new Map() };
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        state.received.push(msg.seq);
        state.seqTimes.set(msg.seq, Date.now());
      }
    });
    ws.once('open', () => resolve(state));
    ws.once('error', reject);
  });
}

async function waitForAllSeq(clients, targetSeq, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (clients.every((c) => c.seqTimes.has(targetSeq))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  const missing = clients.filter((c) => !c.seqTimes.has(targetSeq)).length;
  throw new Error(`${missing}/${clients.length} clients did not receive seq ${targetSeq} within ${timeoutMs}ms`);
}

async function main() {
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    simulatorEnabled: false,
    redisUrl: '',
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const wsUrl = `ws://127.0.0.1:${srv.port}/ws?matchId=demo`;

  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'Admin@123' }),
    });
    const { token } = await loginRes.json();

    console.log(`Connecting ${CLIENT_COUNT} simultaneous WebSocket clients...`);
    const clients = await Promise.all(Array.from({ length: CLIENT_COUNT }, () => connectClient(wsUrl)));

    let maxLatencyMs = 0;
    const BALLS = 5;
    for (let i = 1; i <= BALLS; i++) {
      const tSent = Date.now();
      const simRes = await fetch(`${base}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const { ball } = await simRes.json();
      await waitForAllSeq(clients, ball.seq, 1000);
      for (const c of clients) {
        const latency = c.seqTimes.get(ball.seq) - tSent;
        if (latency > maxLatencyMs) maxLatencyMs = latency;
      }
      assert.ok(maxLatencyMs < 1000, `Latency exceeded 1s: ${maxLatencyMs}ms`);
    }
    console.log(`PASS: All ${CLIENT_COUNT} clients received ${BALLS} live balls. Max latency: ${maxLatencyMs}ms (< 1000ms).`);

    // Disconnect 10 clients at seq 5, emit 5 more balls (6..10), reconnect with since=5
    const dropped = clients.slice(0, 10);
    dropped.forEach((c) => c.ws.close());
    await new Promise((r) => setTimeout(r, 80));

    for (let i = 0; i < 5; i++) {
      await fetch(`${base}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    const reconnected = await Promise.all(
      dropped.map(() => connectClient(`${wsUrl}&since=5`))
    );
    await waitForAllSeq(reconnected, 10, 1500);
    for (const c of reconnected) {
      assert.deepEqual(c.received.slice(0, 5), [6, 7, 8, 9, 10]);
    }
    console.log('PASS: All 10 reconnecting clients replayed missed balls [6,7,8,9,10] in exact order.');

    clients.slice(10).forEach((c) => c.ws.close());
    reconnected.forEach((c) => c.ws.close());
  } finally {
    await srv.shutdown();
  }
}

main().catch((err) => {
  console.error('LOAD TEST FAILED:', err);
  process.exit(1);
});
