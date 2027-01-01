import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

if (existsSync('.env')) {
  console.log('.env already exists, so nothing was changed.');
} else {
  const password = randomBytes(15).toString('base64url');
  const env = readFileSync('.env.example', 'utf8')
    .replace(/^LATCHCODE_SECRET=.*$/m, `LATCHCODE_SECRET=${randomBytes(32).toString('hex')}`)
    .replace(/^ADMIN_PASSWORD=.*$/m, `ADMIN_PASSWORD=${password}`)
    .replace(/^DEV_MODE=.*$/m, 'DEV_MODE=true');
  writeFileSync('.env', env, { mode: 0o600 });
  console.log(`Created .env in dev mode: codes are printed in the terminal, not sent.\n\nDashboard password: ${password}\n\nNext: npm start`);
}
