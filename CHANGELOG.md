# Changelog

## 0.3.0

Most of this comes from feedback on Reddit. Thank you.

**Added**
- A code from a message that arrives late gives `code_replaced` and no longer uses up a try.
- A limit per country per hour, for each app.
- `DAILY_BUDGET` for WhatsApp and SMS, with your own prices. You are told at half and at the end, and then only email is used.
- An alert when an hour is far busier than usual for that time of day.
- A block of 10,000 numbers can be paused without pausing its whole country.
- Caddy and nginx examples.

**Changed**
- When a phone's country isn't allowed and the request also names an email, the code goes to the email. Before, the request was refused.
- `POST /v1/codes/verify` can return `code_replaced`. `POST /v1/codes` can return `country_limit` and `budget_reached`.
- Number ranges are paused by default when codes go unused. Set `FRAUD_RANGE_MIN_NUMBERS=0` to turn it off.

The database is upgraded at the first start. Back it up first: 0.2 can't open it afterwards.

## 0.2.0

**Added**
- A failed WhatsApp delivery receipt now sends a new code on the next channel, under the same id.
- `GET /v1/codes/{id}` shows the status and the channel in use.
- SMS and email in English, Albanian, Macedonian, German, French, Italian, Spanish and Turkish, with `locale` in the API.
- SMS autofill for your website.
- Countries with many unused codes are paused for the app, with a resume button.
- Telegram and email alerts for paused countries and failing channels.
- Two-step login for the dashboard: `npm run totp`.
- Docker images for Intel/AMD and ARM on GitHub's registry.

**Changed**
- The cooldown is per channel, so "send it another way" works at once.
- `POST /v1/codes/verify` can return two new errors: `resending` and `not_delivered`. `POST /v1/codes` can return `country_paused`.
- Countries are paused by default when codes go unused. Set `FRAUD_MIN_CODES=0` to turn it off.

**Fixed**
- Behind a proxy with `TRUST_PROXY` off, a stranger could lock the dashboard login without you knowing why. There is now a warning in the log and the dashboard.

The database is upgraded at the first start. Back it up first: 0.1 can't be used with it safely afterwards.

## 0.1.0

First release.
