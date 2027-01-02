# Latchcode

Self-hosted one-time codes over the **official WhatsApp API, SMS and email**. If a message can't be sent or delivered, the next channel is tried.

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

Or with Docker, without cloning anything: see [Run it in production](#run-it-in-production).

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

`GET /v1/codes/vrf_…` returns the current `status` and `channel`. Poll it while the person waits if you want to show "We sent it by SMS instead".

Optional fields when sending:

| Field | Use |
|---|---|
| `locale` | Message language, such as `de` or `de-CH`. See [Languages](#languages). |
| `channels` | Your own order, such as `["email"]`. A different channel can be used at once, without waiting for the cooldown. |
| `ip` | The visitor's IP address, for the per-IP limit. |

A **test key** (`lc_test_…`) sends nothing and returns the code as `testCode`, so you can test your login flow. The full API is in [docs/openapi.yaml](docs/openapi.yaml).

### Errors

Errors look like `{"error":{"code":"wrong_code","message":"…","attemptsLeft":4}}`.

| Code | Meaning |
|---|---|
| `wrong_code` | Not correct. `attemptsLeft` says how many tries remain. |
| `code_replaced` | An older code, from a message that arrived late. Tell the person to check the latest one. It doesn't use up a try. |
| `expired`, `already_used`, `locked` | This code is finished. Ask for a new one. |
| `resending` | A new code is on its way by another channel. |
| `not_delivered` | No channel could deliver it. Ask for a new one. |
| `cooldown`, `recipient_limit`, `ip_limit`, `app_limit` | Too many codes. Wait `retryAfter` seconds. |
| `country_limit`, `budget_reached` | Too many messages to that country, or the daily budget is used up. Offer email. |
| `country_not_allowed`, `country_paused`, `no_channel` | The app can't send to this recipient. |
| `send_failed` | Every channel failed. The reason is under Activity in the dashboard. |

## Set up channels

Fill in the channels you want in `.env`, set `DEV_MODE=false` and restart. Every setting is explained in [.env.example](.env.example).

**WhatsApp.** In Meta's WhatsApp Manager, create a template in the **Authentication** category with a **Copy code** button and wait for approval. You also need a phone number ID and a permanent access token. Meta charges per message. If the template exists in more languages, list them in `WHATSAPP_TEMPLATE_LANGUAGES`.

**Turn on delivery receipts.** Meta often accepts a message and reports only later that the person has no WhatsApp. Set `WHATSAPP_APP_SECRET` and `WHATSAPP_VERIFY_TOKEN`, then point Meta's webhook for `messages` to `https://your-domain/webhooks/whatsapp`. Latchcode then sends a new code on the next channel by itself.

**SMS.** Use Twilio, or point `SMS_HTTP_URL` to your own gateway. It receives `{"to","text"}` with an `X-Latchcode-Signature` header: `sha256=` and the HMAC-SHA256 of `timestamp.body`, where the timestamp is in `X-Latchcode-Timestamp`.

**Email.** Any SMTP server.

**When the next channel is used.** When a provider refuses a message, doesn't answer, or WhatsApp reports that it wasn't delivered. Every attempt gets a new code under the same `id`, and the old one stops working. If the old message arrives late and its code is typed in, the reply is `code_replaced` and no try is lost. SMS and email have no delivery reports here, so offer a "send it another way" button that calls the API with `"channels":["email"]`.

## Languages

English, Albanian (`sq`), Macedonian (`mk`), German, French, Italian, Spanish and Turkish, for SMS and email. Each app has a main language, used when a request names none or one that isn't supported. An SMS with letters outside the basic SMS alphabet, as in Macedonian, Spanish and Turkish, holds 70 characters instead of 160 and may be billed as two.

## SMS autofill

Set the app's website in the dashboard and SMS messages end with `@example.com #012345`. Phones then offer to fill in the code, and only on that website. In your page, use:

```html
<input name="code" inputmode="numeric" autocomplete="one-time-code">
```

## Fraud and alerts

SMS fraud asks your form for thousands of codes to one country and never uses them. Latchcode compares codes sent with codes used, per app and country. When at least 50 finished codes in 24 hours were used less than 10% of the time, it pauses WhatsApp and SMS to that country for that app and tells you. Codes that are still valid and messages that weren't delivered don't count. Email keeps working. Resume a country in the dashboard under **Apps**, and change the numbers with `FRAUD_MIN_CODES` and `FRAUD_MIN_USED_PERCENT`.

**Number ranges.** Fraud often uses one block of numbers. When 10 different numbers in the same block of 10,000 got codes and less than 10% of them used one, only that block is paused. Change it with `FRAUD_RANGE_MIN_NUMBERS`.

**Country limit.** Set the most messages per country per hour for each app in the dashboard.

**Daily budget.** Set `DAILY_BUDGET` and your prices, and WhatsApp and SMS stop when the next message wouldn't fit. The cost is counted before a message is sent, so requests that arrive together can't go over. It covers the last 24 hours and all apps. It is an estimate from your prices, so set a spending limit at your provider too.

In all these cases, a request that also names an `email` is sent there instead. The same goes for numbers outside your allowed countries, so send both when you have both.

Set a Telegram bot, an email address, or both to be told when:

- a country or number range is paused, or a country reaches its limit
- half of the daily budget is used, and when all of it is
- an hour has at least 30 messages and 3 times the usual number for that time of day, compared with the past week (from the second day on)
- a channel fails 5 times in a row

 You get at most one alert an hour for the same problem, and it never contains a code or a phone number.

## Run it in production

```bash
curl -O https://raw.githubusercontent.com/omermaksutii/latchcode/main/compose.yaml
curl -o .env https://raw.githubusercontent.com/omermaksutii/latchcode/main/.env.example
# fill in LATCHCODE_SECRET (openssl rand -hex 32), ADMIN_PASSWORD and your channels in .env
docker compose up -d
```

The image is `ghcr.io/omermaksutii/latchcode`, for Intel/AMD and ARM. It listens on `127.0.0.1:4600`. Put a reverse proxy with HTTPS in front and set `TRUST_PROXY=true`. The dashboard needs HTTPS in production.

With Caddy, this is the whole file, and it gets the certificate by itself:

```
codes.example.com {
	reverse_proxy 127.0.0.1:4600
}
```

With nginx, inside your HTTPS `server` block:

```nginx
location / {
    proxy_pass http://127.0.0.1:4600;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

For a second login step, run `npm run totp`, or `docker compose run --rm latchcode node scripts/totp.ts`. Read [SECURITY.md](SECURITY.md) before you go live.

## Limits that are on by default

| Limit | Default |
|---|---|
| Wait between codes for one recipient on the same channel | 60 seconds |
| Codes for one recipient | 5 an hour, 10 a day |
| Codes for one IP, when you pass `ip` | 20 an hour |
| Codes for one app | 200 an hour |
| Wrong tries for one code | 5. A replaced code doesn't count. |
| A code is valid for | 5 minutes |
| Countries | All, until you set the allowed calling codes. Paused when codes go unused. |
| Number ranges | Paused when codes go unused |
| Messages to one country | No limit until you set one |
| Daily budget | None until you set one |

Codes are stored only as a keyed hash. Phone numbers and emails are readable in the database and deleted after 7 days.

## Why not a free WhatsApp number?

Some projects send codes from a normal WhatsApp account through an unofficial client. That breaks WhatsApp's terms and the number can be banned at any time, and then nobody can log in. Latchcode uses only the official API. If you want to pay nothing per message, use email.

## Not included yet

Several servers sharing one database, and delivery receipts for SMS and email. Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Updating

Stop it, back up the database file, update and start it again. The database is upgraded by itself. What changed is in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
