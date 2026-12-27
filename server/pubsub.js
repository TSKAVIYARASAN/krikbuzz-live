'use strict';

const { EventEmitter } = require('node:events');

const CHANNEL = 'krikbuzz:events';

async function createPubSub(config) {
  const local = new EventEmitter();
  local.setMaxListeners(0);

  let mode = 'memory';
  let pubClient = null;
  let subClient = null;

  if (config.redisUrl) {
    try {
      const redis = require('redis');
      pubClient = redis.createClient({ url: config.redisUrl });
      subClient = pubClient.duplicate();
      pubClient.on('error', (err) => console.error('[redis-pub] error:', err.message));
      subClient.on('error', (err) => console.error('[redis-sub] error:', err.message));
      await Promise.all([pubClient.connect(), subClient.connect()]);
      await subClient.subscribe(CHANNEL, (raw) => {
        try {
          const event = JSON.parse(raw);
          local.emit('event', event);
        } catch (err) {
          console.error('[redis-sub] parse error:', err.message);
        }
      });
      mode = 'redis';
      console.log(`[pubsub] Connected to Redis pub/sub (${config.redisUrl}) as ${config.instanceId}`);
    } catch (err) {
      console.warn(`[pubsub] Redis unavailable (${err.message}); falling back to in-memory bus.`);
      pubClient = null;
      subClient = null;
      mode = 'memory';
    }
  }

  return {
    getMode: () => mode,
    subscribe(handler) {
      local.on('event', handler);
      return () => local.off('event', handler);
    },
    async publish(event) {
      const payload = { ...event, instanceId: config.instanceId };
      if (mode === 'redis' && pubClient) {
        await pubClient.publish(CHANNEL, JSON.stringify(payload));
      } else {
        // Fan out synchronously on local bus for ultra-low latency (<1ms)
        local.emit('event', payload);
      }
    },
    async close() {
      if (subClient) {
        try {
          await subClient.quit();
        } catch {}
      }
      if (pubClient) {
        try {
          await pubClient.quit();
        } catch {}
      }
      local.removeAllListeners();
    },
  };
}

module.exports = { createPubSub };
