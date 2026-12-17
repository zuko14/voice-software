import type { z } from 'zod';
import { AgentSpec } from '../../contracts/agent-spec.ts';
import type { ChunkSave, GoldenSave, Industry } from '../../contracts/api.ts';
import type { Lang } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { automotive } from './automotive.ts';
import { b2bSaas } from './b2b-saas.ts';
import { collections } from './collections.ts';
import { d2c } from './d2c.ts';
import { education } from './education.ts';
import { general } from './general.ts';
import { healthcare } from './healthcare.ts';
import { homeServices } from './home-services.ts';
import { realEstate } from './real-estate.ts';
import { restaurant } from './restaurant.ts';

export type Template = { key: string; industry: z.infer<typeof Industry>; name: string; description: string; direction: 'inbound' | 'outbound' | 'both'; spec: AgentSpec;
  facts: Array<z.infer<typeof ChunkSave>>; goldens: Array<z.infer<typeof GoldenSave>> };

type In = z.input<typeof AgentSpec>;
// English, Telugu, Hindi. Every template ships these three; fillTemplate keeps the ones the client asks for.
export type Tri = [en: string, te: string, hi: string];
const LANGS = ['en-IN', 'te-IN', 'hi-IN'] as const satisfies readonly Lang[];

// What a template file holds: only what makes the industry different. The base below adds the lines every agent needs, the voices and the policies.
export type Draft = {
  key: string; industry: Template['industry']; name: string; description: string; direction: Template['direction'];
  business: { name: string; summary: string; emergency_note?: Tri }; team: Tri; style: string; forbidden_phrases?: string[];
  fields: In['fields']; missions: In['missions']; outcomes: In['outcomes']; objections: In['objections']; transfer: In['transfer'];
  lines: Record<string, Tri>; engine: string[]; // `engine`: which of `lines` the engine plays itself, without the model
  facts: Template['facts']; goldens: Template['goldens'];
};

// Same default voices as 05 §2.2; a native speaker still has to listen (P0-12, P7-08).
const voice = (name: string) => ({ stt: { provider: 'sarvam', model: 'saaras:v4' }, tts: { provider: 'sarvam', model: 'bulbul:v4-flash', voice: name, pace: 1 } }) as const;
const VOICES = { 'en-IN': voice('simran_en_customer'), 'te-IN': voice('kavitha_te_conversation'), 'hi-IN': voice('simran_hi_assistant') };

// The lines every agent needs (SYSTEM_LINES). No gendered verbs in Hindi: the voice may be either. A template overrides any of them.
const ENGINE_PLAYS = ['opening', 'still_there', 'silence_end', 'error', 'ack', 'ack_2', 'ack_question', 'one_moment', 'ask_repeat', 'use_keypad', 'lines_busy', 'transfer', 'i_am_ai', 'time_limit', 'reconnect_opening', 'machine_message'];
const generic = (n: string, [t0, t1, t2]: Tri): Record<string, Tri> => ({
  opening: [`Hello! This is IRA from ${n}. How may I help you?`, `హలో! నేను ${n} నుండి IRA ని. నేను మీకు ఎలా సహాయం చేయగలను?`, `हेलो! यह ${n} से IRA है। आपकी क्या सहायता की जा सकती है?`],
  still_there: ['Hello, are you still there?', 'హలో, మీరు ఇంకా లైన్‌లో ఉన్నారా?', 'हेलो, क्या आप अभी भी लाइन पर हैं?'],
  silence_end: ['I think the line is not clear right now. We will call you back later. Have a wonderful day!', 'ప్రస్తుతం లైన్ సరిగా వినిపించడం లేదు. మేము తర్వాత మళ్లీ మీకు కాల్ చేస్తాము. మీ రోజు శుభంగా గడవాలి!', 'लगता है अभी लाइन साफ़ नहीं है। हम आपको बाद में फिर से कॉल करेंगे। आपका दिन शुभ हो!'],
  error: [`Sorry, the line seems to be having some trouble. Our ${t0} team will call you back shortly. Thank you, and have a wonderful day!`, `క్షమించండి, లైన్‌లో ఏదో సమస్య ఉన్నట్లుంది. మా ${t1} బృందం త్వరలో మీకు తిరిగి కాల్ చేస్తుంది. ధన్యవాదాలు, మీ రోజు శుభంగా గడవాలి!`, `माफ़ कीजिए, लाइन में कुछ दिक्कत लग रही है। हमारी ${t2} की टीम जल्द ही आपको वापस कॉल करेगी। धन्यवाद, आपका दिन शुभ हो!`],
  ack: ['Okay.', 'సరే.', 'ठीक है।'],
  ack_2: ['Alright.', 'అలాగే.', 'जी, ठीक है।'],
  ack_question: ['Yes, so…', 'అవును, అయితే…', 'जी हाँ, तो…'],
  one_moment: ['One moment please.', 'ఒక్క క్షణం ఆగండి.', 'कृपया एक क्षण रुकिए।'],
  ask_repeat: ['Sorry, could you please say that again?', 'క్షమించండి, దయచేసి మళ్లీ చెప్పగలరా?', 'माफ़ कीजिए, क्या आप फिर से बता सकते हैं?'],
  use_keypad: ['Please type it on your phone and press hash.', 'దయచేసి మీ ఫోన్‌లో టైప్ చేసి హ్యాష్ నొక్కండి.', 'कृपया इसे अपने फ़ोन पर टाइप करें और हैश दबाएँ।'],
  team_callback: [`That's a good question. I will ask our ${t0} team to call you back with the exact details.`, `మంచి ప్రశ్న. ఖచ్చితమైన వివరాలతో మా ${t1} బృందం మీకు తిరిగి కాల్ చేసేలా నేను చూస్తాను.`, `यह अच्छा सवाल है। हमारी ${t2} की टीम सही जानकारी के साथ आपको वापस कॉल करेगी।`],
  lines_busy: ['All our lines are busy. We will call you back soon.', 'మా లైన్లు అన్నీ ఇప్పుడు బిజీగా ఉన్నాయి. త్వరలో మేము మీకు తిరిగి కాల్ చేస్తాము.', 'हमारी सभी लाइनें अभी व्यस्त हैं। हम जल्द ही आपको वापस कॉल करेंगे।'],
  dnc: ['Understood. We will not call you again. Sorry for the trouble, and have a wonderful day!', 'అర్థమైంది. మేము మళ్లీ మీకు కాల్ చేయము. ఇబ్బందికి క్షమించండి, మీ రోజు శుభంగా గడవాలి!', 'जी, ठीक है। हम आपको दोबारा कॉल नहीं करेंगे। असुविधा के लिए क्षमा करें, आपका दिन शुभ हो!'],
  transfer: ['Please hold while I connect you to a person.', 'దయచేసి ఉండండి, మిమ్మల్ని ఒక వ్యక్తికి కలుపుతున్నాను.', 'कृपया लाइन पर बने रहिए, आपको एक व्यक्ति से जोड़ा जा रहा है।'],
  i_am_ai: [`Yes, I am an AI assistant from ${n}. I can connect you to a person if you like.`, `అవును, నేను ${n} తరఫున పనిచేసే AI అసిస్టెంట్‌ని. మీకు కావాలంటే ఒక వ్యక్తికి కలుపుతాను.`, `जी हाँ, यह ${n} का AI असिस्टेंट है। आप चाहें तो आपको किसी व्यक्ति से जोड़ा जा सकता है।`],
  time_limit: ['Sorry, we have run out of time on this call. We will call you back shortly. Thank you!', 'క్షమించండి, ఈ కాల్‌కు సమయం అయిపోయింది. త్వరలో మేము మీకు మళ్లీ కాల్ చేస్తాము. ధన్యవాదాలు!', 'माफ़ कीजिए, इस कॉल का समय पूरा हो गया है। हम जल्द ही आपको फिर से कॉल करेंगे। धन्यवाद!'],
  reconnect_opening: [`Hello, sorry, our call got cut off. This is IRA from ${n}. Shall we continue?`, `హలో, క్షమించండి, మన కాల్ కట్ అయింది. నేను ${n} నుండి IRA ని. కొనసాగిద్దామా?`, `हेलो, माफ़ कीजिए, हमारी कॉल कट गई थी। यह ${n} से IRA है। क्या हम आगे बात करें?`],
  machine_message: [`Hello, this is a call from ${n}. We will try you again later. Thank you.`, `హలో, ఇది ${n} నుండి కాల్. మేము తర్వాత మళ్లీ ప్రయత్నిస్తాము. ధన్యవాదాలు.`, `हेलो, यह ${n} की ओर से कॉल है। हम बाद में फिर से कोशिश करेंगे। धन्यवाद।`],
});

const local = (t: Tri): Partial<Record<Lang, string>> => Object.fromEntries(LANGS.map((l, i) => [l, t[i]!]));

function compose(d: Draft): Template {
  const engine = new Set([...ENGINE_PLAYS, ...d.engine]);
  const lines = Object.fromEntries(Object.entries({ ...generic(d.business.name, d.team), ...d.lines }).map(([k, t]) => [k, { text: local(t), who: engine.has(k) ? ('engine' as const) : ('model' as const) }]));
  const spec = AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'IRA', role: `AI assistant at ${d.business.name}`, style: d.style },
    business: { name: d.business.name, summary: d.business.summary, ...(d.business.emergency_note && { emergency_note: local(d.business.emergency_note) }) },
    languages: [...LANGS], voices: VOICES, fields: d.fields, missions: d.missions, lines, objections: d.objections, outcomes: d.outcomes,
    policies: { forbidden_phrases: d.forbidden_phrases ?? [] }, transfer: d.transfer,
  } satisfies In);
  return { key: d.key, industry: d.industry, name: d.name, description: d.description, direction: d.direction, spec, facts: d.facts, goldens: d.goldens };
}

export const templates: Template[] = [education, healthcare, restaurant, realEstate, d2c, automotive, homeServices, collections, b2bSaas, general].map(compose);
export const getTemplate = (key: string): Template | null => templates.find((t) => t.key === key) ?? null;

// The words of the example business inside the templates; fillTemplate swaps them for the client's. [variant, what to say without a city]
const EXAMPLE_NAMES = [
  'Pace Creators Dance Academy', 'Pace Creators', 'Sunrise Clinic', 'Spice Garden',
  'Greenview Homes', 'Kaveri Crafts', 'Deccan Motors', 'Nirmal Home Care', 'Navya Finance', 'CloudDesk', 'Banyan Services',
]; // the long name first
const EXAMPLE_CITIES: Array<[string, string]> = [['Visakhapatnam', 'your city'], ['విశాఖపట్నం', 'మీ నగరం'], ['विशाखापत्तनम', 'आपके शहर'],
  ['Hyderabad', 'your city'], ['హైదరాబాద్', 'మీ నగరం'], ['हैदराबाद', 'आपके शहर']];

function swap<T>(v: T, f: (s: string) => string): T {
  if (typeof v === 'string') return f(v) as T;
  if (Array.isArray(v)) return v.map((x) => swap(x, f)) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, f)])) as T;
  return v;
}

// shortcut: only the name and the city are replaced. Example details inside a line (the area "Ram Nagar", the class hours of `intro`) stay until the client edits them;
// the facts are marked [example] and unapproved so they cannot go live unreviewed, but lines are not checked. Upgrade when the first-run wizard (P1-11) shows lines for review.
export function fillTemplate(t: Template, b: { name: string; city?: string; languages: Lang[] }): { spec: AgentSpec; facts: Template['facts'] } {
  if (b.languages.length === 0) throw new AppError('validation_failed', 'Choose at least one language');
  for (const l of b.languages) if (!t.spec.languages.includes(l)) throw new AppError('validation_failed', `This template does not have ${l} yet`, { language: l });
  const keep = (x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).filter(([l]) => (b.languages as string[]).includes(l)));
  const words = (s: string) => {
    let out = EXAMPLE_NAMES.reduce((acc, n) => acc.replaceAll(n, b.name), s);
    for (const [city, none] of EXAMPLE_CITIES) out = b.city ? out.replaceAll(city, b.city) : out.replaceAll(`, ${city}`, '').replaceAll(city, none);
    return out;
  };
  const spec = swap(structuredClone(t.spec), words);
  const facts = swap(structuredClone(t.facts), words).map((f) => ({ ...f, spoken: keep(f.spoken) }));
  spec.languages = [...b.languages];
  spec.voices = keep(spec.voices);
  for (const line of Object.values(spec.lines)) line.text = keep(line.text);
  if (spec.business.emergency_note) spec.business.emergency_note = keep(spec.business.emergency_note);
  spec.pronunciations = Object.fromEntries(Object.entries(spec.pronunciations).map(([w, x]) => [w, keep(x)]));
  return { spec: AgentSpec.parse(spec), facts };
}
