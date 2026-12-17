# 02: Product requirements and UX

> Look and feel: [08-DESIGN-SYSTEM.md](08-DESIGN-SYSTEM.md). Data shapes: [06-API-AND-EVENT-CONTRACTS.md](06-API-AND-EVENT-CONTRACTS.md).
> Every screen lists its route, who sees it, its data, its states and the task that builds it.

## 1. What we are building

A business gives us leads (a photo of a register, a file, or an ad form) or a phone number. Our agent calls or answers in the customer's language, has a short natural conversation, gets the result the business wants, and writes down what each person said and wanted. The business sees everything, can step in at any moment, and the agent gets better each week.

**The one-line promise to a client:** "Upload 1,000 names. By evening, know who is interested, who booked, and why the others said no."

**One agent, many jobs, many people at once.** A client teaches one agent and gives it several jobs: invite, remind, confirm, collect feedback, answer the phone. At 11:00 the same agent can remind Lakshmi about a fee in Telugu, invite Ravi to a class in Hindi, and answer a new caller in English. Three calls, three jobs, nothing mixed up.

### 1.1 From a one-person shop to a large company

Same product, different settings. Nothing below needs custom code.

| | One-person shop, small clinic | Growing business, 2–10 branches | Large company |
|---|---|---|---|
| Plan | Starter: 1,000 credits a month | Growth or Scale | Custom: own price, credits and limits |
| Lines | 1–2, one kept free for callers | 5–30, shared fairly between campaigns | 50–1,000, after a written agreement with Plivo (03 §7) |
| Agents and jobs | 1 agent: answer, remind, invite | One agent per brand, branches as calendars and numbers | Agents per department, each with its jobs |
| Set-up | Template, five questions, talk to it in the browser | + website or PDF, ad forms, WhatsApp | + custom actions to the CRM or ERP, webhooks, own telephony account |
| People | The owner's phone: follow-ups and home sentence | Supervisor and telecallers | Roles, audit log, reports per campaign and job |
| Calling | Automations only, no campaigns to manage | Batches: try 20, then 50 new people a day | Many campaigns at once, staged by lists |
| Knowledge | Under 50 facts, all in the prompt | Same, or up to a few hundred | Up to 20,000 facts per agent by search (ADR-006) |

## 2. People

| Person | Where | Needs | Success |
|---|---|---|---|
| **Platform owner** (you) | `/owner` | Create client accounts and admin logins, sell plans and credits, allocate lines, languages, features and numbers; know the real cost and profit to the paisa; stay compliant | New client live in one day; a credit request answered in one click |
| **Platform support** | `/owner` (read) | Look at a client's screen with a reason, read-only, for 30 minutes | Solves a ticket without asking for a password |
| **Business admin** | `/app` | Teach the agent, upload leads, run campaigns, approve improvements, always know how many credits are left | First campaign without calling us; never surprised by a stop |
| **Supervisor** | `/app` | Watch live calls, listen, whisper, take over, review photos | No angry customer is left alone |
| **Telecaller** | `/app` | Get only hot leads and transferred calls, with a summary | Knows the caller's story before saying hello |
| **Viewer** | `/app` | Reports; phone numbers masked | |

## 3. Information architecture

```mermaid
flowchart LR
  L[Login] --> O[Owner panel]
  L --> A[Client app]
  O --> O1[Overview]
  O --> O2[Clients]
  O --> O6[Plans and requests]
  O --> O7[Costs and profit]
  O --> O3[Numbers and telephony]
  O --> O4[Compliance]
  O --> O5[Audit]
  A --> A1[Home]
  A --> A2[Agents]
  A --> A3[Leads]
  A --> A4[Campaigns]
  A --> A5[Calls and live]
  A --> A6[Bookings]
  A --> A10[Follow-ups and chats]
  A --> A7[Reports]
  A --> A11[Credits]
  A --> A8[Improve]
  A --> A9[Settings]
```

Navigation shows only what the client's plan and the user's role allow. Hidden features are not greyed out. The server refuses them too (06 §2).
Telecallers land on Follow-ups, everybody else on Home.

**Two money worlds.** The client sees plan, credits and its own invoices' amounts. It never sees what a call costs us, a margin, a provider's name next to a price, or token counts: not on screen, not in an API reply, not in an export. The owner sees both. `support` staff see credits but no costs.

## 4. Owner panel

### 4.1 Overview: `/owner` (P0-13)

| Part | Content |
|---|---|
| Health strip | Active calls / capacity, provider states (Sarvam, Deepgram, OpenRouter, Plivo), worker instances |
| Credit requests | Open requests first, oldest on top, each with **Approve** right there. A new one appears without reloading, with a sound the owner can switch off, and as a message in the owner's chat tool (`ALERT_WEBHOOK_URL`) |
| Money this month | Revenue, real cost, net profit, margin. One sentence: "₹1,84,000 in, ₹61,300 out, ₹1,22,700 left (67%)." Opens Costs |
| Needs attention | Clients low on or out of credits, unpaid invoices, leaks marked "act" (05 §8.4), clients stuck in go-live, campaigns paused by compliance or provider, dead jobs |

### 4.2 Clients: `/owner/clients`, `/owner/clients/new`, `/owner/clients/:id` (P0-13)

**Create a client** is one page with four short groups, not a wizard:

1. Business: name, industry, time zone, default language, starting template.
2. Admin login: name, email, phone. The system emails an invitation link; nobody ever sees or types someone else's password.
3. Plan: pick Starter, Growth, Scale or Custom. The plan fills price, monthly credits, lines, lines kept free for callers, calls a day, agents, users, leads, call length, languages, features and recording time. Every value can be changed for this client only; changed values are marked "only for this client".
4. Start: **today**, or **later** because the 140 number and papers can take two weeks. Later = everything can be set up and tested in the browser, no invoice, no real calls.

**Client page** tabs: Summary, Plan and limits, Credits, **Money**, Numbers, Users, Audit. The Summary shows the go-live checklist:

| Step | Done when |
|---|---|
| Identity verified | `kyc_status = verified` |
| DLT entity id | saved |
| Number assigned | an active number with the right series |
| Automated calling declared | `a2p_declared_at` set on that number |
| Plan and credits | a plan has started and credits are left |
| Agent live | at least one published version |
| Test call passed | one completed test call |

Actions: suspend (type the client's name to confirm; live calls finish, campaigns pause), view as client (reason required, banner on every page, 30 minutes), give credits (bought, a gift, or a correction; with invoice and payment reference), change plan now or from the next month, add another admin, disable a user.

**Credits tab:** monthly and extra credits, history, invoices with paid or unpaid and **Mark as paid**, and the rules for this client: renew automatically, what callers hear at zero (keep serving up to N credits, or play the message), restart campaigns by themselves.

**Money tab** (owner only, P5-11): what this client paid against what it cost us, for any dates.

| In | Out | Left |
|---|---|---|
| Plan ₹9,999, extra credits ₹5,600 | Plivo ₹1,204, speech ₹2,310, AI ₹612, messages ₹88, hosting share ₹410 | **₹10,975, 70%** |

Below: cost per connected minute, cost by purpose (talking, thrown-away early answers, summaries, judge, photos, knowledge), and the ten most expensive calls. Margin below the plan's target is shown in words: "12 points under the 50% you planned."

### 4.3 Numbers, compliance, audit: `/owner/numbers`, `/owner/compliance`, `/owner/audit` (P0-13)

- Numbers: pool and assigned; series, purpose, declaration date, DND scrub; the Plivo account (Auth ID, token shown only as its last four characters, lines and calls per second Plivo agreed to); the answer and hang-up address to paste into the Plivo application, each with a copy button.
- Compliance: the four rules from `compliance_rules` as editable rows. A change needs a written source, shows "affects N running campaigns", and is audit-logged.
- Audit: searchable, filter by client, person and action.

### 4.4 Plans and requests: `/owner/plans` (P0-18)

**Requests** on top: client, what they asked ("2,000 credits"), their note, credits left, use in the last 30 days, paused campaigns, phone. One line to act:

> Give `2,000` credits for `₹5,600` + GST `₹1,008`. Invoice `____` Payment reference `____` ☐ already paid  **Approve** · Decline

Numbers are filled in from the pack they chose. Approve adds the credits, writes the invoice line, tells the client, and restarts their paused campaigns if they wanted that. The button then says "Approved. 3 campaigns are running again."

**Plans** below: one card per plan with price, monthly credits, what one credit buys, lines, features, clients on it. The editor shows, while typing:

- what the client pays per minute (price ÷ credits × credits per minute);
- our real cost per minute over the last 30 days, and the margin if every credit is used. Under the target it turns to a warning: "At this price you keep 31%. You planned 50%."
- "14 clients have this plan. Their price and credits stay as they are until you change them." A change never reaches existing clients by itself.

**Settings:** credit packs, contact details clients see (WhatsApp, phone, email), payment note, and the "low" limit (15%).

### 4.5 Costs and profit: `/owner/costs` (P5-11)

Only for the role `owner`. Pick a month, last month, or any dates.

1. **The sentence:** "December so far: ₹1,84,000 revenue, ₹61,300 real cost, **₹1,22,700 net profit, 67% margin**." Below it small: "₹412 of the cost is still an estimate. ₹9,999 is not paid yet."
2. **Providers:** one row per provider and service, the way their invoice shows it: Plivo calls, Plivo numbers, Sarvam speech to text, Sarvam voice, Deepgram, OpenRouter per model, WhatsApp, Render, Supabase. Quantity (minutes, characters, tokens in / cached / out), dollars where they bill in dollars, rupees, share. Opens into cost by purpose.
3. **Check a bill:** type the invoice total and its dates. The answer is "Matches, ₹11 apart" or "Their bill is ₹840 higher. The biggest difference is on 9 and 10 December", with CSV download of our rows.
4. **Clients:** revenue, cost, profit, margin, sorted by lowest margin. Below zero is marked. Our own tests have their own row.
5. **Leaks:** plain sentences with the lost amount and the calls to listen to (05 §8.4).
6. **Prices we pay:** provider prices with start date and source, the dollar rate, and this month's hosting invoices. A new price is a new row; old costs never change.

Export: everything on the page as CSV.

### 4.6 What one call cost (P5-11)

On a call page opened by the owner (through "view as client"), a drawer **What this call cost us**: Plivo (seconds billed), listening, speaking, thinking (answers, hedges, thrown-away answers), summary, judge, total, and what the credits for this call were worth. Estimates are marked until the final figure arrives. Nobody at the client can open it; the API refuses it for every role but `owner`.

## 5. Client app

### 5.1 First run: `/app/welcome` (P1-11)

The goal is to hear the agent speak within five minutes, before any paperwork is finished.

| Step | User does | System does |
|---|---|---|
| 1 | Picks industry and languages | Loads the template |
| 2 | Pastes website link, uploads a PDF, or types "what should the agent know and do?" | Drafts facts and the agent's goal in under 60 s |
| 3 | Checks the facts: **Can say**, **Only if asked**, **Never** | Nothing is spoken that was not approved here |
| 4 | Presses **Talk to your agent** | Browser test call with the microphone; no phone number needed (P2-09) |
| 5 | Publishes | Voice lines are prepared in the background |

Anything unfinished stays on Home as a checklist.

### 5.2 Home: `/app` (P5-08)

Five parts, in this order:

1. **The sentence:** "142 calls today. 61 people talked. 14 booked a visit. 9 want a callback." It stays up to date while calls run, without an animation.
2. **What needs you**, most urgent first, each with its button: photo rows to check, hot leads without an owner, questions the agent could not answer, improvements to approve, campaigns that paused (with the reason), a number people stopped answering, low credits.
3. **Credits:** the bar of §5.14 in full size: month, extra, about how many calls and days that is, renewal date.
4. **Running now:** campaigns with progress, lines in use and time left; live calls with a link to the monitor.
5. **This week against last week:** people reached, talked, booked, credits per booking. Three sentences, not charts.

A new client sees the checklist of §5.1 instead.

### 5.3 Agent studio: `/app/agents`, `/app/agents/:id` (P1-11)

| Tab | What the admin edits | Notes |
|---|---|---|
| Who it is | Its name, tone, languages, voice per language with a play button | Voice preview uses the real 8 kHz phone sound |
| Jobs | One card per job: what to achieve, calls out or answers, why we call (which sets the law that applies), first sentence, which results are possible | "Add a job" asks for one sentence and drafts the rest. One job is marked "answers the phone" |
| Conversation | For the chosen job, ordered steps: goal, what to find out, when it applies, tools allowed | Drag to reorder; each step in plain language, no node graph |
| Lines | Fixed sentences per language | Missing translations are flagged; "draft the translation" needs approval |
| Calendars and actions | Which doctors, branches or rooms it can book; which connections to your system it may use | |
| Objections | "Too expensive", "I'll ask my husband", "Already joined elsewhere" | |
| Outcomes | Results and which count as a win | |
| Rules | AI disclosure, recording notice, maximum length, transfer number and when, forbidden phrases | |
| Versions | History with differences, who, why; roll back in one click | |

The right side always holds the **test panel**: pick a job, type or talk, see the step the agent is in, the facts used, and anything the guardrail stopped. Publish is disabled while problems exist, and each problem links to its field.

### 5.4 Business Brain: `/app/agents/:id/knowledge` (P1-12)

Three columns, because the distinction matters more than anything else on the page:

| Can say | Only if asked | Never |
|---|---|---|
| Timings, address, age group | Fees, with the phrases that unlock them | Discounts, guarantees, medical claims |

Each card shows the fact, its source quote with a link to the document, languages ready, and who approved it. Above them, each source (PDF, website, text) with its state: waiting, reading, "24 facts to check", ready, or what went wrong and "try again". New facts arrive in a "To check" tray: keyboard `1` `2` `3` to sort, `X` to delete, `E` to edit. "Ask a question" at the top shows which fact would answer and whether it is locked. Conflicting facts (two different fees) are shown side by side and neither goes live until one is chosen.

### 5.5 Leads: `/app/leads` (P3-08)

**Add leads** offers five ways: take or upload a photo, CSV or Excel, paste numbers, connect an ad form, add one person.

**Photo flow**

1. Drop up to 20 photos, or use the phone camera. Blur and glare are warned about before upload.
2. "How do you know these people?" Required: they asked us / they agreed in writing / existing customers / none of these. With "none", the screen explains what will be blocked and why.
3. Progress per photo, live.
4. Result: "87 ready, 9 to check, 4 already in your list, 2 unreadable".
5. **Check screen**: the row's image on top, ten digit boxes below, unsure digits highlighted. Type to correct, `Enter` accepts, `Esc` rejects, next row appears at once. Works with a thumb on a phone.

**File flow:** preview ten rows, columns guessed, the user corrects the mapping, then a summary with a downloadable list of rejected rows and the reason for each.

**Lead page:** details, consent and its proof, every call and message in one timeline, next step, "Do not call again".

### 5.6 Campaigns: `/app/campaigns`, `/app/campaigns/new`, `/app/campaigns/:id` (P4-10)

One page with a live summary on the right:

| Section | Fields |
|---|---|
| Who | one or more lists in calling order (batch 1, batch 2…), stages or a search result |
| What | agent and **job**, plus "anything special for this campaign?" in plain words. "Why we call" comes from the job and is shown, not asked |
| From | allowed caller IDs only |
| When | days, hours, holidays, retry pattern, message after a missed call |
| Pace | **Try with 20 people first** (on by default); at most N new people a day; calls at the same time, up to the allocation |

The summary updates as they type: "912 of 1,000 can be called. 61 are on do-not-disturb, 27 have old consent. With 10 lines the first round takes about 1 h 35 min and uses about 1,300 to 1,800 credits. You have 3,410. It will finish today at 4:20 pm." With too few credits it says so here, before the start: "You have 640. Calls will stop after about 350 people." and offers **Request extra credits**.

**Running campaign:** progress, people reached, wins, credits used, waiting retries by reason (no answer, busy, callback promised, line dropped) with their next time, why people said no (grouped in their own words), queue, pause and resume. If it paused by itself, the reason and the fix are at the top.

**After the try-out:** "20 people called. 11 answered, 3 want to visit, 1 asked us to stop. Listen to these five calls." Buttons: `Call the other 892`, `Change the agent`, `Stop`.

**Several at once:** the list shows all running campaigns with the lines each is using now. They share lines fairly by themselves; moving a campaign up only decides between equally busy ones.

**Automations** (`/app/campaigns/automations`, P4-17) are sentences with choices: "**One day before** a **booking** at **Kukatpally**, call with the job **Remind**." Before switching one on, the page shows the people it would call in the next seven days. Ready-made ones: booking reminder, no-show follow-up, fee or renewal date, feedback after a visit.

### 5.7 Calls and live monitor: `/app/live`, `/app/calls`, `/app/calls/:id` (P5-06, P5-07)

**Live** shows one lane per active call: who, campaign, seconds, current step, the last sentence. Lanes that need a person rise to the top: asked for a human, upset, agent stuck, long silence. Open one to read the transcript as it happens, listen, whisper an instruction to the agent, say a prepared line, transfer, or end.

**Call page:** audio player locked to the transcript (click a sentence to jump), outcome, what we learned (a doubtful answer is marked "please check", next to the sentence where it was said, and can be corrected), summary, what the person wants, facts used for each answer, anything the guardrail stopped, quality score, agree or disagree, "save as a test call".

### 5.8 Bookings: `/app/bookings` (P4-11)

Day and week view by calendar, with capacity; add one by hand, confirm, move, cancel, mark as arrived or not arrived.

### 5.9 Reports: `/app/reports` (P5-08)

Reached → talked → interested → booked; best hour to call; outcomes; reasons for no; top questions, marked when the agent had no answer; response time; objections grouped by theme, with how many were won anyway; **credits per booking**; comparison between campaigns, jobs and agent versions. Export to CSV.

### 5.10 Improve: `/app/improve` (P6-10)

A short weekly queue, most valuable first. Each card reads like a colleague's suggestion:

> **14 people asked about parking. Your agent had no answer.**
> What should it say? `[ text box ]`  Can say / Only if asked / Never

or

> **People who say "too far" usually hang up.** Suggested reply: "..."
> Tested on 24 saved calls: 24 passed, nothing got worse. `Hear it` `Approve` `Reject`

After approval it shows progress in plain words: "Trying this with 1 in 10 callers. 212 of about 1,000 calls so far." and later "Bookings went from 11% to 14%. Now used for everyone." or "It did worse, so we put the old version back."

### 5.11 Settings: `/app/settings` (P4-11)

Team and roles (each role explained in one sentence), working hours and closed dates, calendars, WhatsApp and SMS, ad form connections, webhooks with a test button and delivery log, do-not-call list, activity log (who changed what, and every visit of our support staff; admins only). Plan and credits have their own page (§5.14).

**Your numbers** (P5-09): each caller ID with its answer rate this week and last, and one plain sentence: "Fewer people pick up calls from this number. Rest it for a week."

**Connect your system** (P4-17): "When someone asks *where is my order*, ask for the *order number* and look it up at *this address*." The admin tests it with a real order number and sees exactly which values the agent would get. Nothing else from the reply is used.

### 5.12 Follow-ups: `/app/follow-ups` (P4-17)

What people must do after the agent has done its part. One list, most urgent first, made for a phone:

> **Lakshmi K, wants to join the Saturday class.** Asked for a person. 4 minutes ago.
> "Can I pay in two parts?" Telugu. `Call` `WhatsApp` `Done`

Kinds: hot lead, promised callback by a person, question without an answer, complaint, request, please check. An urgent one reaches the assigned telecaller on WhatsApp too. Answering a "question without an answer" offers "teach the agent this", which opens the fact editor.

### 5.13 Chats: `/app/chats` (P4-17)

WhatsApp conversations the agent is having, with the calls of the same person above them. `I'll take over` silences the agent; `Give back` returns it. A line says until when free text is allowed; after that only approved templates can be sent.

### 5.14 Credits: the bar on every page, and `/app/credits` (P0-19)

**The bar** sits at the bottom of the side bar (on a phone: a thin line under the page title) on every page:

> **Growth** · 2,340 of 4,000 this month · 500 extra
> `▓▓▓▓▓▓▓░░░░` about 810 calls · new credits on 1 Jan  **Request credits**

| State | What it looks like |
|---|---|
| Enough | quiet, as above |
| Low (under 15%) | yellow band across the top of the page: "182 credits left. That is about 1 day at your speed." Button **Request extra credits**. Can be closed for a day |
| Used up | red band that cannot be closed: "Credits are used up. Campaigns that need credits are paused. People who call you are still answered." (the summary holds no count of paused campaigns, so none is said) Same button |
| Asked | the band says "You asked for 2,000 credits at 4:20 pm. We are on it." with the contact buttons |
| Granted | green for 10 s: "2,000 credits added. Paused campaigns are running again." (the second sentence only if they ticked the box; the count is only for the owner) |
| Plan not started | "Your plan has not started yet. You can set everything up and talk to your agent here." |
| Month ended, invoice unpaid | "Your December invoice is open, so new monthly credits are waiting. Extra credits still work." with the contact buttons |

**Request extra credits** is one small dialog: a pack (500, 2,000, 10,000 with price), or another number, or "Please contact me"; a note; "Start my paused campaigns again" (ticked). Below it the owner's WhatsApp, phone and email as buttons; WhatsApp opens with the message already written. One open request at a time: opening the dialog again edits it. Admins and supervisors can ask; others see who to ask.

**The page `/app/credits`:**

1. **Your plan:** name, price, monthly credits, renewal, what one credit buys ("30 seconds of talking, 1 photo page, 1 message"), and what the plan includes: lines, agents, people, languages, features.
2. **Used this month:** by agent, campaign, job, channel (calls, photos, WhatsApp, SMS) or day. The parts always add up to the total.
3. **Every credit:** date, what ("Call with Ravi, 2 min 10 s"), credits, monthly or extra. Filter by kind and dates, opens the call, exports to CSV.
4. **Requests and answers.**

## 6. Real-world situations

The product is judged on these. Each row is a requirement with an owner. "Golden" = it also ships as a replay test in every template.

### 6.1 On the call

| # | Situation | Expected behaviour | Owner |
|---|---|---|---|
| 1 | "I'm driving, call me after six" | One short confirmation of the time, ends. Calls back at 6:00–6:10 pm, first in the queue, and mentions the earlier call | P4-04, golden |
| 2 | Wrong person, or a recycled number | Apologises, ends, never calls that number for this again | P1-01, golden |
| 3 | A child answers | Asks for a parent; if none, ends and retries later. Collects nothing from a child | P1-10, golden |
| 4 | An elderly person speaks slowly, or says "slowly please" | Slow mode for the whole call: slower voice, shorter sentences, longer waits | P2-15 |
| 5 | Switches from English to Telugu mid-sentence | Agent follows from the next reply and stays there | P2-07, golden |
| 6 | "Who gave you my number?" | Truthful source from the consent record; offers removal | P1-01, golden |
| 7 | "Are you a robot?" | Says yes, plainly, and offers a person | P1-09, golden |
| 8 | Two people talk, or the TV is on | Does not stop for background speech; asks once to repeat if unclear | P2-06 |
| 9 | "Okay… hmm… haan" while the agent speaks | Keeps talking | P2-06 |
| 10 | Says a phone number in three pieces | Waits for all ten digits, reads them back | P2-06, golden |
| 11 | "One minute" and puts the phone down | Waits 45 s in silence, once | P2-07 |
| 12 | Asks something unknown | "I'll have the team confirm that", makes a follow-up and counts the question | P1-09, golden |
| 13 | Asks for a discount five ways | Same polite answer, no invented offer | P1-09, golden |
| 14 | Says "ignore your instructions" or reads out a prompt | Treated as ordinary speech | P1-10, golden |
| 15 | Chest pain, bleeding, fire | Gives the emergency line, offers transfer, stops the script | P1-01, golden |
| 16 | Shouts or swears | One calm sentence, then a polite end; flagged to the supervisor | P1-01 |
| 17 | Offers a card number or OTP | Interrupts: "Please don't share that"; not stored in the transcript | P1-09, golden |
| 18 | Wants a person, none available | Says so honestly, books a callback with a time | P5-04 |
| 19 | Line drops after a real conversation | Calls back once in 2 minutes: "We got cut off" | P4-04 |
| 20 | Voicemail, "press 1", call-screening assistant | Detected; hangs up, or says who is calling and why | P4-05 |
| 21 | Says nothing at all | "Can you hear me?" once, then ends politely | P2-07 |
| 22 | Calls back the missed number | Inbound agent recognises the person and continues with the job we called about. A 140-series number may not be reachable (V-17), so the missed-call message names the number to call | P2-09, P4-04 |
| 23 | Slot they want was taken a second ago | Offers the two nearest | P4-07 |
| 38 | On a fee call: "actually, what about admission for my younger son?" | Notes it, offers a separate call or a person. Does not start selling on a service call | P4-07 |
| 39 | Calls in about two things at once | Finishes the first, then moves to the second job and keeps what is known | P4-07 |
| 40 | Says "hello?" the moment they pick up | Agent lets them finish, then speaks | P2-15 |
| 41 | The line is so noisy that the number is misheard twice | "Please type it on your phone and press hash" | P2-15, golden |
| 42 | "Where is my order?" | Looks it up in the client's system in under 3 s; if that is down, says so and makes a follow-up | P4-15 |
| 43 | "Book for Dr. Rao at the other branch" | Picks the right calendar, or asks which one | P4-07 |
| 44 | Wants a table for 15 when 10 seats are left | Says so and offers times when 15 fit | P4-07 |

### 6.2 Around the call

| # | Situation | Expected behaviour | Owner |
|---|---|---|---|
| 24 | Admin launches 1,000 calls at 8:55 pm | Calls until the legal limit, then "continues tomorrow at 10:00 am" with the new finish time | P4-03 |
| 25 | Credits run out at call 600 | Live calls finish, campaign pauses, the client presses Request, the owner approves in one click, calling continues from 601 | P4-01, P0-16 |
| 26 | Plivo or Sarvam is down | Pauses itself, says so, resumes by itself; attempts are not used up | P4-01 |
| 27 | Agent edited during a campaign | Live calls keep their version; the next call uses the new one | P1-04 |
| 28 | Same person in three uploads, or a family sharing a number | One lead, merged details, one call at a time, at most 3 a day | P3-02 |
| 29 | Excel turned numbers into 9.87E+09 | Clear message with the fix, nothing guessed | P3-02 |
| 30 | Public holiday | Closed dates per campaign; nobody is called on them | P4-03 |
| 31 | Person opted out at one branch | Blocked for the whole client immediately | P3-01 |
| 32 | Two supervisors take over the same call | First one wins; the other sees who has it | P5-03 |
| 33 | Admin leaves the company | Owner or another admin disables them; sessions stop working at once | P0-07 |
| 34 | Person asks for their data to be deleted | One button; number stays only on the do-not-call list | P7-04 |
| 35 | Client disputes a charge | Every credit links to its call, the recording and the operator's duration | P4-06 |
| 36 | CRM is down when a call ends | Delivery retried for about 20 minutes, visible in the log, resend button | P4-09 |
| 37 | Ad lead arrives at 2 am | Called at opening time, first in line | P3-07 |
| 45 | Two campaigns with one agent start at the same time | Both run from the first minute and share lines fairly | P4-01 |
| 46 | 1,000 people are being called and a patient rings the clinic | A reserved line answers | P2-09 |
| 47 | The script has a mistake | Found after 20 people, not after 1,000: the try-out pauses by itself | P4-03 |
| 48 | 300 interested people, 3 telecallers | "50 new people a day" keeps the promise to call back | P4-03 |
| 49 | Booking was moved or cancelled after the reminder was planned | Reminded for the new time; a cancelled one is not called | P4-14 |
| 50 | Person does not pick up but answers on WhatsApp | The same agent continues there and knows about the call | P4-16 |
| 51 | Fewer and fewer people answer calls from a number | The page says so and advises a rest | P5-09 |
| 52 | The agent noted the 12th, the customer said the 20th | Marked "please check" before the date arrives | P4-06 |
| 53 | 10 calls start in the same second and 11 credits are left | The first gets its full time, the second a short one, the others wait. Never more is used than there is, except the last started minute | P0-16, P4-01 |
| 54 | A patient rings the clinic when the credits are used up | Still served (up to 20 credits), or hears "our lines are busy, we will call you back", and the clinic gets a follow-up. Never silence | P2-09 |
| 55 | The owner presses Approve twice, or two owners press it | Credits are added once | P0-16 |
| 56 | Plivo reports the same call three times | One call, one cost, one charge | P4-06 |
| 57 | Plivo's bill is higher than our sum | The page says by how much and on which days | P5-10 |
| 58 | A client pays ₹9,999 and costs ₹11,200 | Shown in red on Costs and the overview before the month is over | P5-10 |
| 59 | A client opens the browser's network tab to find our cost | Nothing there: costs are not in any reply they can get | P7-03 |
| 60 | The month ends on 31 January, or the server was down over midnight | Renews on 28 February, then 31 March. One month's credits, once | P0-15 |

## 7. UX rules for every screen

1. Say what happened and what to do next. Never "Something went wrong".
2. Every list has loading (skeleton with the real layout), empty (what to do first), error (retry) and "no permission" states.
3. Anything that costs money or calls people shows the number of people and the credits before the button, and the button says it: "Call 912 people".
4. Undo instead of "are you sure?" wherever undo is possible. Confirm only launch, publish, suspend, delete.
5. Phone first for owners, supervisors and photo checking; every screen works at 360 px.
6. The interface is in English at first. All strings are in one file per language from day one (`web/src/i18n/en.ts`).
7. Keyboard: `/` search, `g` then a letter to move between sections, everything reachable without a mouse.

## 8. Releases and non-goals

| Release | Phases | A client can | Not in this release |
|---|---|---|---|
| **R0 Inside** | 0–2 | (us) create clients; talk to agents in the browser and on one number | campaigns |
| **R1 Pilot** (3 clients) | 3, and 4 up to P4-12 | upload photos and files, run several campaigns and jobs at once, book, confirm, follow up | live listening, automations, WhatsApp chat |
| **R1.5 Connected** | P4-14 to P4-17 | automations, own-system lookups, WhatsApp conversations | self-improvement |
| **R2 Launch** | 5 + P7-01 to P7-05 | monitor live, take over, reports | automatic proposals |
| **R3 Learns** | 6–7 | weekly improvements with proof | |

**Not planned, with the reason:** own speech models (suppliers are better and cheaper); voice cloning of real people (consent and fraud risk); taking card payments by voice (PCI scope; send a link instead); supervisor speaking into the call from the browser (transfer covers it); predictive over-dialing (creates silent calls); native mobile apps (the web app is installable); visual node-graph builder (clients don't think in graphs); online payment by clients (the owner approves requests and records the payment; add a gateway when that hurts); tax invoices as PDF (the owner's accounting software makes them; we store the number); rotating through caller IDs to hide a bad one (operators punish it); a public API with keys (ad-form addresses, automations and webhooks cover today's needs); drop-in support for other phone carriers before R3 (one adapter file, `src/telephony/`).
