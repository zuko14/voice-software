// Plain-English strings for Home and Reports screens (02 §5.2, §5.9, §5.14, 08 §9).
export const homeText = {
  home: {
    title: 'Home',
    sentence: (dials: number, talked: number, booked: number, callbacks: number): string => {
      if (dials === 0) {
        if (callbacks === 0) return 'No calls today yet.';
        return `No calls today yet. ${callbacks === 1 ? '1 wants' : `${callbacks.toLocaleString('en-IN')} want`} a callback.`;
      }
      const callsPart = dials === 1 ? '1 call today' : `${dials.toLocaleString('en-IN')} calls today`;
      const talkedPart = talked === 0 ? 'Nobody talked yet' : talked === 1 ? '1 person talked' : `${talked.toLocaleString('en-IN')} people talked`;
      const bookedPart = `${booked.toLocaleString('en-IN')} booked`;
      const cbPart = callbacks === 0
        ? 'no callbacks wanted'
        : callbacks === 1
          ? '1 wants a callback'
          : `${callbacks.toLocaleString('en-IN')} want a callback`;
      return `${callsPart}. ${talkedPart}. ${bookedPart}. ${cbPart}.`;
    },
    dayLine: (rows: string) => `Calls today by hour. ${rows}`,
    hourTip: (at: string, called: number, reached: number) => `${at}: ${called.toLocaleString('en-IN')} called, ${reached.toLocaleString('en-IN')} reached`,
    called: 'Called', reached: 'Reached', talked: 'Talked', booked: 'Booked', perBooking: 'Credits per booking', thisWeek: 'This week', lastWeek: 'Last week',
    needsYouTitle: 'What needs you',
    needsYouEmpty: 'Nothing needs your attention right now.',
    pauseReasons: {
      no_credits: 'Credits ran out',
      pilot: '20-person try-out finished — waiting for your review',
      quality: 'Too many people asked not to call',
      provider: 'Phone line issue',
      compliance: 'Paused by calling rules',
    } as Record<string, string>,
    needs: {
      zeroCredits: 'Credits are used up. Calling is paused.',
      lowCredits: (left: number, days: number | null) =>
        `${left.toLocaleString('en-IN')} credits left.${days === null ? '' : days < 1 ? ' Less than a day left at your speed.' : ` About ${days} ${days === 1 ? 'day' : 'days'} left.`}`,
      requestCredits: 'Request extra credits',
      pausedCampaign: (name: string, reason: string) => `Campaign ${name} paused: ${reason}.`,
      openCampaign: 'Review campaign',
      hotLeads: (n: number) => `${n.toLocaleString('en-IN')} hot ${n === 1 ? 'lead' : 'leads'} without an owner.`,
      assignLeads: 'Assign owner',
      tiredNumber: (e164: string, advice: string) => `${e164}: ${advice}`,
      checkNumbers: 'Check numbers',
      photoRows: (n: number, label: string) => `${n.toLocaleString('en-IN')} photo ${n === 1 ? 'row' : 'rows'} to check in ${label}.`,
      checkRows: 'Check rows',
      questions: (n: number, topTopic: string | null) =>
        topTopic
          ? `${n.toLocaleString('en-IN')} ${n === 1 ? 'question' : 'questions'} the agent could not answer (${topTopic}).`
          : `${n.toLocaleString('en-IN')} ${n === 1 ? 'question' : 'questions'} the agent could not answer.`,
      answerQuestions: 'Teach the agent',
      improvements: (n: number) => `${n.toLocaleString('en-IN')} ${n === 1 ? 'improvement' : 'improvements'} to approve.`,
      reviewImprovements: 'Review improvements',
      telecallerTasks: (n: number) => `${n.toLocaleString('en-IN')} open ${n === 1 ? 'follow-up' : 'follow-ups'} assigned to you.`,
      openFollowUps: 'Open follow-ups',
    },
    runningTitle: 'Running now',
    runningEmpty: 'No campaigns are running right now.',
    liveLines: (active: number, capacity: number) =>
      active === 0
        ? `No live calls right now (${capacity.toLocaleString('en-IN')} lines ready).`
        : `${active.toLocaleString('en-IN')} of ${capacity.toLocaleString('en-IN')} lines in use now.`,
    openMonitor: 'Open live monitor',
    campaignProgress: (done: number, total: number, active: number) =>
      `${done.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} called · ${active.toLocaleString('en-IN')} ${active === 1 ? 'line' : 'lines'} in use`,
    weeklyTitle: 'This week against last week',
    weeklyReachedTalked: (rThis: number, tThis: number, rLast: number, tLast: number) =>
      `This week ${rThis.toLocaleString('en-IN')} ${rThis === 1 ? 'person was' : 'people were'} reached and ${tThis.toLocaleString('en-IN')} talked, compared with ${rLast.toLocaleString('en-IN')} reached and ${tLast.toLocaleString('en-IN')} talked last week.`,
    weeklyBooked: (wThis: number, wLast: number) =>
      `${wThis.toLocaleString('en-IN')} booked this week, compared with ${wLast.toLocaleString('en-IN')} last week.`,
    weeklyCreditsPerWin: (cpwThis: number | null, cpwLast: number | null) => {
      if (cpwThis === null && cpwLast === null) return 'No bookings yet in these two weeks to measure credits per booking.';
      if (cpwThis === null) return `No bookings this week yet (last week took ${Math.round(cpwLast!).toLocaleString('en-IN')} credits per booking).`;
      if (cpwLast === null) return `${Math.round(cpwThis).toLocaleString('en-IN')} credits per booking this week.`;
      return `${Math.round(cpwThis).toLocaleString('en-IN')} credits per booking this week, compared with ${Math.round(cpwLast).toLocaleString('en-IN')} last week.`;
    },
    checklist: {
      title: 'Get started',
      intro: 'Finish these steps to make your first calls. You can test your agent in the browser before any phone paperwork is ready.',
      steps: {
        create: 'Create your agent from an industry template or plain words',
        brain: 'Check what the agent can say in Business Brain',
        talk: 'Talk to your agent in the browser',
        publish: 'Publish your agent',
        leads: 'Add your first leads',
      },
      actions: {
        create: 'Create your agent',
        brain: 'Open Business Brain',
        talk: 'Open studio',
        publish: 'Open studio',
        leads: 'Add leads',
      },
    },
  },
  reports: {
    title: 'Reports',
    summary: (dials: number, reached: number, talked: number, wins: number, cpw: number | null) =>
      dials === 0
        ? 'No calls were made in these dates yet.'
        : `${dials.toLocaleString('en-IN')} calls reached ${reached.toLocaleString('en-IN')} people, ${talked.toLocaleString('en-IN')} talked, and ${wins.toLocaleString('en-IN')} booked${cpw !== null ? ` (${Math.round(cpw).toLocaleString('en-IN')} credits per booking)` : ''}.`,
    exportCsv: 'Export to CSV',
    from: 'From',
    to: 'To',
    agent: 'Agent',
    campaign: 'Campaign',
    all: 'All',
    steps: {
      dials: 'Dialled',
      reached: 'Reached',
      talked: 'Talked',
      interested: 'Interested',
      won: 'Booked',
    } as Record<string, string>,
    funnelTitle: 'Funnel',
    funnelCaption: 'Funnel from dials to bookings',
    byDayTitle: 'Calls by day',
    byDayCaption: 'Daily dials, reached and bookings',
    bestHourNote: (hourLabel: string, pct: number) => `Best time to call: ${hourLabel} (${pct}% answered).`,
    bestHourTitle: 'Best hour to call',
    bestHourCaption: 'Answer rate by hour of day',
    outcomesTitle: 'Outcomes',
    outcomesCaption: 'Call outcomes',
    objectionsTitle: 'Objections',
    objectionsCaption: 'Objections and wins after them',
    topQuestionsTitle: 'Top questions',
    topQuestionsCaption: 'Most asked questions',
    answered: 'Answered',
    noAnswer: 'No answer',
    teach: 'Teach agent',
    speedTitle: 'Response speed and quality',
    firstAudio: 'First reply speed',
    replyStart: 'Answer thinking speed',
    qualityAvg: 'Average quality',
    creditsPerBooking: 'Credits per booking',
    missionsTitle: 'Jobs',
    missionsCaption: 'Performance by job',
    campaignsTitle: 'Campaigns',
    campaignsCaption: 'Campaign performance',
    agentsTitle: 'Agents',
    agentsCaption: 'Agent versions and 7-day calls',
    cols: {
      hour: 'Hour',
      rate: 'Answer rate',
      dials: 'Dialled',
      outcome: 'Outcome',
      objection: 'Objection',
      wonAfter: 'Won anyway',
      topic: 'Topic',
      count: 'Count',
      status: 'Status',
      job: 'Job',
      talked: 'Talked',
      wins: 'Booked',
      cpw: 'Credits per booking',
      campaign: 'Campaign',
      agent: 'Agent',
      version: 'Live version',
      calls7d: 'Calls in 7 days',
    },
    empty: 'No data in this date range yet.',
  },
} as const;

export function formatHour12(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  const period = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${period}`;
}

export function formatThemeLabel(key: string): string {
  const clean = key.replace(/_/g, ' ').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : key;
}
