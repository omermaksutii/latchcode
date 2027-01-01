import { createMailer, post, SendError } from './channels.ts';
import type { ChannelName, Config } from './config.ts';

const FAILURES_BEFORE_ALERT = 5;
const QUIET_MS = 3_600_000;

export interface Alerts {
  enabled: boolean;
  /** Tells the owner. At most one alert an hour for the same key. Never throws. */
  notify(key: string, text: string): void;
  /** Counts failures in a row: one bad number is normal, five in a row is a broken channel. */
  record(channel: ChannelName, stage: 'sending' | 'delivery', error: string | null): void;
  idle(): Promise<void>;
}

export function createAlerts(config: Config, { fetcher = fetch, log = console.error }: { fetcher?: typeof fetch; log?: (line: string) => void } = {}): Alerts {
  const { telegram, email } = config.alerts;
  const routes: ((text: string) => Promise<unknown>)[] = [];
  if (config.dev) routes.push(async (text) => log(`[dev] alert: ${text}`));
  else {
    if (telegram) {
      routes.push((text) => post(fetcher, 'telegram', `https://api.telegram.org/bot${telegram.botToken}/sendMessage`, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: telegram.chatId, text: `Latchcode: ${text}` }),
      }));
    }
    if (email && config.email) {
      const mail = createMailer(config.email);
      routes.push((text) => mail({ to: email, subject: 'Latchcode alert', text }));
    }
  }

  const lastSent = new Map<string, number>();
  const streaks = new Map<string, number>();
  const jobs = new Set<Promise<unknown>>();

  const notify = (key: string, text: string) => {
    const now = Date.now();
    for (const [k, at] of lastSent) if (now - at >= QUIET_MS) lastSent.delete(k);
    if (lastSent.has(key)) return;
    lastSent.set(key, now);
    for (const route of routes) {
      const job: Promise<unknown> = route(text)
        .catch((e) => log(`[alert] not delivered: ${e instanceof SendError ? e.message : 'unexpected error'}`))
        .finally(() => jobs.delete(job));
      jobs.add(job);
    }
  };

  return {
    enabled: routes.length > 0,
    notify,
    record(channel, stage, error) {
      const key = `${channel}:${stage}`;
      if (error === null) { streaks.delete(key); return; }
      const count = (streaks.get(key) ?? 0) + 1;
      streaks.set(key, count);
      if (count >= FAILURES_BEFORE_ALERT) notify(key, `${channel} ${stage} failed ${count} times in a row. Last error: ${error}`);
    },
    async idle() { await Promise.all(jobs); },
  };
}
