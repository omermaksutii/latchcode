# Contributing

```bash
npm install
npm run setup
npm run dev
```

Before opening a pull request, run `npm run typecheck` and `npm test`. Add a test for every behaviour you change.

- There is no build step. Node runs the TypeScript directly, so use only syntax that can be erased (no enums or parameter properties).
- A new dependency needs a strong reason. There is one today: nodemailer.
- New channels go in `src/channels.ts`. Throw `SendError` with text that is safe to log, never the provider's raw reply.
- Unofficial WhatsApp clients will not be accepted. See the README for why.
