import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { ChannelName, Config } from './config.ts';

export interface Message { to: string; code: string; appName: string; minutes: number }
/** Sends one message. Returns the provider's message id when it has one. */
export type Send = (m: Message) => Promise<string | null>;
export type Channels = Partial<Record<ChannelName, Send>>;

/** Carries only what is safe to log: never the provider's raw reply, which can echo the message. */
export class SendError extends Error {}

const TIMEOUT_MS = 10_000;

const smsText = (m: Message) => `${m.code} is your ${m.appName} code. It expires in ${m.minutes} min. Don't share it with anyone.`;
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function post(fetcher: typeof fetch, name: string, url: string, init: RequestInit): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await fetcher(url, { ...init, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new SendError(`${name}: ${(e as Error).name === 'TimeoutError' ? 'timed out' : 'could not connect'}`);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, any> | null;
  if (!res.ok) {
    const code = body?.error?.code ?? body?.code;
    throw new SendError(`${name}: HTTP ${res.status}${Number.isInteger(code) ? `, error ${code}` : ''}`);
  }
  return body ?? {};
}

export function createChannels(config: Config, fetcher: typeof fetch = fetch, print: (line: string) => void = console.log): Channels {
  if (config.dev) {
    const printer = (channel: ChannelName): Send => async (m) => {
      print(`[dev] ${channel} to ${m.to}: ${smsText(m)}`);
      return null;
    };
    return { whatsapp: printer('whatsapp'), sms: printer('sms'), email: printer('email') };
  }

  const channels: Channels = {};
  const { whatsapp, sms, email } = config;

  if (whatsapp) {
    channels.whatsapp = async (m) => {
      const body = await post(fetcher, 'whatsapp', `https://graph.facebook.com/${whatsapp.apiVersion}/${whatsapp.phoneNumberId}/messages`, {
        headers: { Authorization: `Bearer ${whatsapp.accessToken}`, 'Content-Type': 'application/json' },
        // Authentication templates take the code twice: in the text and behind the "Copy code" button.
        body: JSON.stringify({
          messaging_product: 'whatsapp', recipient_type: 'individual', to: m.to.slice(1), type: 'template',
          template: {
            name: whatsapp.template, language: { code: whatsapp.language },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: m.code }] },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: m.code }] },
            ],
          },
        }),
      });
      return body.messages?.[0]?.id ?? null;
    };
  }

  if (sms?.provider === 'twilio') {
    channels.sms = async (m) => {
      const body = await post(fetcher, 'twilio', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sms.accountSid)}/Messages.json`, {
        headers: { Authorization: `Basic ${Buffer.from(`${sms.accountSid}:${sms.authToken}`).toString('base64')}` },
        body: new URLSearchParams({ To: m.to, [sms.from.startsWith('MG') ? 'MessagingServiceSid' : 'From']: sms.from, Body: smsText(m) }),
      });
      return body.sid ?? null;
    };
  } else if (sms?.provider === 'http') {
    channels.sms = async (m) => {
      const body = JSON.stringify({ to: m.to, text: smsText(m) });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', sms.signingSecret).update(`${timestamp}.${body}`).digest('hex');
      const reply = await post(fetcher, 'sms gateway', sms.url, {
        headers: { 'Content-Type': 'application/json', 'X-Latchcode-Timestamp': timestamp, 'X-Latchcode-Signature': `sha256=${signature}` },
        body,
      });
      return typeof reply.id === 'string' ? reply.id : null;
    };
  }

  if (email) {
    const transport = nodemailer.createTransport({
      url: email.smtpUrl, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS,
    });
    channels.email = async (m) => {
      try {
        const info = await transport.sendMail({
          from: email.from, to: m.to, subject: `${m.code} is your ${m.appName} code`,
          text: `${m.code}\n\nThis is your ${m.appName} code. It expires in ${m.minutes} minutes.\nIf you didn't ask for it, you can ignore this email. Never share this code.`,
          html: `<div style="font-family:system-ui,sans-serif;max-width:440px;padding:24px;color:#17211d"><p>Your ${escapeHtml(m.appName)} code is:</p><p style="font:600 34px ui-monospace,monospace;letter-spacing:6px;margin:20px 0">${m.code}</p><p>It expires in ${m.minutes} minutes.</p><p style="color:#5d6b65;font-size:14px">If you didn't ask for it, you can ignore this email. Never share this code.</p></div>`,
        });
        return info.messageId ?? null;
      } catch (e) {
        const { code, responseCode } = e as { code?: string; responseCode?: number };
        throw new SendError(`smtp: ${code ?? 'failed'}${responseCode ? ` ${responseCode}` : ''}`);
      }
    };
  }
  return channels;
}
