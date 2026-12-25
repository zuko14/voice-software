// Every word on screen lives here (02 section 7, rule 6). Wording follows doc 08 section 9: say what happened and what to do next.
export const en = {
  brand: 'Kremark',
  nav: {
    ownerArea: 'Owner', main: 'Main', skip: 'Skip to content', account: 'Account', client: 'Client',
    home: 'Home', agents: 'Agents', leads: 'Leads', campaigns: 'Campaigns', calls: 'Calls',
    bookings: 'Bookings', settings: 'Settings', followUps: 'Follow-ups', chats: 'Chats', live: 'Live', reports: 'Reports', improve: 'Improve',
    overview: 'Overview', clients: 'Clients', plans: 'Plans', costs: 'Costs', numbers: 'Numbers', compliance: 'Compliance', audit: 'Audit',
  },
  login: {
    title: 'Sign in', email: 'Email', password: 'Password', submit: 'Sign in',
    wrong: 'That email and password do not match. Check them and try again.',
  },
  setPassword: {
    title: 'Choose a new password', help: 'Use at least 12 characters.', password: 'New password', confirm: 'Confirm new password', submit: 'Save password',
    short: 'Use at least 12 characters.', mismatch: 'The two passwords are not the same.',
  },
  totp: {
    setupTitle: 'Set up two-step sign-in',
    setupHelp: 'Scan this with an authenticator app on your phone, or type the key into it. Then enter the 6-digit code it shows.',
    key: 'Key', enterTitle: 'Enter your two-step code', enterHelp: 'Open your authenticator app and type the 6-digit code.',
    code: '6-digit code', submit: 'Check code', wrong: 'That code is not right. Try the newest one from your app.', qrAlt: 'QR code for your authenticator app',
  },
  home: { title: 'Home', line: 'You are signed in. Your agents, leads and calls will appear here.' },
  langs: { 'en-IN': 'English', 'te-IN': 'Telugu', 'hi-IN': 'Hindi', 'ta-IN': 'Tamil', 'kn-IN': 'Kannada', 'ml-IN': 'Malayalam', 'mr-IN': 'Marathi', 'bn-IN': 'Bengali', 'gu-IN': 'Gujarati', 'pa-IN': 'Punjabi' },
  features: { campaigns: 'Campaigns', inbound: 'Inbound calls', ocr: 'Photos and papers', whatsapp: 'WhatsApp', sms: 'SMS', webhooks: 'Webhooks', self_improvement: 'Self-improvement', api_ingest: 'Lead API', automations: 'Automations', custom_actions: 'Custom actions', whatsapp_chat: 'WhatsApp chat' },
  common: { cancel: 'Cancel', loadMore: 'Show more', reasonShort: 'Write a reason of at least 5 characters.' },
  credits: {
    title: 'Credits', close: 'Close',
    bar: {
      label: 'Your credits', pageLabel: 'Credits and renewal', notStarted: 'Plan not started yet', month: (left: string, total: string) => `${left} of ${total} this month`, extra: (n: string) => `${n} extra`, owed: (n: string) => `${n} owed`,
      calls: (n: string) => `about ${n} calls`, minutes: (n: string) => `about ${n} minutes`, renews: (d: string) => `new credits on ${d}`, request: 'Request credits', change: 'Change my request', askWho: 'Ask an admin or supervisor to request more credits.',
      meter: (left: string, total: string, extra: string) => `${left} of ${total} monthly credits left, ${extra} extra credits`,
    },
    band: {
      request: 'Request extra credits', low: (n: string, days: number | null) => `${n} credits left.${days === null ? '' : days < 1 ? ' That is less than a day at your speed.' : ` That is about ${days} ${days === 1 ? 'day' : 'days'} at your speed.`}`,
      zero: 'Credits are used up. Campaigns that need credits are paused. People who call you are still answered.',
      asked: (n: string | null, at: string) => `${n === null ? `You asked to be contacted at ${at}.` : `You asked for ${n} credits at ${at}.`} We are on it.`,
      declined: (n: string | null, answer: string) => `${n === null ? 'Your request' : `Your request for ${n} credits`} was not approved: ${answer}`,
      granted: (n: string, resumed: boolean) => `${n} credits added.${resumed ? ' Paused campaigns are running again.' : ''}`,
      notStarted: 'Your plan has not started yet. You can set everything up and talk to your agent here.',
      pastDue: (month: string) => `Your ${month} invoice is open, so new monthly credits are waiting. Extra credits still work.`,
    },
    contact: { whatsapp: 'WhatsApp', phone: 'Phone', email: 'Email', message: (client: string, left: string) => `Hello, we need extra credits for ${client}. We have ${left} credits left.`, subject: (client: string) => `Extra credits for ${client}`, asked: (n: string) => `We asked for ${n} credits in the app.` },
    ask: {
      title: 'Request extra credits', changeTitle: 'Change my request', pack: (n: string, price: string) => `${n} credits · ${price}`, other: 'Another number', howMany: 'How many credits?', contactMe: 'Please contact me', note: 'Note',
      resume: 'Start my paused campaigns again', send: 'Send request', takeBack: 'Take back my request', needNumber: 'Write a whole number of credits, at least 1.',
    },
    page: {
      plan: 'Your plan', planLine: (name: string, price: string, renews: string | null) => `${name}. ${price} a month, ${renews ? `renews on ${renews}` : 'no renewal date yet'}.`, next: (name: string) => `From then: ${name}.`, perMonth: 'a month', none: 'Your plan has not started yet.',
      buys: (seconds: number, ocr: number, wa: number, sms: number, chat: number) => `One credit buys ${seconds} seconds of talking. A photo page is ${ocr} credits, a WhatsApp message ${wa}, an SMS ${sms}, a chat reply ${chat}.`,
      lines: (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`, agents: (n: number) => `${n} ${n === 1 ? 'agent' : 'agents'}`, people: (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`,
      used: 'Used this month', by: 'Show by', total: 'Total', usedEmpty: 'No credits used yet.', usedCaption: 'Credits used', what: 'What', credits: 'Credits', calls: 'Calls', minutes: 'Minutes',
      bys: { agent: 'Agent', campaign: 'Campaign', mission: 'Job', channel: 'Calls, photos and messages', day: 'Day' },
      every: 'Every credit', everyCaption: 'Every credit', kind: 'Kind', allKinds: 'All', from: 'From', to: 'To', when: 'When', bucket: { monthly: 'Monthly', extra: 'Extra' }, noHistory: 'No credits have moved yet.', csv: 'Export to CSV',
      kinds: { monthly_grant: 'Monthly credits', monthly_expire: 'Ended monthly credits', topup: 'Extra credits', adjustment: 'Adjustments', refund: 'Refunds', call: 'Calls', ocr: 'Photos', whatsapp: 'WhatsApp', sms: 'SMS', chat: 'Chat replies' },
      requests: 'Requests and answers', noRequest: 'No request in the last 7 days.', waiting: (n: string | null, at: string) => `${n === null ? 'You asked to be contacted' : `You asked for ${n} credits`} on ${at}. Waiting.`,
      answered: (n: string | null, at: string, reply: string) => `${n === null ? 'Your request' : `Your request for ${n} credits`} on ${at} was not approved: ${reply}`,
    },
  },
  viewing: { banner: (name: string, until: string) => `Viewing ${name} until ${until}. Nothing can be changed.`, stop: 'Stop viewing', readOnly: 'Nothing can be changed while you are viewing as a client.' },
  notReady: { title: 'This page is not ready yet', line: 'It is on the way. Go back to Home meanwhile.' },
  account: { title: 'Account', signedInAs: 'Signed in as', close: 'Close', signOut: 'Sign out', look: 'Appearance', looks: { light: 'Light', dark: 'Dark', device: 'Same as this device' } },
  errors: {
    network: 'We could not reach the server. Check your connection and try again.',
    generic: 'Something did not work. Try again in a moment. If it keeps happening, tell us what you were doing.',
    retry: 'Try again', loading: 'Loading', noAccess: 'You do not have access to this page.',
  },
  table: { empty: 'Nothing here yet.' },
} as const;

export const t = en;
