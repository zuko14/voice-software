import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const kn: Lexicon = {
  backchannels: ['ಹ್ಮ್', 'ಹೌದು', 'ಸರಿ', 'ಓಕೆ', 'hmm', 'houdu', 'sari', 'ok'],
  interrupters: ['ನಿಲ್ಲಿ', 'ಒಂದು ನಿಮಿಷ', 'ಕೇಳಿ', 'nilli', 'ondu nimisha', 'keli'],
  trailing: ['ಮತ್ತು', 'ಆದರೆ', 'ಯಾಕೆಂದರೆ', 'ಆದ್ದರಿಂದ', 'matthu', 'aadare', 'yakendare', 'addarinda'],
  finiteEndings: ['ಇದೆ', 'ಇಲ್ಲ', 'ಬೇಕು', 'ಧನ್ಯವಾದ', 'ide', 'illa', 'beku', 'dhanyavaada'],
  yes: ['ಹೌದು', 'ಸರಿ', 'ಹೌದ್ರಿ', 'houdu', 'haudu', 'sari'],
  no: ['ಇಲ್ಲ', 'ಬೇಡ', 'ಅಲ್ಲ', 'illa', 'beda', 'alla'],
  hold: ['ಒಂದು ನಿಮಿಷ', 'ಸ್ವಲ್ಪ ಇರಿ', 'ondu nimisha', 'swalpa iri'],
  slower: ['ನಿಧಾನವಾಗಿ ಹೇಳಿ', 'ನಿಧಾನವಾಗಿ', 'nidhanavagi heli', 'nidhanavagi'],
  digits: {
    ಸೊನ್ನೆ: '0', ಒಂದು: '1', ಎರಡು: '2', ಮೂರು: '3', ನಾಲ್ಕು: '4', ಐದು: '5', ಆರು: '6', ಏಳು: '7', ಎಂಟು: '8', ಒಂಬತ್ತು: '9',
    sonne: '0', ondu: '1', eradu: '2', mooru: '3', naalku: '4', aidu: '5', aaru: '6', elu: '7', entu: '8', ombattu: '9',
  },
  intents: {
    do_not_call: ['ಮತ್ತೆ ಕರೆ ಮಾಡಬೇಡಿ', 'ಮತ್ತೆ ಫೋನ್ ಮಾಡಬೇಡಿ', 'ನನ್ನ ನಂಬರ್ ತೆಗೆಯಿರಿ', 'matte call maadabedi', 'matte phone madabedi', 'nanna number tegeyiri'],
    request_human: ['ಮನುಷ್ಯರೊಂದಿಗೆ ಮಾತನಾಡಬೇಕು', 'ಒಬ್ಬರೊಂದಿಗೆ ಮಾತನಾಡಬೇಕು', 'manushyara jote maatanaadabeku', 'obbara jote matadabeku'],
    ask_if_ai: ['ನೀವು ರೋಬೋಟ್ ಆ', 'ನೀವು ಮನುಷ್ಯರಾ', 'neevu robot aa', 'neevu manushyara'],
    emergency: ['ಎದೆ ನೋವು', 'ಹೃದಯಾಘಾತ', 'ಅಪಘಾತ', 'ಬೆಂಕಿ', 'ಆಂಬ್ಯುಲೆನ್ಸ್', 'ede novu', 'apaghata', 'benki', 'ambulance'],
    wrong_person: ['ತಪ್ಪು ನಂಬರ್', 'ರಾಂಗ್ ನಂಬರ್', 'tappu number', 'wrong number'],
    request_callback: ['ಈಗ ಮಾತನಾಡಲು ಆಗುವುದಿಲ್ಲ', 'ಆಮೇಲೆ ಕರೆ ಮಾಡಿ', 'ನಾನು ಬ್ಯುಸಿ ಇದ್ದೇನೆ', 'amele call maadi', 'naanu busy iddene', 'eega matadalu aguvudilla'],
    abusive: ['ಮೂರ್ಖ', 'moorkha'],
  },
};
