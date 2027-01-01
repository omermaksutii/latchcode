# Latchcode

Self-hosted one-time codes over the **official WhatsApp API, SMS and email**. If one channel fails, the next one is tried.

[![CI](https://github.com/omermaksutii/latchcode/actions/workflows/ci.yml/badge.svg)](https://github.com/omermaksutii/latchcode/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/license-MIT-123c36)](LICENSE)

![A code checked in the Latchcode dashboard](docs/try-it.png)

Your server makes two calls: one to send a code, one to check what the person typed. Latchcode handles the code, the limits and the delivery. It is one Node process, one SQLite file and one runtime dependency.

## Start in a minute

You need Node.js 22.18 or newer.

```bash
git clone https://github.com/omermaksutii/latchcode.git
cd latchcode
npm install
npm run setup   # writes .env and shows your dashboard password
npm start
```

Open http://localhost:4600, create an app and make an API key. You start in dev mode, so codes are printed in the terminal and nothing is sent.

## Use it

Send a code:

```bash
curl http://localhost:4600/v1/codes \
  -H "Authorization: Bearer $LATCHCODE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"phone":"+38970123456","email":"ana@example.com","ip":"203.0.113.7"}'
```

```json
{ "id": "vrf_…", "channel": "whatsapp", "expiresAt": "2027-01-02T10:05:00.000Z", "resendAfter": 60 }
```

Check it:

```bash
curl http://localhost:4600/v1/codes/verify \
  -H "Authorization: Bearer $LATCHCODE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"id":"vrf_…","code":"012345"}'
```

```json
{ "verified": true, "id": "vrf_…", "channel": "whatsapp", "phone": "+38970123456" }
```

Keep the `id` in the person's session and log in the `phone` or `email` from the second reply. When a request names both, only the one that received the code is returned, because only that one is proven.

A **test key** (`lc_test_…`) sends nothing and returns the code as `testCode`, so you can test your login flow. The full API is in [docs/openapi.yaml](docs/openapi.yaml).

### Errors

Errors look like `{"error":{"code":"wrong_code","message":"…","attemptsLeft":4}}`.

| Code | Meaning |
|---|---|
| `wrong_code` | Not correct. `attemptsLeft` says how many tries remain. |
| `expired`, `already_used`, `locked` | This code is finished. Ask for a new one. |
| `cooldown`, `recipient_limit`, `ip_limit`, `app_limit` | Too many codes. Wait `retryAfter` seconds. |
| `country_not_allowed`, `no_channel` | The app can't send to this recipient. |
| `send_failed` | Every channel failed. The reason is under Activity in the dashboard. |

## Set up channels

Fill in the channels you want in `.env`, set `DEV_MODE=false` and restart. Every setting is explained in [.env.example](.env.example).

**WhatsApp.** In Meta's WhatsApp Manager, create a template in the **Authentication** category with a **Copy code** button and wait for approval. You also need a phone number ID and a permanent access token. Meta charges per message. For delivery receipts, set the app secret and verify token, then point Meta's webhook for `messages` to `https://your-domain/webhooks/whatsapp`.

**SMS.** Use Twilio, or point `SMS_HTTP_URL` to your own gateway. It receives `{"to","text"}` with an `X-Latchcode-Signature` header: `sha256=` and the HMAC-SHA256 of `timestamp.body`, where the timestamp is in `X-Latchcode-Timestamp`.

**Email.** Any SMTP server.

Fallback happens when a provider refuses a message or doesn't answer. If a message is accepted but never arrives, offer a "send it another way" button that calls the API again with `"channels":["email"]` once the cooldown ends.

## Run it in production

```bash
npm run setup
# add your channels to .env
docker compose up -d --build
```

It listens on `127.0.0.1:4600`. Put a reverse proxy with HTTPS in front, and set `TRUST_PROXY=true` if it sets `X-Forwarded-For`. The dashboard needs HTTPS in production. Read [SECURITY.md](SECURITY.md) before you go live.

## Limits that are on by default

| Limit | Default |
|---|---|
| Wait between codes for one recipient | 60 seconds |
| Codes for one recipient | 5 an hour, 10 a day |
| Codes for one IP, when you pass `ip` | 20 an hour |
| Codes for one app | 200 an hour |
| Wrong tries for one code | 5 |
| Countries | All, until you set the allowed calling codes |

## Why not a free WhatsApp number?

Some projects send codes from a normal WhatsApp account through an unofficial client. That breaks WhatsApp's terms and the number can be banned at any time, and then nobody can log in. Latchcode uses only the official API. If you want to pay nothing per message, use email.

## Not included yet

Translated messages, several servers sharing one database, and automatic resending after a failed delivery receipt. Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
