import type { Lexicon } from './index.ts';

export const en: Lexicon = {
  backchannels: ['hmm', 'hm', 'mm', 'mhm', 'uh huh', 'okay', 'ok', 'right', 'i see', 'oh', 'ah'],
  interrupters: ['wait', 'stop', 'hold on', 'sorry', 'excuse me', 'one second', 'listen', 'actually'],
  trailing: ['and', 'but', 'so', 'because', 'then', 'or', 'also', 'like', 'um', 'uh'],
  finiteEndings: ['please', 'thanks', 'thank you', 'okay', 'that is all', 'right', 'done'],
  yes: ['yes', 'yeah', 'yep', 'yup', 'sure', 'of course', 'definitely', 'correct'],
  no: ['no', 'nope', 'nah', 'not really'],
  hold: ['wait', 'hold on', 'one minute', 'one second', 'just a minute', 'give me a minute'],
  slower: ['slow down', 'speak slowly', 'slowly', 'too fast', 'speak slower', 'a bit slower'],
  digits: { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' },
  intents: {
    do_not_call: ['dont call me again', 'do not call me again', 'dont call again', 'do not call again', 'dont call me anymore', 'do not call me anymore', 'never call me again',
      'never call again', 'stop calling$', 'stop calling me$', 'stop calling me please$', 'remove my number', 'take me off your list', 'take my number off',
      'put me on the do not call list', 'add me to the do not call list'],
    request_human: ['talk to a person', 'talk to a human', 'talk to someone', 'speak to a person', 'speak to a human', 'speak to someone', 'talk to a real person',
      'speak to a real person', 'talk to a real human', 'connect me to a person', 'connect me to a human', 'human agent', 'your manager'],
    ask_if_ai: ['are you a robot', 'are you a bot', 'are you an ai', 'are you ai', 'are you a machine', 'are you a computer', 'are you human', 'are you a human',
      'are you a real person', 'are you real', 'is this a robot', 'is this a recording', 'is this recorded', 'is this an ai', 'am i talking to a robot',
      'am i talking to a machine', 'am i talking to a human', 'am i speaking to a robot'],
    emergency: ['chest pain', 'heart attack', 'accident', 'emergency', 'ambulance', 'cant breathe', 'cannot breathe', 'bleeding', 'fire', 'unconscious'],
    wrong_person: ['wrong number', 'wrong person', 'you have the wrong', 'no one by that name', 'nobody by that name', 'no such person'],
    request_callback: ['i cant talk now', 'cant talk now', 'cannot talk now', 'i cant talk right now', 'call me later', 'call me back', 'call later', 'call me tomorrow',
      'not a good time', 'bad time', 'im busy', 'i am busy', 'busy right now'],
    abusive: ['shut up', 'idiot', 'stupid', 'bastard', 'fuck off', 'fuck you'],
  },
};
