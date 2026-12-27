'use strict';

const http = require('node:http');
const { config } = require('./config');
const { createDatabase } = require('./db');
const { createAuthService } = require('./auth');
const { createPredictionService } = require('./predictions');
const { createChatService } = require('./chat');
const { createAIService } = require('./ai');
const { createPubSub } = require('./pubsub');
const { createMatchSimulator } = require('./simulator');
const { createWSHub } = require('./wsHub');
const { createApp } = require('./app');

async function startServer(overrides = {}) {
  const effectiveConfig = { ...config, ...overrides };
  const db = createDatabase(effectiveConfig.dbPath);
  const authService = createAuthService(db, effectiveConfig);
  const admin = authService.seedAdmin();
  const predictionService = createPredictionService(db);
  const aiService = createAIService(effectiveConfig);
  const chatService = createChatService(db, aiService);
  const pubsub = await createPubSub(effectiveConfig);
  const simulator = createMatchSimulator({
    db,
    config: effectiveConfig,
    predictionService,
    aiService,
    pubsub,
  });

  simulator.ensureDemoMatch();

  let wsHub = null;
  const app = createApp({
    db,
    authService,
    predictionService,
    chatService,
    aiService,
    simulator,
    pubsub,
    getWsCount: () => (wsHub ? wsHub.getClientCount() : 0),
    config: effectiveConfig,
  });

  const server = http.createServer(app);
  wsHub = createWSHub({ server, db, pubsub, config: effectiveConfig });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(effectiveConfig.port, effectiveConfig.host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : effectiveConfig.port;

  simulator.start();

  console.log('==============================================');
  console.log(`  Krikbuzz Live [${effectiveConfig.instanceId}]`);
  console.log(`  HTTP:   http://localhost:${actualPort}`);
  console.log(`  WS:     ws://localhost:${actualPort}/ws?matchId=demo`);
  console.log(`  PubSub: ${pubsub.getMode()} | AI: ${aiService.getActiveProvider()}`);
  console.log(`  Admin:  ${admin.email}`);
  console.log('==============================================');

  async function shutdown() {
    simulator.stop();
    wsHub.close();
    await new Promise((resolve) => server.close(resolve));
    await pubsub.close();
    db.close();
  }

  return { server, app, db, wsHub, pubsub, simulator, port: actualPort, shutdown };
}

if (require.main === module) {
  let instance = null;
  startServer()
    .then((started) => {
      instance = started;
    })
    .catch((err) => {
      console.error('Failed to start Krikbuzz Live:', err);
      process.exit(1);
    });

  const handleSignal = async () => {
    if (instance) {
      await instance.shutdown();
    }
    process.exit(0);
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}

module.exports = { startServer };
