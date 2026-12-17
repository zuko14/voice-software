import type { GuardrailHit } from '@contracts/turn.ts';
import type { z } from 'zod';

type Hit = z.infer<typeof GuardrailHit>;

export const callsText = {
  list: {
    title: 'Calls',
    empty: 'No calls match these filters yet.',
    summary: (shown: number, more: boolean) =>
      shown === 0 ? 'No calls found.' : more ? `Showing ${shown} calls so far.` : shown === 1 ? 'Showing 1 call.' : `Showing ${shown} calls.`,
    caption: 'Calls',
    exportCsv: 'Export to CSV',
    clear: 'Clear filters',
    filters: {
      search: 'Search',
      searchPlaceholder: 'Name, phone, or summary',
      status: 'Status',
      outcome: 'Outcome',
      agent: 'Agent',
      campaign: 'Campaign',
      from: 'From',
      to: 'To',
      all: 'All',
    },
    cols: {
      when: 'When',
      who: 'Person',
      agent: 'Agent and job',
      status: 'Status',
      duration: 'Length',
      quality: 'Quality',
      summary: 'Summary',
    },
    directions: {
      outbound: 'Called out',
      inbound: 'Answered',
    } as Record<string, string>,
    statuses: {
      queued: 'Waiting',
      dialing: 'Dialing',
      ringing: 'Ringing',
      in_progress: 'On call',
      transferring: 'Passing to person',
      completed: 'Finished',
      failed: 'Could not connect',
      busy: 'Line busy',
      no_answer: 'No answer',
      canceled: 'Canceled',
    } as Record<string, string>,
    outcomes: {
      booked_visit: 'Booked visit',
      booked: 'Booked',
      callback: 'Callback wanted',
      interested: 'Interested',
      not_interested: 'Not interested',
      dnc: 'Asked not to call',
      wrong_number: 'Wrong number',
      voicemail: 'Answering machine',
    } as Record<string, string>,
  },
  detail: {
    back: 'All calls',
    notFound: 'We could not find this call.',
    audioLabel: 'Call recording',
    play: 'Play recording',
    pause: 'Pause',
    playFromHere: 'Play from here',
    renewingAudio: 'Refreshing recording link…',
    audioError: 'Could not play the recording. Try again.',
    audioUnavailable: 'No recording is available for this call.',
    audioViewerHidden: 'Recordings are available only to supervisors and admins.',
    unknownCaller: 'Unknown caller',
    fieldSaved: 'Correction saved.',
    transcript: 'Transcript',
    noTranscript: 'No spoken sentences were recorded for this call.',
    speakers: {
      agent: 'Agent',
      customer: 'Customer',
      person: 'Team',
    } as Record<string, string>,
    interrupted: 'Not heard to the end',
    factsButton: (n: number) => (n === 0 ? 'Facts used (0)' : `Facts used (${n})`),
    noFacts: 'No saved facts were used for this sentence.',
    pleaseCheck: 'Please check',
    pleaseCheckFor: (label: string) => `Please check: ${label}`,
    summaryTitle: 'Summary',
    noSummary: 'No summary was recorded.',
    wants: 'What the person wanted',
    outcome: 'Outcome',
    creditsUsed: 'Credits used',
    learnedTitle: 'What we learned',
    noLearned: 'No details were noted on this call.',
    correct: 'Correct',
    save: 'Save',
    cancel: 'Cancel',
    safetyTitle: 'Safety checks',
    noSafetyHits: 'No safety rules needed to step in.',
    qualityTitle: 'Quality score',
    noQuality: 'No quality score is available for this call yet.',
    goalMet: 'Goal met',
    goalNotMet: 'Goal not met',
    scoreOutOf: (n: number) => `${Math.round(n)} / 100`,
    parts: {
      turns: 'Turns',
      firstAudio: 'First sound (typical)',
      replyStart: 'Reply start (typical)',
      bargeIns: 'Times caller spoke over',
      falseBargeIns: 'False interruptions',
      agentTalk: 'Agent spoke',
      customerTalk: 'Caller spoke',
      safetySteps: 'Safety steps',
    },
    hits: {
      forbidden_phrase: 'Blocked a phrase the agent must never say.',
      ungrounded_number: 'Stopped an unverified number or price.',
      locked_fact: 'Held back an "only if asked" fact until asked.',
      unknown_line: 'Replaced an unknown scripted line.',
      denied_being_ai: 'Stopped the agent from denying it is an AI.',
      asked_sensitive_data: 'Stopped a request for sensitive personal details.',
      duplicate_question: 'Stopped repeating a question already answered.',
      empty_reply: 'Replaced an empty reply.',
      wrong_script: 'Corrected a reply written in the wrong script.',
    } satisfies Record<Hit, string>,
    hitOther: 'A safety rule changed what the agent was about to say.',
  },
} as const;

export function formatGuardrailHit(code: string): string {
  return (callsText.detail.hits as Record<string, string>)[code] ?? callsText.detail.hitOther;
}

export function formatKeyLabel(key: string): string {
  const clean = key.replace(/_/g, ' ').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : key;
}

export function formatDuration(sec: number | null): string {
  if (sec === null || sec < 0) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m} m ${s} s` : `${s} s`;
}
