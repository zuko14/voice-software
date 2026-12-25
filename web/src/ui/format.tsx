const IN = 'en-IN'; // lakh and crore digit groups: 1,25,000

/** Whole paise to rupees: ₹1,25,000 or ₹1,250.50, a loss as −₹3,140. Money a client pays is always whole paise (rule 19). */
export function formatMoney(paise: number): string {
  const rupees = paise / 100;
  return (paise < 0 ? '−₹' : '₹') + Math.abs(rupees).toLocaleString(IN, { minimumFractionDigits: paise % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 });
}

/** +919876543210 to "+91 98765 43210"; masked keeps only the last four digits. Other countries are shown as given. */
export function formatPhone(e164: string, masked = false): string {
  const m = /^\+91(\d{5})(\d{5})$/.exec(e164);
  if (!m) return masked ? e164.replace(/\d(?=\d{4})/g, '•') : e164;
  return masked ? `+91 ••••• •${m[2]!.slice(1)}` : `+91 ${m[1]} ${m[2]}`;
}

/** "today 4:20 pm", "yesterday 9:05 am", otherwise "12 Dec, 4:20 pm", in the viewer's own time zone. */
export function formatWhen(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const time = formatTime(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `yesterday ${time}`;
  return `${d.toLocaleDateString(IN, { day: 'numeric', month: 'short' })}, ${time}`;
}

/** Credits are whole numbers with Indian digit groups, never with a ₹ (08 section 8). `Credits` says the word once; use `formatCredits` for the other numbers of a group. */
export const formatCredits = (n: number): string => n.toLocaleString(IN);
export const Credits = ({ n }: { n: number }) => <span className="nums">{formatCredits(n)} {n === 1 ? 'credit' : 'credits'}</span>;

/** "4:20 pm" in the viewer's time zone. */
export const formatTime = (iso: string): string => new Date(iso).toLocaleTimeString(IN, { hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?([ap]m)/i, ' $1').toLowerCase();

/** "2027-01-01" to "1 Jan". */
export const formatDay = (day: string): string => new Date(`${day}T00:00:00`).toLocaleDateString(IN, { day: 'numeric', month: 'short' });

export const Money = (p: { paise: number }) => <span className="nums">{formatMoney(p.paise)}</span>;
export const Phone = (p: { e164: string; masked?: boolean }) => <span className="nums">{formatPhone(p.e164, p.masked)}</span>;
export const When = (p: { at: string }) => <time dateTime={p.at}>{formatWhen(p.at)}</time>;
