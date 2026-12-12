// Outbound call: Exotel rings the parent, then runs our App Bazaar flow (Voicebot applet -> our /media websocket).
export async function placeCall(phone, statusCallbackUrl) {
  const { EXOTEL_SID: sid, EXOTEL_API_KEY: key, EXOTEL_API_TOKEN: token, EXOTEL_CALLER_ID: callerId, EXOTEL_APP_ID: appId } = process.env;
  if (!sid || !key || !token || !callerId || !appId) throw new Error('Exotel is not configured (EXOTEL_* env vars missing)');
  const host = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
  const body = new URLSearchParams({
    From: phone,
    CallerId: callerId,
    Url: `http://my.exotel.com/${sid}/exoml/start_voice/${appId}`,
    CallType: 'trans',
    TimeLimit: '330', // hard cap in seconds, backs up the 5-minute in-app limit
    TimeOut: '30', // ring time
    StatusCallback: statusCallbackUrl,
  });
  const res = await fetch(`https://${host}/v1/Accounts/${sid}/Calls/connect.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${key}:${token}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  if (!res.ok || !json?.Call?.Sid) throw new Error(`exotel ${res.status}: ${json?.RestException?.Message ?? text.slice(0, 200)}`);
  return json.Call.Sid;
}

// Exotel terminal statuses -> our status/outcome when the AI never got to talk.
export const EXOTEL_STATUS = { completed: 'completed', failed: 'failed', busy: 'busy', 'no-answer': 'no_answer', canceled: 'failed' };
