/**
 * Worker: processes monitor and force-join jobs.
 * - monitor: check server status and (if save=true) start bot automatically when online.
 * - force-join: immediate start bot for that server (anyone can request).
 *
 * Uses: minecraft-server-util to check server status and botManager to run mineflayer bot.
 */

const path = require('path');
const fs = require('fs');
const { Worker, QueueScheduler, Queue } = require('bullmq');
const { status } = require('minecraft-server-util');
const MonitorBotManager = require('./botManager');
require('dotenv').config();

const DATA_FILE = path.resolve(__dirname, '../data/servers.json');
function loadServers() {
  if (!fs.existsSync(DATA_FILE)) return [];
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8') || '[]');
}
function saveServers(list) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2));
}

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const connection = { connection: { connectionString: redisUrl } };

// ensure queue scheduler
new QueueScheduler('monitor-queue', connection);

const worker = new Worker('monitor-queue', async job => {
  const { name, data } = job;
  const id = data.id;
  const servers = loadServers();
  const s = servers.find(x => x.id === id);
  if (!s) {
    console.warn('Server not found for job', id);
    return;
  }

  // helper to persist server state
  function persistState(update) {
    const all = loadServers();
    const i = all.findIndex(x => x.id === id);
    if (i >= 0) {
      all[i] = { ...all[i], ...update };
      saveServers(all);
    }
  }

  // check server status via ping
  async function checkOnline(host, port) {
    try {
      const res = await status(host, port, { timeout: 5000 });
      return res && (res.online ?? true);
    } catch (e) {
      return false;
    }
  }

  if (name === 'monitor') {
    const online = await checkOnline(s.host, s.port);
    persistState({ state: online ? 'online' : 'offline', lastSeen: new Date().toISOString() });

    if (online) {
      // if saved and not already running bot -> start bot automatically
      if (s.save && !MonitorBotManager.isBotRunning(id)) {
        const maxMs = (s.maxRunHours || 8) * 3600 * 1000;
        try {
          await MonitorBotManager.startBot(id, `${s.host}:${s.port}`, { username: s.botUsername, maxMs });
          console.log(`[worker] auto-started bot for ${s.name}`);
        } catch (e) {
          console.warn('auto start bot error', e.message);
        }
      }
    } else {
      // offline -> stop bot if running
      if (MonitorBotManager.isBotRunning(id)) {
        MonitorBotManager.stopBot(id);
        console.log(`[worker] stopped bot for ${s.name} because server offline`);
      }
    }
  } else if (name === 'force-join') {
    // immediate check and start bot once
    const online = await checkOnline(s.host, s.port);
    persistState({ state: online ? 'online' : 'offline', lastSeen: new Date().toISOString() });
    if (!online) {
      console.log(`[worker] force-join requested but server ${s.name} is offline`);
      return;
    }
    if (!MonitorBotManager.isBotRunning(id)) {
      const maxMs = (s.maxRunHours || 8) * 3600 * 1000;
      try {
        await MonitorBotManager.startBot(id, `${s.host}:${s.port}`, { username: s.botUsername, maxMs });
        console.log(`[worker] force-joined bot for ${s.name}`);
      } catch (e) {
        console.warn('force join start error', e.message);
      }
    } else {
      // refresh timer if already running
      await MonitorBotManager.startBot(id, `${s.host}:${s.port}`, { username: s.botUsername, maxMs: (s.maxRunHours || 8) * 3600 * 1000 });
      console.log(`[worker] bot already running for ${s.name}, refreshed timer`);
    }
  } else {
    console.warn('Unknown job', name);
  }

}, connection);

worker.on('failed', (job, err) => {
  console.error('Job failed', job.id, err && err.message);
});

console.log('Worker started, listening for monitor and force-join jobs...');