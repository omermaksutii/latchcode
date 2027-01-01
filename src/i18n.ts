export const LOCALES = ['en', 'sq', 'mk', 'de', 'fr', 'it', 'es', 'tr'] as const;
export type Locale = (typeof LOCALES)[number];

interface Words { code: string; app: string; min: number }
interface Texts { sms(w: Words): string; subject(w: Words): string; intro(w: Words): string; expiry(w: Words): string; ignore: string }

// "min." instead of the full word, so no language needs plural rules.
const TEXTS: Record<Locale, Texts> = {
  en: {
    sms: (w) => `${w.code} is your ${w.app} code. It expires in ${w.min} min. Don't share it with anyone.`,
    subject: (w) => `${w.code} is your ${w.app} code`,
    intro: (w) => `Your ${w.app} code is:`, expiry: (w) => `It expires in ${w.min} min.`,
    ignore: "If you didn't ask for it, you can ignore this email. Never share this code.",
  },
  sq: {
    sms: (w) => `Kodi juaj ${w.app}: ${w.code}. Skadon pas ${w.min} min. Mos ia tregoni askujt.`,
    subject: (w) => `${w.code} - kodi juaj për ${w.app}`,
    intro: (w) => `Kodi juaj për ${w.app}:`, expiry: (w) => `Skadon pas ${w.min} min.`,
    ignore: 'Nëse nuk e keni kërkuar ju, mund ta injoroni këtë email. Mos e ndani kurrë këtë kod.',
  },
  mk: {
    sms: (w) => `${w.code} е вашиот код за ${w.app}. Истекува за ${w.min} мин. Не споделувајте го со никого.`,
    subject: (w) => `${w.code} е вашиот код за ${w.app}`,
    intro: (w) => `Вашиот код за ${w.app} е:`, expiry: (w) => `Истекува за ${w.min} мин.`,
    ignore: 'Ако не сте го побарале, можете да ја игнорирате оваа порака. Никогаш не го споделувајте овој код.',
  },
  de: {
    sms: (w) => `${w.code} ist Ihr Code für ${w.app}. Er läuft in ${w.min} Min. ab. Geben Sie ihn nicht weiter.`,
    subject: (w) => `${w.code} ist Ihr Code für ${w.app}`,
    intro: (w) => `Ihr Code für ${w.app} lautet:`, expiry: (w) => `Er läuft in ${w.min} Min. ab.`,
    ignore: 'Falls Sie ihn nicht angefordert haben, können Sie diese E-Mail ignorieren. Geben Sie diesen Code niemals weiter.',
  },
  fr: {
    sms: (w) => `${w.code} est votre code ${w.app}. Il expire dans ${w.min} min. Ne le partagez avec personne.`,
    subject: (w) => `${w.code} est votre code ${w.app}`,
    intro: (w) => `Votre code ${w.app} :`, expiry: (w) => `Il expire dans ${w.min} min.`,
    ignore: "Si vous ne l'avez pas demandé, vous pouvez ignorer cet e-mail. Ne partagez jamais ce code.",
  },
  it: {
    sms: (w) => `${w.code} è il tuo codice ${w.app}. Scade tra ${w.min} min. Non condividerlo con nessuno.`,
    subject: (w) => `${w.code} è il tuo codice ${w.app}`,
    intro: (w) => `Il tuo codice ${w.app} è:`, expiry: (w) => `Scade tra ${w.min} min.`,
    ignore: "Se non l'hai richiesto, puoi ignorare questa email. Non condividere mai questo codice.",
  },
  es: {
    sms: (w) => `${w.code} es tu código de ${w.app}. Caduca en ${w.min} min. No lo compartas con nadie.`,
    subject: (w) => `${w.code} es tu código de ${w.app}`,
    intro: (w) => `Tu código de ${w.app} es:`, expiry: (w) => `Caduca en ${w.min} min.`,
    ignore: 'Si no lo has pedido, puedes ignorar este correo. No compartas nunca este código.',
  },
  tr: {
    sms: (w) => `${w.app} kodunuz: ${w.code}. ${w.min} dk geçerlidir. Kimseyle paylaşmayın.`,
    subject: (w) => `${w.app} kodunuz: ${w.code}`,
    intro: (w) => `${w.app} kodunuz:`, expiry: (w) => `${w.min} dk geçerlidir.`,
    ignore: 'Bu kodu siz istemediyseniz bu e-postayı yok sayabilirsiniz. Bu kodu asla paylaşmayın.',
  },
};

export const texts = (locale: Locale): Texts => TEXTS[locale];

/** "de-CH" and "de_AT" give "de". Anything unsupported gives the fallback, so a visitor's browser language can be passed as it is. */
export function pickLocale(raw: string, fallback: Locale): Locale {
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  return LOCALES.find((l) => l === base) ?? fallback;
}
