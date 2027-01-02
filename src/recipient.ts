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

const TWO_DIGITS = new Set('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(' '));
/** Countries that share +1 with the US and Canada. They are common targets of SMS fraud, so they are told apart. */
const ISLANDS = new Set('242 246 264 268 284 340 345 441 473 649 658 664 670 671 684 721 758 767 784 787 809 829 849 868 869 876 939'.split(' '));

/** The calling code of a full number: "+389", "+49", "+1", or "+1876" for Jamaica. */
export function callingCode(phone: string): string {
  const d = phone.slice(1);
  if (d[0] === '1') return ISLANDS.has(d.slice(1, 4)) ? `+${d.slice(0, 4)}` : '+1';
  if (d[0] === '7') return '+7';
  return `+${d.slice(0, TWO_DIGITS.has(d.slice(0, 2)) ? 2 : 3)}`;
}

/** The block of 10,000 numbers a number is in: everything but its last four digits. Null when that says no more than the country. */
export function numberRange(phone: string): string | null {
  const range = phone.slice(0, -4);
  return range.length > callingCode(phone).length ? range : null;
}
