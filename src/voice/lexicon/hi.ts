import type { Lexicon } from './index.ts';

export const hi: Lexicon = {
  backchannels: ['हम्म', 'हूँ', 'अच्छा', 'ठीक है', 'hmm', 'achha', 'accha', 'theek hai'],
  interrupters: ['रुकिए', 'रुको', 'सुनिए', 'एक मिनट', 'ruko', 'rukiye', 'suniye', 'ek minute'],
  trailing: ['और', 'लेकिन', 'क्योंकि', 'तो', 'या', 'aur', 'lekin', 'kyunki', 'toh', 'ya'],
  finiteEndings: ['है', 'हूँ', 'हैं', 'था', 'थी', 'करो', 'कीजिए', 'धन्यवाद', 'hai', 'hoon', 'hain', 'tha', 'karo', 'kijiye', 'dhanyavaad'],
  yes: ['हाँ', 'हां', 'जी हाँ', 'जी हां', 'बिल्कुल', 'haan', 'han', 'ji haan', 'bilkul'],
  no: ['नहीं', 'नही', 'nahi', 'nahin'],
  hold: ['एक मिनट', 'रुकिए', 'ज़रा रुकिए', 'ek minute', 'ruko', 'ruk jao', 'zara rukiye'],
  slower: ['धीरे बोलिए', 'धीरे', 'dheere bolo', 'dheere bolie', 'dheere'],
  digits: {
    शून्य: '0', एक: '1', दो: '2', तीन: '3', चार: '4', पांच: '5', पाँच: '5', छह: '6', छः: '6', सात: '7', आठ: '8', नौ: '9',
    shunya: '0', ek: '1', teen: '3', char: '4', paanch: '5', panch: '5', chhe: '6', saat: '7', aath: '8', nau: '9', // "do" (2) is left out: it is also an English word
  },
  intents: {
    do_not_call: ['दोबारा फोन मत करना', 'दोबारा कॉल मत करना', 'दुबारा फोन मत करना', 'फिर से फोन मत करना', 'दोबारा फोन न करें', 'मेरा नंबर हटा दो',
      'dobara phone mat karna', 'dobara call mat karna', 'phir se phone mat karna', 'dobara phone na karein', 'mera number hata do'],
    request_human: ['इंसान से बात', 'असली इंसान', 'insaan se baat', 'asli insaan', 'kisi se baat karao'],
    ask_if_ai: ['क्या आप रोबोट हैं', 'आप रोबोट हैं', 'क्या तुम रोबोट हो', 'क्या आप इंसान हैं', 'ये रिकॉर्डिंग है', 'kya aap robot hain', 'kya aap robot ho', 'aap robot hain',
      'kya tum robot ho', 'kya aap insaan hain', 'ye recording hai'],
    emergency: ['सीने में दर्द', 'दिल का दौरा', 'दुर्घटना', 'एक्सीडेंट', 'आग', 'एम्बुलेंस', 'एंबुलेंस', 'seene mein dard', 'dil ka daura', 'accident', 'aag', 'ambulance'],
    wrong_person: ['रॉन्ग नंबर', 'रॉंग नंबर', 'गलत नंबर', 'गलत नम्बर', 'galat number', 'wrong number', 'rong number'],
    request_callback: ['बाद में फोन करना', 'बाद में कॉल करना', 'बाद में फोन करो', 'बाद में कॉल करो', 'अभी बात नहीं कर सकता', 'अभी बात नहीं कर सकती', 'अभी व्यस्त हूँ',
      'मैं व्यस्त हूँ', 'baad mein call karna', 'baad mein phone karna', 'baad mein call karo', 'abhi baat nahi kar sakta', 'abhi baat nahi kar sakti', 'abhi busy hoon', 'main busy hoon'],
    abusive: ['बेवकूफ', 'bewakoof'],
  },
};
