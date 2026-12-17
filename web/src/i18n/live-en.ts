// Plain-English strings for Live monitor and VoiceLine (02 §5.7, 08 §6, 08 §9).
export const liveText = {
  title: 'Live monitor',
  summary: (active: number, capacity: number, needsPerson: number) =>
    active === 0
      ? `No calls running right now. ${capacity.toLocaleString('en-IN')} lines ready.`
      : needsPerson > 0
        ? `${active.toLocaleString('en-IN')} of ${capacity.toLocaleString('en-IN')} lines in use. ${needsPerson.toLocaleString('en-IN')} ${needsPerson === 1 ? 'needs' : 'need'} a person.`
        : `${active.toLocaleString('en-IN')} of ${capacity.toLocaleString('en-IN')} lines in use.`,
  reconnecting: 'Live updates dropped. Reloading the latest state…',
  empty: 'No calls are running right now. Calls from campaigns or incoming numbers will appear here as they start.',
  noWordsYet: 'Waiting for the first words…',
  unknownCaller: 'Unknown caller',
  direction: {
    inbound: 'Inbound',
    outbound: 'Outbound',
  } as Record<string, string>,
  statuses: {
    dialing: 'Dialing',
    ringing: 'Ringing',
    in_progress: 'In progress',
    opening: 'Opening',
    listening: 'Listening',
    thinking: 'Thinking',
    speaking: 'Speaking',
    ending: 'Ending',
    transferring: 'Handing over',
    completed: 'Ended',
    failed: 'Failed',
    busy: 'Busy',
    no_answer: 'No answer',
    canceled: 'Canceled',
  } as Record<string, string>,
  reasons: {
    transferring: 'Handing over to a person',
    asked_for_human: 'Asked for a person',
    upset: 'Customer sounds upset',
    agent_stuck: 'Agent stuck',
    long_silence: 'Long silence',
  } as Record<string, string>,
  stepLabel: 'Step',
  laneOpen: (who: string) => `Open call with ${who}`,
  voiceLine: {
    customerSpeaking: 'customer speaking',
    agentSpeaking: 'agent speaking',
    quiet: 'quiet',
  },
  telecaller: {
    summary: (transfers: number, available: boolean) =>
      transfers > 0
        ? `${transfers.toLocaleString('en-IN')} ${transfers === 1 ? 'call is' : 'calls are'} being handed over to you.`
        : available
          ? 'You are available for calls handed over by agents.'
          : 'You are switched off for hand-overs. Turn the switch on to receive calls.',
    availableLabel: 'Available for calls',
    availableHelp: 'Agents hand calls over to available team members who have been idle the longest.',
    saved: 'Availability saved.',
    noTransfers: 'No calls are being handed over to you right now.',
    handoverSummary: 'Hand-over note',
  },
  panel: {
    regionLabel: 'Call details',
    close: 'Close',
    listen: 'Listen',
    stopListening: 'Stop listening',
    connectingAudio: 'Connecting audio…',
    listening: 'Listening live',
    listenFailed: 'Could not start live audio. Check your browser sound settings and try again.',
    transcriptTitle: 'Live transcript',
    loadingTurns: 'Loading transcript…',
    turnsError: 'Could not load earlier turns.',
    noTurns: 'No conversation turns yet.',
    roles: {
      customer: 'Customer',
      agent: 'Agent',
      supervisor: 'Supervisor whisper',
    } as Record<string, string>,
    whisperLabel: 'Whisper to the agent',
    whisperHelp: 'Added to the agent’s next reply only. The caller never hears it.',
    whisperPlaceholder: 'Ask for the preferred batch timing',
    sendWhisper: 'Send whisper',
    lineLabel: 'Prepared line',
    chooseLine: 'Choose a prepared line…',
    sayLine: 'Say line',
    transferLabel: 'Transfer to number (optional)',
    transferPlaceholder: 'Leave empty for next available person',
    transferInvalidPhone: 'Enter a valid phone number with country code, like +919876543210.',
    transfer: 'Transfer',
    endCall: 'End call',
    commandsTitle: 'Recent commands',
    commandNames: {
      whisper: 'Whisper',
      say_line: 'Prepared line',
      transfer: 'Transfer',
      hangup: 'End call',
      monitor_start: 'Listen',
      monitor_stop: 'Stop listening',
    } as Record<string, string>,
    commandStates: {
      sent: 'Sent',
      done: 'Done',
      failedPrefix: 'Not done',
    },
    commandReasons: {
      call_ended: 'The call already ended.',
      already_transferring: 'This call is already handing over to someone.',
      unknown_line: 'That prepared line is not on this agent.',
      no_transfer_target: 'Nobody is available to take the transfer right now.',
      invalid_command: 'That command could not be understood.',
    } as Record<string, string>,
  },
} as const;
