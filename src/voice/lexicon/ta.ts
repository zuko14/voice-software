import type { Lexicon } from './index.ts';

export const ta: Lexicon = {
  backchannels: ['ம்ம்', 'ஓ', 'அப்படியா', 'சரி', 'hmm', 'oh', 'appadiya', 'sari'],
  interrupters: ['நிறுத்துங்கள்', 'கொஞ்சம் இருங்கள்', 'கேளுங்கள்', 'niruthunga', 'konjam irunga', 'kelunga'],
  trailing: ['மற்றும்', 'ஆனால்', 'ஏனென்றால்', 'அதனால்', 'அல்லது', 'matrum', 'aanal', 'yenenral', 'adhanal', 'allathu'],
  finiteEndings: ['இருக்கு', 'இல்லை', 'வேண்டும்', 'நன்றி', 'irukku', 'illai', 'venum', 'nandri'],
  yes: ['ஆமாம்', 'ஆம்', 'சரிங்க', 'aamam', 'aam', 'ama', 'sarunga'],
  no: ['இல்லை', 'இல்ல', 'வேண்டாம்', 'illai', 'illa', 'vendam'],
  hold: ['ஒரு நிமிடம்', 'கொஞ்சம் இருங்கள்', 'oru nimidam', 'konjam irunga'],
  slower: ['மெதுவாக', 'மெதுவாக பேசுங்கள்', 'methuva', 'methuvaa pesunga'],
  digits: {
    பூஜ்யம்: '0', ஒன்று: '1', இரண்டு: '2', மூன்று: '3', நான்கு: '4', ஐந்து: '5', ஆறு: '6', ஏழு: '7', எட்டு: '8', ஒன்பது: '9',
    poojyam: '0', onru: '1', irandu: '2', moondru: '3', naangu: '4', ainthu: '5', aaru: '6', ezhu: '7', ettu: '8', onbathu: '9',
  },
  intents: {
    do_not_call: ['இனி கூப்பிடாதீங்க', 'இனி அழைக்காதீர்கள்', 'மறுபடியும் கூப்பிடாதீங்க', 'மறுபடி அழைக்காதீர்கள்', 'ini koopidadheenga', 'ini kupidatheenga',
      'marubadiyum koopidadheenga', 'ini azhaikkadheergal'],
    request_human: ['மனிதரிடம் பேச வேண்டும்', 'ஒரு மனிதரிடம் பேச', 'manitharidam pesanum', 'manusha kitta pesanum', 'oru manushan kitta pesanum'],
    ask_if_ai: ['நீங்கள் ரோபோவா', 'நீங்க ரோபோவா', 'நீங்கள் மனிதரா', 'neenga robot ah', 'neenga robotta', 'neenga manushana', 'neengal robovaa'],
    emergency: ['நெஞ்சு வலி', 'மாரடைப்பு', 'விபத்து', 'தீ', 'ஆம்புலன்ஸ்', 'nenju vali', 'maaradaippu', 'vibathu', 'ambulance'],
    wrong_person: ['தவறான எண்', 'தப்பான நம்பர்', 'தவறான நம்பர்', 'thappana number', 'thavarana en', 'wrong number'],
    request_callback: ['இப்போது பேச முடியாது', 'இப்போ பேச முடியாது', 'பிறகு அழையுங்கள்', 'அப்புறம் கூப்பிடுங்கள்', 'நான் பிஸியா இருக்கேன்', 'ippo pesa mudiyathu',
      'ippodhu pesa mudiyadhu', 'piragu azhaiyungal', 'apuram kupidunga', 'naan busy ah irukken'],
    abusive: ['முட்டாள்', 'muttaal', 'muttal'],
  },
};
