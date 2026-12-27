'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { computeScorecard, getBallLabel } = require('./cricket');

function createWSHub({ server, db, pubsub, config }) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const rooms = new Map(); // matchId -> Set<clientState>

  function getRoom(matchId) {
    if (!rooms.has(matchId)) {
      rooms.set(matchId, new Set());
    }
    return rooms.get(matchId);
  }

  function safeSend(ws, serialized) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }

  function dispatchToClient(client, event, serialized) {
    if (client.replaying) {
      client.liveBuffer.push({ event, serialized });
      return;
    }
    if (event.type === 'ball') {
      if (event.seq <= client.lastSeqSent) {
        return; // deduplicate
      }
      client.lastSeqSent = event.seq;
    }
    safeSend(client.ws, serialized);
  }

  function broadcast(event) {
    const matchId = event.matchId;
    if (!matchId) return;
    const room = rooms.get(matchId);
    if (!room || room.size === 0) return;

    // Serialize ONCE for all connected clients (fast fan-out for 50..10k clients)
    const serialized = JSON.stringify(event);
    for (const client of room) {
      dispatchToClient(client, event, serialized);
    }
  }

  const unsubscribe = pubsub.subscribe(broadcast);

  wss.on('connection', (ws, req) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      ws.close(1008, 'Invalid URL');
      return;
    }

    const matchId = url.searchParams.get('matchId') || 'demo';
    const hasSince = url.searchParams.has('since');
    const rawSince = Number.parseInt(url.searchParams.get('since') || '0', 10);
    const sinceSeq = Number.isFinite(rawSince) && rawSince >= 0 ? rawSince : 0;

    const match = db.getMatch(matchId);
    if (!match) {
      ws.send(JSON.stringify({ type: 'error', error: `Match '${matchId}' not found.` }));
      ws.close(1008, 'Match not found');
      return;
    }

    const client = {
      ws,
      matchId,
      isAlive: true,
      replaying: true,
      lastSeqSent: sinceSeq,
      liveBuffer: [],
    };

    ws.on('pong', () => {
      client.isAlive = true;
    });

    // Register client in room BEFORE reading DB so zero live events slip between replay & live
    const room = getRoom(matchId);
    room.add(client);

    try {
      const editionBalls = db.getEditionBalls(matchId, match.edition);
      const scorecard = computeScorecard(match, editionBalls);
      const summaries = db.getInningsSummaries(matchId, match.edition);

      // Determine missed balls:
      // If caller provided since=<seq>, replay EVERY ball strictly after seq (ordered ascending).
      // If caller omitted since, start from latest seq (welcome sends current scorecard + recentBalls).
      const missedBalls = hasSince ? db.getBallsSince(matchId, sinceSeq) : [];

      safeSend(
        ws,
        JSON.stringify({
          type: 'welcome',
          matchId,
          since: sinceSeq,
          latestSeq: scorecard.latestSeq,
          replayCount: missedBalls.length,
          scorecard,
          summaries,
          instanceId: config.instanceId,
          timestamp: Date.now(),
        })
      );

      // 1) Replay missed balls strictly in ascending seq order BEFORE live ones
      if (hasSince) {
        for (const ball of missedBalls) {
          if (ball.seq <= client.lastSeqSent) continue;
          const replayMsg = {
            type: 'ball',
            matchId,
            seq: ball.seq,
            replayed: true,
            label: getBallLabel(ball),
            ball,
            timestamp: Date.now(),
          };
          safeSend(ws, JSON.stringify(replayMsg));
          client.lastSeqSent = ball.seq;
        }
        safeSend(
          ws,
          JSON.stringify({
            type: 'replay_complete',
            matchId,
            replayedCount: missedBalls.length,
            lastSeq: client.lastSeqSent,
          })
        );
      } else {
        client.lastSeqSent = scorecard.latestSeq;
      }

      // 2) Drain any live events buffered during replay, deduplicating by seq
      while (client.liveBuffer.length > 0) {
        const item = client.liveBuffer.shift();
        if (item.event.type === 'ball') {
          if (item.event.seq <= client.lastSeqSent) continue;
          client.lastSeqSent = item.event.seq;
        }
        safeSend(ws, item.serialized);
      }
    } catch (err) {
      console.error('[wsHub] replay error:', err.message);
      safeSend(ws, JSON.stringify({ type: 'error', error: 'Failed to replay missed balls.' }));
    } finally {
      client.replaying = false;
    }

    // Allow client to explicitly send ping or request replay catch-up message
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ping') {
          safeSend(ws, JSON.stringify({ type: 'pong', timestamp: Date.now() }));
        } else if (msg.type === 'sync' && Number.isFinite(msg.since)) {
          const syncSince = Math.max(0, Math.floor(msg.since));
          const balls = db.getBallsSince(matchId, syncSince);
          for (const ball of balls) {
            if (ball.seq <= client.lastSeqSent) continue;
            safeSend(
              ws,
              JSON.stringify({
                type: 'ball',
                matchId,
                seq: ball.seq,
                replayed: true,
                label: getBallLabel(ball),
                ball,
                timestamp: Date.now(),
              })
            );
            client.lastSeqSent = ball.seq;
          }
          safeSend(ws, JSON.stringify({ type: 'replay_complete', matchId, lastSeq: client.lastSeqSent }));
        }
      } catch {
        // ignore malformed client messages
      }
    });

    ws.on('close', () => {
      room.delete(client);
      if (room.size === 0) rooms.delete(matchId);
    });

    ws.on('error', () => {
      room.delete(client);
      if (room.size === 0) rooms.delete(matchId);
    });
  });

  // Heartbeat every 30s to reap stale connections
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          client.ws.terminate();
          room.delete(client);
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }, 30_000);
  heartbeat.unref();

  return {
    getClientCount(matchId = null) {
      if (matchId) return rooms.get(matchId)?.size || 0;
      let total = 0;
      for (const r of rooms.values()) total += r.size;
      return total;
    },
    close() {
      clearInterval(heartbeat);
      unsubscribe();
      for (const room of rooms.values()) {
        for (const client of room) {
          client.ws.close(1001, 'Server shutting down');
        }
      }
      rooms.clear();
      wss.close();
    },
  };
}

module.exports = { createWSHub };
