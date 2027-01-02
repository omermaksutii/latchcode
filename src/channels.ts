import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { ChannelName, Config } from './config.ts';
import { texts, type Locale } from './i18n.ts';

export interface Message { to: string; code: string; appName: string; minutes: number; locale: Locale; domain: string | null }
/** Sends one message. Returns the provider's message id when it has one. */
export type Send = (m: Message) => Promise<string | null>;
export type Channels = Partial<Record<ChannelName, Send>>;

/** Carries only what is safe to log: never the provider's raw reply, which can echo the message. */
export class SendError extends Error {
  /** The provider clearly said no, so the message isn't billed. After a timeout we can't know. */
  readonly refused: boolean;
  constructor(message: string, refused = false) { super(message); this.refused = refused; }
}

const TIMEOUT_MS = 10_000;

const words = (m: Message) => ({ code: m.code, app: m.appName, min: m.minutes });
/** The last line lets phones fill in the code, and only on that website: https://wicg.github.io/sms-one-time-codes/ */
const smsText = (m: Message) => `${texts(m.locale).sms(words(m))}${m.domain ? `\n\n@${m.domain} #${m.code}` : ''}`;
const GSM = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
/** How many messages an SMS is billed as. */
export function smsParts(m: Message): number {
  const text = smsText(m);
  const gsm = GSM.test(text);
  // These take two places in the SMS alphabet.
  const length = text.length + (gsm ? text.match(/[\^{}\\[~\]|€]/g)?.length ?? 0 : 0);
  const [one, many] = gsm ? [160, 153] : [70, 67];
  return length <= one ? 1 : Math.ceil(length / many);
}
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function post(fetcher: typeof fetch, name: string, url: string, init: RequestInit): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await fetcher(url, { ...init, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new SendError(`${name}: ${(e as Error).name === 'TimeoutError' ? 'timed out' : 'could not connect'}`);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, any> | null;
  if (!res.ok) {
    const code = body?.error?.code ?? body?.code;
    throw new SendError(`${name}: HTTP ${res.status}${Number.isInteger(code) ? `, error ${code}` : ''}`, res.status >= 400 && res.status < 500 && res.status !== 408);
  }
  return body ?? {};
}

export function createMailer({ smtpUrl, from }: { smtpUrl: string; from: string }) {
  const transport = nodemailer.createTransport({
    url: smtpUrl, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS,
  });
  return async (mail: { to: string; subject: string; text: string; html?: string }): Promise<string | null> => {
    try {
      return (await transport.sendMail({ from, ...mail })).messageId ?? null;
    } catch (e) {
      const { code, responseCode } = e as { code?: string; responseCode?: number };
      throw new SendError(`smtp: ${code ?? 'failed'}${responseCode ? ` ${responseCode}` : ''}`);
    }
  };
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
            name: whatsapp.template, language: { code: whatsapp.languages[m.locale] ?? whatsapp.language },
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
    const mail = createMailer(email);
    channels.email = (m) => {
      const t = texts(m.locale), w = words(m);
      return mail({
        to: m.to, subject: t.subject(w), text: `${t.intro(w)}\n\n${m.code}\n\n${t.expiry(w)}\n${t.ignore}`,
        html: `<div lang="${m.locale}" style="font-family:system-ui,sans-serif;max-width:440px;padding:24px;color:#17211d"><p>${escapeHtml(t.intro(w))}</p><p style="font:600 34px ui-monospace,monospace;letter-spacing:6px;margin:20px 0">${m.code}</p><p>${escapeHtml(t.expiry(w))}</p><p style="color:#5d6b65;font-size:14px">${escapeHtml(t.ignore)}</p></div>`,
      });
    };
  }
  return channels;
}
