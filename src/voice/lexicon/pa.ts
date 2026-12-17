import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const pa: Lexicon = {
  backchannels: ['ਹਮ', 'ਹਾਂ', 'ਠੀਕ ਹੈ', 'ਅੱਛਾ', 'hmm', 'haan', 'theek hai', 'achha'],
  interrupters: ['ਰੁਕੋ', 'ਇੱਕ ਮਿੰਟ', 'ਸੁਣੋ', 'ruko', 'ikk minute', 'suno'],
  trailing: ['ਅਤੇ', 'ਪਰ', 'ਕਿਉਂਕਿ', 'ਇਸ ਲਈ', 'ate', 'par', 'kyunki', 'is layi'],
  finiteEndings: ['ਹੈ', 'ਨਹੀਂ', 'ਚਾਹੀਦਾ', 'ਧੰਨਵਾਦ', 'hai', 'nahi', 'chahida', 'dhannvaad'],
  yes: ['ਹਾਂ', 'ਹਾਂਜੀ', 'ਬਿਲਕੁਲ', 'haan', 'haanji', 'bilkul'],
  no: ['ਨਹੀਂ', 'ਨਾ', 'ਨਹੀਂ ਜੀ', 'nahi', 'na'],
  hold: ['ਇੱਕ ਮਿੰਟ', 'ਜ਼ਰਾ ਰੁਕੋ', 'ikk minute', 'zara ruko'],
  slower: ['ਹੌਲੀ ਬੋਲੋ', 'ਹੌਲੀ', 'hauli bolo', 'hauli'],
  digits: {
    ਸਿਫ਼ਰ: '0', ਸਿਫਰ: '0', ਇੱਕ: '1', ਦੋ: '2', ਤਿੰਨ: '3', ਚਾਰ: '4', ਪੰਜ: '5', ਛੇ: '6', ਸੱਤ: '7', ਅੱਠ: '8', ਨੌਂ: '9',
    sifar: '0', ikk: '1', tin: '3', char: '4', panj: '5', chhe: '6', sat: '7', atth: '8', nau: '9',
  },
  intents: {
    do_not_call: ['ਦੁਬਾਰਾ ਫੋਨ ਨਾ ਕਰੋ', 'ਦੁਬਾਰਾ ਕਾਲ ਨਾ ਕਰੋ', 'ਮੇਰਾ ਨੰਬਰ ਹਟਾ ਦਿਓ', 'dubara phone na karo', 'dubara call na karo', 'mera number hata dio'],
    request_human: ['ਇਨਸਾਨ ਨਾਲ ਗੱਲ ਕਰਨੀ ਹੈ', 'ਕਿਸੇ ਵਿਅਕਤੀ ਨਾਲ ਗੱਲ ਕਰਾਓ', 'insaan naal gall karni hai', 'vyakti naal gall karao'],
    ask_if_ai: ['ਕੀ ਤੁਸੀਂ ਰੋਬੋਟ ਹੋ', 'ਕੀ ਤੁਸੀਂ ਇਨਸਾਨ ਹੋ', 'ki tusi robot ho', 'ki tusi insaan ho'],
    emergency: ['ਛਾਤੀ ਵਿੱਚ ਦਰਦ', 'ਦਿਲ ਦਾ ਦੌਰਾ', 'ਹਾਦਸਾ', 'ਅੱਗ', 'ਐਂਬੂਲੈਂਸ', 'chhati vich dard', 'hadsa', 'agg', 'ambulance'],
    wrong_person: ['ਗਲਤ ਨੰਬਰ', 'ਰੌਂਗ ਨੰਬਰ', 'galat number', 'wrong number'],
    request_callback: ['ਹੁਣ ਗੱਲ ਨਹੀਂ ਹੋ ਸਕਦੀ', 'ਬਾਅਦ ਵਿੱਚ ਫੋਨ ਕਰੋ', 'ਮੈਂ ਰੁੱਝਿਆ ਹੋਇਆ ਹਾਂ', 'hun gall nahi ho sakdi', 'baad vich phone karo', 'main busy haan'],
    abusive: ['ਮੂਰਖ', 'moorkh'],
  },
};
