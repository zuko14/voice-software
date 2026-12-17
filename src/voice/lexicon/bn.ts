import type { Lexicon } from './index.ts';

// Unreviewed by a native speaker: beta until signed off (P1-14, P7-08).
export const bn: Lexicon = {
  backchannels: ['হুম', 'হ্যাঁ', 'ঠিক আছে', 'আচ্ছা', 'hmm', 'hya', 'theek ache', 'achha'],
  interrupters: ['থামুন', 'এক মিনিট', 'শুনুন', 'thamun', 'ek minute', 'shunun'],
  trailing: ['এবং', 'কিন্তু', 'কারণ', 'তাই', 'ebong', 'kintu', 'karon', 'tai'],
  finiteEndings: ['আছে', 'নেই', 'চাই', 'ধন্যবাদ', 'ache', 'nei', 'chai', 'dhanyabad'],
  yes: ['হ্যাঁ', 'জি', 'অবশ্যই', 'hya', 'haan', 'ji'],
  no: ['না', 'নয়', 'দরকার নেই', 'na', 'noy'],
  hold: ['এক মিনিট', 'একটু অপেক্ষা করুন', 'ek minute', 'ektu opekha korun'],
  slower: ['আস্তে বলুন', 'আস্তে', 'aste bolun', 'aste'],
  digits: {
    শূন্য: '0', এক: '1', দুই: '2', তিন: '3', চার: '4', পাঁচ: '5', ছয়: '6', সাত: '7', আট: '8', নয়: '9',
    shunyo: '0', ek: '1', dui: '2', tin: '3', char: '4', paanch: '5', chhoy: '6', saat: '7', aat: '8', noy: '9',
  },
  intents: {
    do_not_call: ['আর ফোন করবেন না', 'আর কল করবেন না', 'আমার নম্বর মুছে দিন', 'aar phone korben na', 'aar call korben na', 'amar number muche din'],
    request_human: ['মানুষের সাথে কথা বলতে চাই', 'একজন ব্যক্তির সাথে কথা', 'manusher sathe kotha bolte chai', 'ekjon manusher sathe kotha'],
    ask_if_ai: ['আপনি কি রোবট', 'আপনি কি মানুষ', 'apni ki robot', 'apni ki manush'],
    emergency: ['বুকে ব্যথা', 'হার্ট অ্যাটাক', 'দুর্ঘটনা', 'আগুন', 'অ্যাম্বুলেন্স', 'buke byatha', 'heart attack', 'durghotona', 'agun', 'ambulance'],
    wrong_person: ['ভুল নম্বর', 'রং নম্বর', 'bhul number', 'wrong number'],
    request_callback: ['এখন কথা বলতে পারব না', 'পরে ফোন করুন', 'আমি ব্যস্ত আছি', 'ekhon kotha bolte parbo na', 'pore phone korun', 'ami byasto achi'],
    abusive: ['বোকা', 'boka'],
  },
};
