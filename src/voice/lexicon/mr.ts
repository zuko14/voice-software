import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const mr: Lexicon = {
  backchannels: ['हम्म', 'हो', 'ठीक आहे', 'बरं', 'hmm', 'ho', 'theek ahe', 'bara'],
  interrupters: ['थांबा', 'एक मिनिट', 'ऐका', 'thamba', 'ek minute', 'aika'],
  trailing: ['आणि', 'पण', 'कारण', 'म्हणून', 'ani', 'pan', 'karan', 'mhanun'],
  finiteEndings: ['आहे', 'नाही', 'हवे', 'धन्यवाद', 'ahe', 'nahi', 'have', 'dhanyavaad'],
  yes: ['हो', 'होय', 'नक्कीच', 'ho', 'hoy', 'nakkich'],
  no: ['नाही', 'नको', 'नव्हते', 'nahi', 'nako'],
  hold: ['एक मिनिट', 'थांबा जरा', 'ek minute', 'thamba zara'],
  slower: ['हळू बोला', 'हळू', 'halu bola', 'halu'],
  digits: {
    शून्य: '0', एक: '1', दोन: '2', तीन: '3', चार: '4', पाच: '5', सहा: '6', सात: '7', आठ: '8', नऊ: '9',
    shunya: '0', ek: '1', don: '2', teen: '3', char: '4', paach: '5', saha: '6', saat: '7', aath: '8', nau: '9',
  },
  intents: {
    do_not_call: ['पुन्हा फोन करू नका', 'पुन्हा कॉल करू नका', 'माझा नंबर काढून टाका', 'punha phone karu naka', 'punha call karu naka', 'majha number kadhun taka'],
    request_human: ['माणसाशी बोलायचे आहे', 'खऱ्या व्यक्तीशी बोला', 'mansashi bolayche ahe', 'vyaktishi bolayche ahe'],
    ask_if_ai: ['तुम्ही रोबोट आहात का', 'तुम्ही माणूस आहात का', 'tumhi robot ahat ka', 'tumhi manus ahat ka'],
    emergency: ['छातीत दुखत आहे', 'हृदयविकाराचा झटका', 'अपघात', 'आग', 'रुग्णवाहिका', 'chhatit dukhat ahe', 'apghat', 'aag', 'ambulance'],
    wrong_person: ['चुकीचा नंबर', 'रॉंग नंबर', 'chukicha number', 'wrong number'],
    request_callback: ['आता बोलू शकत नाही', 'नंतर फोन करा', 'मी व्यस्त आहे', 'aata bolu shakat nahi', 'nantar phone kara', 'mi vyasta ahe'],
    abusive: ['मूर्ख', 'moorkh'],
  },
};
