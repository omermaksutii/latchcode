# Security

Please report problems privately through **Security → Report a vulnerability** on GitHub, not in a public issue.

## What Latchcode protects

- Codes come from a cryptographic random source and are stored only as an HMAC keyed with `LATCHCODE_SECRET`.
- A code is tied to one verification id and one app, works once, expires, and locks after 5 wrong tries.
- API keys and dashboard sessions are stored only as hashes.
- Each fallback attempt uses a new code, and the reply names only the address the code was sent to.
- The server does not start without a secret and a dashboard password.

## What you need to do

- Put it behind HTTPS and call it only from your server. Never put an API key in a browser or mobile app.
- Keep the verification `id` in the user's session, and use the `phone` or `email` from the verify reply. Don't trust one sent again by the browser.
- Pass the visitor's `ip`, and set the allowed calling codes, to limit SMS pumping.
- Phone numbers and emails are kept in readable form for `RETENTION_DAYS` (7 by default). Protect the database file and its backups.

## Known limits

- It runs as one process with one SQLite file. Don't run several copies on the same database.
- One-time codes can be phished. Use passkeys where that risk matters.
