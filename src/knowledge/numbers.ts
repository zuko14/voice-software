import type { Lang } from '../contracts/common.ts';

type Tok = { k: 'unit' | 'tens' | 'mag' | 'half' | 'and'; v: number; solo: boolean }; // solo: the magnitude alone means "one of it" ("hundred rupees")
type Part = Tok | { k: 'digits'; raw: string };

const norm = (w: string) => w.normalize('NFKC').toLowerCase();
const words = new Map<string, Tok>();
const add = (k: Tok['k'], v: number, list: string, solo = true) => { for (const w of list.split(' ')) words.set(norm(w), { k, v, solo }); };

// shortcut: Indian-language number words are 1 to 10, the tens in Hindi and Telugu, and the magnitudes; "పదిహేను వేలు" is read as unreadable ("?"), which no fact can ground.
// Add the missing words when a golden call shows one. The guard then drops the sentence, never lets a wrong number through.
add('unit', 1, 'a one ఒకటి ఒక एक ஒன்று ಒಂದು ഒന്ന് এক એક ਇੱਕ');
add('unit', 2, 'two రెండు दो दोन இரண்டு ಎರಡು രണ്ട് দুই બે ਦੋ');
add('unit', 3, 'three మూడు तीन மூன்று ಮೂರು മൂന്ന് তিন ત્રણ ਤਿੰਨ');
add('unit', 4, 'four నాలుగు चार நான்கு ನಾಲ್ಕು നാല് চার ચાર ਚਾਰ');
add('unit', 5, 'five ఐదు पाँच पांच पाच ஐந்து ಐದು അഞ്ച് পাঁচ પાંચ ਪੰਜ');
add('unit', 6, 'six ఆరు छह छः ஆறு ಆರು ആറ് सहा ছয় છ ਛੇ');
add('unit', 7, 'seven ఏడు सात ஏழு ಏಳು ഏഴ് सात সাত સાત ਸੱਤ');
add('unit', 8, 'eight ఎనిమిది आठ எட்டு ಎಂಟು എട്ട് आठ আট આઠ ਅੱਠ');
add('unit', 9, 'nine తొమ్మిది नौ ஒன்பது ಒಂಬತ್ತು ഒമ്പത് नऊ নয় નવ ਨੌਂ');
add('unit', 10, 'ten పది दस பத்து ಹತ್ತು പത്ത് दहा দশ દસ ਦਸ');
add('unit', 11, 'eleven'); add('unit', 12, 'twelve'); add('unit', 13, 'thirteen'); add('unit', 14, 'fourteen');
add('unit', 15, 'fifteen'); add('unit', 16, 'sixteen'); add('unit', 17, 'seventeen'); add('unit', 18, 'eighteen'); add('unit', 19, 'nineteen');
add('tens', 20, 'twenty ఇరవై बीस'); add('tens', 30, 'thirty ముప్పై तीस'); add('tens', 40, 'forty నలభై चालीस'); add('tens', 50, 'fifty యాభై पचास');
add('tens', 60, 'sixty అరవై साठ'); add('tens', 70, 'seventy డెబ్బై सत्तर'); add('tens', 80, 'eighty ఎనభై अस्सी'); add('tens', 90, 'ninety తొంభై नब्बे');
add('mag', 100, 'hundred వంద सौ நூறு ನೂರು നൂറ് शंभर शे শত শ સો ਸੌ'); add('mag', 100, 'వందలు వందల', false);
add('mag', 1000, 'thousand వెయ్యి हज़ार हजार ஆயிரம் ಸಾವಿರ ആയിരം हजार হাজার \u0ab9\u0a9c\u0abe\u0ab0 ਹਜ਼ਾਰ ਹਜਾਰ'); add('mag', 1000, 'వేలు వేల', false);
add('mag', 100000, 'lakh lakhs లక్ష लाख லட்சம் இலட்சம் ಲಕ್ಷ ലക്ഷം লক্ষ লাখ \u0ab2\u0abe\u0a96 ਲੱਖ'); add('mag', 100000, 'లక్షలు', false);
add('mag', 10000000, 'crore crores కోటి करोड़ கோடி ಕೋಟಿ കോടി कोटी কোটি કરોડ ਕਰੋੜ');
add('half', 0.5, 'साढ़े'); add('and', 0, 'and');

// Indian digits (Devanagari to Malayalam) are digits; full-width ones are folded by NFKC.
const asciiDigits = (s: string) => s.replace(/\p{Nd}/gu, (c) => { const cp = c.codePointAt(0)!; return cp >= 0x966 && cp <= 0xd6f ? String((cp - 6) & 15) : c; });
// "98765 43210" and "+91 98765 43210" are one number
const joinPhones = (s: string) => s.replace(/\+\d{1,3}[ -]?\d{5}[ -]?\d{5}|(?<!\d)\d{5}[ -]\d{5}(?!\d)/g, (m) => m.replace(/[ -]/g, ''));
const TOKEN = /\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu;

function value(run: Part[]): string {
  let total = 0, cur = 0;
  for (const t of run) {
    if (t.k === 'digits') cur += Number(t.raw);
    else if (t.k === 'mag') {
      if (!cur && !t.solo) return '?';
      cur ||= 1;
      if (t.v === 100) cur *= 100; else { total += cur * t.v; cur = 0; }
    } else cur += t.v;
  }
  return String(total + cur);
}

/** Every number in a text, in order, as digits without separators: digits, digits of other scripts, and large numbers spelled out
 * ("three thousand five hundred", "మూడు వేలు", "साढ़े तीन हज़ार"). A spelled number counts only when it has a magnitude (hundred, thousand, lakh, crore):
 * "one question" is not a number. "?" is a magnitude whose count could not be read. Every language is read, whichever one the call is in. */
export function numbersIn(text: string, _lang: Lang): string[] {
  const out: string[] = [];
  const tokens = [...joinPhones(asciiDigits(text.normalize('NFKC').toLowerCase())).matchAll(TOKEN)].map((m) => m[0]);
  let run: Part[] = [];
  const end = () => {
    if (run.some((t) => t.k === 'mag')) out.push(value(run));
    else for (const t of run) if (t.k === 'digits') out.push(t.raw);
    run = [];
  };
  tokens.forEach((raw, i) => {
    if (/^\d/.test(raw)) { end(); run.push({ k: 'digits', raw: raw.replace(/,/g, '') }); return; }
    const t = words.get(raw);
    const next = tokens[i + 1] === undefined ? undefined : words.get(tokens[i + 1]!);
    if (!t || (t.k === 'and' && (!run.length || !next || next.k === 'mag'))) { end(); return; }
    if ((t.k === 'unit' || t.k === 'tens' || t.k === 'half') && run.at(-1)?.k === 'digits') end(); // "8 three" are two numbers
    run.push(t);
  });
  end();
  return out;
}
