import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const ml: Lexicon = {
  backchannels: ['ഹ്മ്', 'അതെ', 'ശരി', 'ഓക്കേ', 'hmm', 'athe', 'shari', 'ok'],
  interrupters: ['നിൽക്കൂ', 'ഒരു നിമിഷം', 'കേൾക്കൂ', 'nilkku', 'oru nimisham', 'kelkku'],
  trailing: ['കൂടാതെ', 'പക്ഷേ', 'കാരണം', 'അതുകൊണ്ട്', 'pakshe', 'karanam', 'athukondu'],
  finiteEndings: ['ആണ്', 'ഇല്ല', 'വേണം', 'നന്ദി', 'aanu', 'illa', 'venam', 'nandi'],
  yes: ['അതെ', 'ശരി', 'ഉവ്വ്', 'athe', 'shari', 'uvvu'],
  no: ['ഇല്ല', 'വേണ്ട', 'അല്ല', 'illa', 'venda', 'alla'],
  hold: ['ഒരു നിമിഷം', 'ദയവായി കാത്തിരിക്കൂ', 'oru nimisham', 'dayavayi kaathirikku'],
  slower: ['പതുക്കെ പറയൂ', 'പതുക്കെ', 'pathukke parayu', 'pathukke'],
  digits: {
    പൂജ്യം: '0', ഒന്ന്: '1', രണ്ട്: '2', മൂന്ന്: '3', നാല്: '4', അഞ്ച്: '5', ആറ്: '6', ഏഴ്: '7', എട്ട്: '8', ഒമ്പത്: '9',
    poojyam: '0', onnu: '1', randu: '2', moonnu: '3', naalu: '4', anju: '5', aaru: '6', ezhu: '7', ettu: '8', ompathu: '9',
  },
  intents: {
    do_not_call: ['ഇനി വിളിക്കരുത്', 'വീണ്ടും വിളിക്കരുത്', 'എന്റെ നമ്പർ ഒഴിവാക്കൂ', 'ini vilikkaruthu', 'veendum vilikkaruthu', 'ente number ozhivakku'],
    request_human: ['ഒരു മനുഷ്യനോട് സംസാരിക്കണം', 'ആളോട് സംസാരിക്കണം', 'manushyanodu samsarikkanam', 'oru manushyanodu samsarikkanam'],
    ask_if_ai: ['നിങ്ങൾ റോബോട്ടാണോ', 'നിങ്ങൾ മനുഷ്യനാണോ', 'ningal robot aano', 'ningal manushyan aano'],
    emergency: ['നെഞ്ചു വേദന', 'ഹൃദയാഘാതം', 'അപകടം', 'തീ', 'ആംബുലൻസ്', 'nenju vedana', 'apakadam', 'thee', 'ambulance'],
    wrong_person: ['തെറ്റായ നമ്പർ', 'റോങ് നമ്പർ', 'thettaya number', 'wrong number'],
    request_callback: ['ഇപ്പോൾ സംസാരിക്കാൻ പറ്റില്ല', 'പിന്നെ വിളിക്കൂ', 'ഞാൻ തിരക്കിലാണ്', 'ippo samsarikkan pattilla', 'pinne vilikku', 'njan thirakkilaanu'],
    abusive: ['വിഡ്ഢി', 'viddhi'],
  },
};
