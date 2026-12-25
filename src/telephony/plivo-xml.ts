const XML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => XML_ESCAPE[ch]!);
}

export const HANGUP_XML = '<Response><Hangup/></Response>';

/** Plivo XML that connects the call to our bidirectional 8 kHz L16 WebSocket stream (06 §5.2). */
export function streamXml(o: { wss: string; statusUrl: string; resumeUrl?: string }): string {
  // Plivo goes on to the next element only when the socket is gone. If our process died, the caller is still there: /resume finds them another one.
  const next = o.resumeUrl ? `<Redirect method="POST">${esc(o.resumeUrl)}</Redirect>` : '<Hangup/>';
  return `<Response><Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=8000" statusCallbackUrl="${esc(o.statusUrl)}">${esc(o.wss)}</Stream>${next}</Response>`;
}

/** Plivo XML that hands the call over to a human number after a REST transfer (06 §5.2). */
export function dialXml(o: { to: string; callerId: string; actionUrl: string; timeoutSec: number; limitSec: number }): string {
  return `<Response><Dial callerId="${esc(o.callerId)}" timeout="${o.timeoutSec}" timeLimit="${o.limitSec}" action="${esc(o.actionUrl)}" method="POST"><Number>${esc(o.to)}</Number></Dial></Response>`;
}
