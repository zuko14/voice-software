import type { Lexicon } from './index.ts';

export const te: Lexicon = {
  backchannels: ['హ్మ్', 'ఊ', 'ఆ', 'అలాగా', 'సరే', 'ఓకే', 'hmm', 'oo', 'aa', 'alaga', 'sare', 'ok'],
  interrupters: ['ఆగండి', 'ఆగు', 'ఒక్క నిమిషం', 'వినండి', 'agandi', 'aagandi', 'okka nimisham', 'vinandi'],
  trailing: ['మరియు', 'కానీ', 'అయితే', 'ఎందుకంటే', 'అందుకే', 'mariyu', 'kani', 'ayite', 'endukante', 'anduke'],
  finiteEndings: ['అండి', 'ఉంది', 'లేదు', 'ఉన్నాను', 'చేస్తాను', 'సరే', 'andi', 'undi', 'ledu', 'unnanu', 'chestanu', 'sare'],
  yes: ['అవును', 'అవునండి', 'అలాగే', 'avunu', 'avunandi', 'alage'],
  no: ['లేదు', 'కాదు', 'వద్దు', 'లేదండి', 'వద్దండి', 'ledu', 'kaadu', 'kadu', 'vaddu', 'ledandi', 'vaddandi'],
  hold: ['ఒక్క నిమిషం', 'ఒక నిమిషం', 'ఆగండి', 'okka nimisham', 'oka nimisham', 'agandi'],
  slower: ['మెల్లగా', 'నెమ్మదిగా చెప్పండి', 'mellaga', 'nemmadiga cheppandi', 'nemmadiga'],
  digits: {
    సున్నా: '0', ఒకటి: '1', రెండు: '2', మూడు: '3', నాలుగు: '4', ఐదు: '5', ఆరు: '6', ఏడు: '7', ఎనిమిది: '8', తొమ్మిది: '9',
    sunna: '0', okati: '1', rendu: '2', moodu: '3', nalugu: '4', aidu: '5', aaru: '6', edu: '7', enimidi: '8', tommidi: '9',
  },
  intents: {
    do_not_call: ['మళ్ళీ కాల్ చేయకండి', 'మళ్లీ కాల్ చేయకండి', 'ఇంకెప్పుడూ కాల్ చేయకండి', 'నా నంబర్ తీసేయండి', 'malli call cheyakandi', 'malli phone cheyakandi',
      'inkeppudu call cheyakandi', 'naa number teeseyandi'],
    request_human: ['మనిషితో మాట్లాడాలి', 'మనిషితో మాట్లాడాలనుకుంటున్నాను', 'ఎవరైనా మనిషి', 'manishitho matladali', 'manishi tho matladali', 'manishitho matladalani undi', 'evaraina manishi'],
    ask_if_ai: ['మీరు రోబోనా', 'మీరు రోబోటా', 'మీరు మనిషా', 'ఇది రికార్డింగా', 'meeru robot aa', 'meeru robota', 'meeru manishena', 'meeru manishaa', 'idi recording aa'],
    emergency: ['ఛాతీ నొప్పి', 'ఛాతి నొప్పి', 'గుండెపోటు', 'ప్రమాదం', 'అంబులెన్స్', 'మంటలు', 'chaati noppi', 'gundepotu', 'pramadam', 'ambulance', 'mantalu'],
    wrong_person: ['రాంగ్ నంబర్', 'రాంగ్ నెంబర్', 'తప్పు నంబర్', 'తప్పు నెంబర్', 'wrong number', 'rong number', 'thappu number', 'tappu number'],
    request_callback: ['బిజీగా ఉన్నాను', 'ఇప్పుడు మాట్లాడలేను', 'తర్వాత కాల్ చేయండి', 'తరువాత కాల్ చేయండి', 'తర్వాత చేయండి', 'busy ga unnanu', 'ippudu matladalenu',
      'tarvata call cheyandi', 'taruvata call cheyandi', 'tarvata cheyandi'],
    abusive: ['వెధవ', 'vedhava'],
  },
};
