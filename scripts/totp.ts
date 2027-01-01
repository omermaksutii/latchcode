import { randomBytes } from 'node:crypto';
import { toBase32 } from '../src/totp.ts';

const secret = toBase32(randomBytes(20));
console.log(`1. Add this key to your authenticator app (choose "enter a setup key", time based):

   ${secret}

   Or open this link on the phone:
   otpauth://totp/Latchcode:admin?secret=${secret}&issuer=Latchcode

2. Add this line to .env and restart:

   ADMIN_TOTP_SECRET=${secret}

Keep the key private. If you lose the phone, remove the line from .env to log in with the password alone.`);
