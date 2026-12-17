import { normalize } from './lexicon/index.ts';

export type AmdVerdict = 'human' | 'machine' | 'ivr' | 'screening' | 'unknown';

const LONG_SPEECH_MS = 6000;

const MACHINE_PHRASES = [
  // English carrier & voicemail
  'the number you are calling',
  'the number you have dialled',
  'the number you have dialed',
  'the number you are trying to reach',
  'the person you are calling',
  'the person you are trying to reach',
  'the subscriber you are calling',
  'the subscriber you are trying to reach',
  'switched off',
  'power off',
  'not reachable',
  'currently unreachable',
  'out of coverage',
  'out of network',
  'network coverage area',
  'busy on another call',
  'does not exist',
  'number is invalid',
  'no longer in service',
  'temporarily out of service',
  'incoming calls are barred',
  'not accepting incoming calls',
  'leave a message',
  'leave your message',
  'record your message',
  'voicemail',
  'voice mail',
  'after the beep',
  'at the tone',
  'mailbox is full',
  'forwarded to an automatic voice',
  // Telugu carrier & voicemail
  'మీరు డయల్ చేసిన',
  'మీరు కాల్ చేసిన',
  'మీరు ప్రయత్నిస్తున్న',
  'స్విచ్ ఆఫ్',
  'స్విచ్చాఫ్',
  'ఆఫ్ చేయబడింది',
  'అందుబాటులో లేదు',
  'కవరేజ్ ఏరియా',
  'నెట్వర్క్ కవరేజ్',
  'రీచ్ అవ్వడం లేదు',
  'మనుగడలో లేదు',
  'చెల్లని నంబర్',
  'వాయిస్ మెయిల్',
  'బీప్ తర్వాత',
  'meeru dial chesina',
  'meeru call chesina',
  'andubatulo ledu',
  // Hindi carrier & voicemail
  'जिस व्यक्ति को',
  'जिस नंबर पर',
  'आपने जिस नंबर',
  'आपके द्वारा डायल किया गया',
  'स्विच ऑफ',
  'पहुँच से बाहर',
  'पहुंच से बाहर',
  'कवरेज क्षेत्र से बाहर',
  'संपर्क नहीं हो पा रहा',
  'अन्य कॉल पर व्यस्त',
  'मौजूद नहीं है',
  'सेवा में नहीं है',
  'वॉयस मेल',
  'वॉइसमेल',
  'संदेश छोड़ें',
  'बीप के बाद',
  'jis vyakti ko',
  'jis number par',
  'aapne jis number',
  'pahunch se bahar',
  // Tamil carrier & voicemail
  'நீங்கள் அழைக்கும்',
  'நீங்கள் டயல் செய்த',
  'நீங்கள் தொடர்பு கொள்ள',
  'சுவிட்ச் ஆஃப்',
  'ஸ்விட்ச் ஆஃப்',
  'அணைத்து வைக்கப்பட்டுள்ளது',
  'தொடர்பு எல்லைக்கு வெளியே',
  'தொடர்பு கொள்ள முடியவில்லை',
  'பயன்பாட்டில் இல்லை',
  'சேவையில் இல்லை',
  'வாய்ஸ் மெயில்',
  'பீப் ஒலிக்குப் பிறகு',
  'neengal azhaikkum',
  'neengal dial seitha',
  'thodarbu ellaikku veliye',
];

const SOFT_MACHINE_PHRASES = [
  'not available',
  'unavailable',
  'try again later',
  'call again later',
  'after some time',
  'please hold',
  'अस्थायी रूप से',
  'उपलब्ध नहीं',
  'बाद में प्रयास करें',
  'తర్వాత ప్రయత్నించండి',
  'తరువాత ప్రయత్నించండి',
  'கிடைக்கவில்லை',
  'பின்னர் முயற்சிக்கவும்',
];

const SCREENING_PHRASES = [
  'who is calling and why',
  'who is calling',
  'whos calling',
  'may i ask who is calling',
  'can i ask who is calling',
  'say your name after the tone',
  'state your name',
  'say your name',
  'record your name',
  'name and reason',
  'calling and why',
  'purpose of your call',
  'what is this call regarding',
  'call screening',
  'మీ పేరు మరియు కారణం',
  'ఎవరు మాట్లాడుతున్నారు',
  'ఎవరు కాల్ చేస్తున్నారు',
  'మీ పేరు చెప్పండి',
  'अपना नाम बताएं',
  'कौन बोल रहा है',
  'कौन बात कर रहा है',
  'किस काम से फोन',
  'யார் பேசுகிறீர்கள்',
  'உங்கள் பெயரைச் சொல்லுங்கள்',
  'எதற்காக அழைத்தீர்கள்',
];

const IVR_PATTERNS = [
  /\bpress\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|zero|star|hash|pound)\b/i,
  /\bdial\s+(?:the\s+)?extension\b/i,
  /\bmain\s+menu\b/i,
  /(?:\d+|ఒకటి|రెండు|మూడు|సున్నా|స్టార్|హ్యాష్)\s*(?:ను\s*)?నొక్కండి/u,
  /(?:\d+|एक|दो|तीन|शून्य|स्टार|हैश)\s*दबा(?:एं|एँ|इए|एं)/u,
  /(?:\d+|ஒன்று|இரண்டு|மூன்று|பூஜ்யம்|ஸ்டார்|ஹாஷ்)\s*அழுத்தவும்/u,
];

function containsAny(norm: string, phrases: string[]): boolean {
  const padded = ` ${norm} `;
  return phrases.some((p) => padded.includes(` ${normalize(p)} `));
}

function isIvr(raw: string, norm: string): boolean {
  return IVR_PATTERNS.some((re) => re.test(raw) || re.test(norm));
}

/**
 * Combines Plivo AMD callbacks and early outbound speech/transcript cues (05 §4.5)
 * into a call-answering verdict without ever hanging up on Plivo `Machine=false`.
 */
export class AmdJudge {
  #providerMachine = false;
  #lexiconVerdict: 'machine' | 'ivr' | 'screening' | null = null;
  #longSpeechCount = 0;
  #softMachineSignal = false;
  #heardHuman = false;

  /** Records Plivo's AMD callback. Only `true` counts (V-05); `false` is ignored. */
  provider(machine: boolean): void {
    if (machine === true) {
      this.#providerMachine = true;
    }
  }

  /** Evaluates a speech segment transcript and its duration in milliseconds. */
  heard(text: string, ms: number): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const norm = normalize(trimmed);

    if (containsAny(norm, MACHINE_PHRASES)) {
      this.#lexiconVerdict = 'machine';
    } else if (this.#lexiconVerdict !== 'machine' && isIvr(trimmed, norm)) {
      this.#lexiconVerdict = 'ivr';
    } else if (this.#lexiconVerdict === null && containsAny(norm, SCREENING_PHRASES)) {
      this.#lexiconVerdict = 'screening';
    }

    if (ms > LONG_SPEECH_MS) {
      this.#longSpeechCount++;
    }
    if (containsAny(norm, SOFT_MACHINE_PHRASES)) {
      this.#softMachineSignal = true;
    }

    if (this.#lexiconVerdict === null && ms <= LONG_SPEECH_MS) {
      this.#heardHuman = true;
    }
  }

  verdict(): AmdVerdict {
    if (this.#providerMachine || this.#lexiconVerdict === 'machine') return 'machine';
    if (this.#longSpeechCount >= 1 && (this.#softMachineSignal || this.#longSpeechCount >= 2)) return 'machine';
    if (this.#lexiconVerdict === 'ivr') return 'ivr';
    if (this.#lexiconVerdict === 'screening') return 'screening';
    if (this.#heardHuman) return 'human';
    return 'unknown';
  }
}
