import type { AgentSpec } from '../contracts/agent-spec.ts';
import type { Lang } from '../contracts/common.ts';

const RUPEES: Record<Lang, string> = {
  'en-IN': 'rupees', 'te-IN': 'రూపాయలు', 'hi-IN': 'रुपये', 'ta-IN': 'ரூபாய்',
  'kn-IN': 'ರೂಪಾಯಿ', 'ml-IN': 'രൂപ', 'mr-IN': 'रुपये', 'bn-IN': 'টাকা', 'gu-IN': 'રૂપિયા', 'pa-IN': 'ਰੁਪਏ',
};
// Part of the day for 4-7 AM and later (morning), 12-3 PM (noon), 4-7 PM (evening), 8 PM to 3 AM (night); then the word for "o'clock".
// shortcut: the six P1-14 languages' words are unreviewed by native speakers until P7-08.
const DAY: Partial<Record<Lang, { part: [string, string, string, string]; oclock: string }>> = {
  'te-IN': { part: ['ఉదయం', 'మధ్యాహ్నం', 'సాయంత్రం', 'రాత్రి'], oclock: 'గంటలకు' },
  'hi-IN': { part: ['सुबह', 'दोपहर', 'शाम', 'रात'], oclock: 'बजे' },
  'ta-IN': { part: ['காலை', 'மதியம்', 'மாலை', 'இரவு'], oclock: 'மணிக்கு' },
  'kn-IN': { part: ['ಬೆಳಗ್ಗೆ', 'ಮಧ್ಯಾಹ್ನ', 'ಸಂಜೆ', 'ರಾತ್ರಿ'], oclock: 'ಗಂಟೆಗೆ' },
  'ml-IN': { part: ['രാവിലെ', 'ഉച്ചയ്ക്ക്', 'വൈകുന്നേരം', 'രാത്രി'], oclock: 'മണിക്ക്' },
  'mr-IN': { part: ['सकाळी', 'दुपारी', 'संध्याकाळी', 'रात्री'], oclock: 'वाजता' },
  'bn-IN': { part: ['সকাল', 'দুপুর', 'সন্ধ্যা', 'রাত'], oclock: 'টায়' },
  'gu-IN': { part: ['સવારે', 'બપોરે', 'સાંજે', 'રાત્રે'], oclock: 'વાગ્યે' },
  'pa-IN': { part: ['ਸਵੇਰੇ', 'ਦੁਪਹਿਰ', 'ਸ਼ਾਮ', 'ਰਾਤ'], oclock: 'ਵਜੇ' },
};

const MONEY = /(?:₹|\bRs\.?|\bINR)\s?(\d{1,3}(?:,\d{2,3})+|\d+)(\.\d+)?/gi;
const PHONE = /(?<!\d)(?:\+\d{1,3}[ -]?)?[6-9]\d{4}[ -]?\d{5}(?!\d)/g;
const TIME = /(?<![\d:.])(\d{1,2})(?::([0-5]\d))?\s?(a|p)(?:\.m\.|m)(?![a-z])/gi;

/** Text as it is read aloud: money as digits and a word, phones digit by digit, times with the part of the day, and the client's pronunciations.
 * It never changes a digit: the digits of the result, in order, are the digits of the input. */
export function verbalize(text: string, lang: Lang, spec: AgentSpec): string {
  let out = text;
  for (const [written, local] of Object.entries(spec.pronunciations)) if (local[lang]) out = out.replaceAll(written, local[lang]);
  out = out.replace(MONEY, (_, n: string, dec = '') => `${n.replaceAll(',', '')}${dec} ${RUPEES[lang] ?? 'rupees'}`);
  out = out.replace(/(?<!\d)\d{1,3}(?:,\d{2,3})+(?!\d)/g, (m) => m.replaceAll(',', ''));
  out = out.replace(PHONE, (m) => [...m.replace(/\D/g, '')].join(' '));
  const day = DAY[lang];
  if (!day) return out;
  return out.replace(TIME, (m, h: string, min: string | undefined, ap: string) => {
    const hour = Number(h);
    if (hour < 1 || hour > 12) return m;
    const pm = ap.toLowerCase() === 'p';
    const part = pm ? (hour === 12 || hour < 4 ? 1 : hour < 8 ? 2 : 3) : hour === 12 || hour < 4 ? 3 : 0;
    return `${day.part[part]} ${h}${min ? `:${min}` : ''} ${day.oclock}`;
  });
}
