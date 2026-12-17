import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const gu: Lexicon = {
  backchannels: ['હમ્મ', 'હા', 'સારું', 'ઠીક છે', 'hmm', 'ha', 'saru', 'theek chhe'],
  interrupters: ['રોકો', 'એક મિનિટ', 'સાંભળો', 'roko', 'ek minute', 'sambhlo'],
  trailing: ['અને', 'પણ', 'કારણ કે', 'એટલે', 'ane', 'pan', 'karan ke', 'etle'],
  finiteEndings: ['છે', 'નથી', 'જોઈએ', 'આભાર', 'chhe', 'nathi', 'joiye', 'aabhar'],
  yes: ['હા', 'જી હા', 'ચોક્કસ', 'ha', 'haan', 'ji ha'],
  no: ['ના', 'નહીં', 'નથી', 'na', 'nahi', 'nathi'],
  hold: ['એક મિનિટ', 'જરા રોકો', 'ek minute', 'jara roko'],
  slower: ['ધીમે બોલો', 'ધીમે', 'dheme bolo', 'dhime'],
  digits: {
    શૂન્ય: '0', એક: '1', બે: '2', ત્રણ: '3', ચાર: '4', પાંચ: '5', છ: '6', સાત: '7', આઠ: '8', નવ: '9',
    shunya: '0', ek: '1', be: '2', tran: '3', char: '4', paanch: '5', chha: '6', saat: '7', aath: '8', nav: '9',
  },
  intents: {
    do_not_call: ['ફરી ફોન કરશો નહીં', 'ફરી કોલ કરશો નહીં', 'મારો નંબર કાઢી નાખો', 'fari phone karsho nahi', 'fari call karsho nahi', 'maro number kadhi nakho'],
    request_human: ['માણસ સાથે વાત કરવી છે', 'વ્યક્તિ સાથે વાત કરાવો', 'manas sathe vaat karvi chhe', 'vyakti sathe vaat karavo'],
    ask_if_ai: ['તમે રોબોટ છો', 'તમે માણસ છો', 'tame robot chho', 'tame manas chho'],
    emergency: ['છાતીમાં દુખાવો', 'હાર્ટ એટેક', 'અકસ્માત', 'આગ', 'એમ્બ્યુલન્સ', 'chhatima dukhavo', 'aksmat', 'aag', 'ambulance'],
    wrong_person: ['ખોટો નંબર', 'રોંગ નંબર', 'khoto number', 'wrong number'],
    request_callback: ['અત્યારે વાત નહીં થઈ શકે', 'પછી ફોન કરજો', 'હું વ્યસ્ત છું', 'atyare vaat nahi thai shake', 'pachhi phone karjo', 'hu vyast chhu'],
    abusive: ['મૂર્ખ', 'moorkh'],
  },
};
