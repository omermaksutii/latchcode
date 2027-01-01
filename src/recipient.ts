import { ApiError } from './errors.ts';

/**
 * Accepts only full international numbers. Guessing a country for a local number would
 * send someone else's login code to a stranger, so "070 123 456" is rejected, not repaired.
 */
export function parsePhone(raw: unknown): string {
  if (typeof raw === 'string' && raw.length <= 40) {
    const s = raw.trim().replace(/[\s().-]/g, '');
    if (/^\+[1-9]\d{6,14}$/.test(s)) return s;
  }
  throw new ApiError(422, 'invalid_phone', 'phone must be in international format, for example +38970123456.');
}

export function parseEmail(raw: unknown): string {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(s)) return s;
  }
  throw new ApiError(422, 'invalid_email', 'email is not a valid address.');
}

export function mask(value: string): string {
  const at = value.indexOf('@');
  if (at > 0) return `${value[0]}•••${value.slice(at)}`;
  return `${value.slice(0, 4)}•••${value.slice(-2)}`;
}
