import { createAlerts } from './alerts.ts';
import { createChannels } from './channels.ts';
import { createCodeService } from './codes.ts';
import { loadConfig, type Config } from './config.ts';
import { openDb, purge } from './db.ts';
import { createHttpServer } from './server.ts';

let config: Config;
try {
  config = loadConfig(process.env);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const db = openDb(config.dbPath);
const channels = createChannels(config);
const alerts = createAlerts(config);
const codes = createCodeService(db, config, channels, alerts);
// A send that was cut off by a restart will never finish.
db.prepare("UPDATE codes SET status='failed', error='interrupted by a restart' WHERE status='sending'").run();
purge(db, config.retentionDays);
setInterval(() => purge(db, config.retentionDays), 3_600_000).unref();

const server = createHttpServer({ db, config, channels, codes, alerts });
server.listen(config.port, config.host, () => {
  console.log(`Latchcode is running on http://${config.host}:${config.port}`);
  console.log(`Channels: ${Object.keys(channels).join(', ') || 'none yet, add one in .env'}${config.dev ? ' (dev mode: codes are printed here, not sent)' : ''}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(async () => { await codes.idle(); await alerts.idle(); db.close(); process.exit(0); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 12_000).unref();
  });
}
