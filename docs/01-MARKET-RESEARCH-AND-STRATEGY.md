# 01: Market research and strategy

> Researched 11–12 December 2026. Prices and rules change: re-check any number here before quoting it to a client.
> **Source quality** is marked: `P` = primary (regulator, vendor's own page or docs), `S` = secondary (blog, reseller, comparison site), `E` = our estimate.

## 1. The short version

1. **Nobody sells "voice AI" to a Telugu-speaking business owner well.** Developer platforms (Vapi, Retell, Bolna) expect engineers. Enterprise vendors (Gnani, SquadStack) expect a procurement team. Outpero is the closest direct competitor and is strong in Telugu.
2. **Price is not a moat.** Sarvam sells a whole agent at ₹3–3.50 per minute. We will not win on cost per minute; we win on *results per rupee* and on zero technical work for the client.
3. **Compliance became a product feature in 2026.** TRAI now requires automated calls to be declared, from the right number series. Most small tools ignore this and their clients get numbers barred. Our dialer refuses illegal calls in the database itself.
4. **"No competitor self-improves" is false.** Retell, Coval, Cekura and others sell QA and simulation loops. What we did not find is a closed loop for a non-technical Indian business owner, with facts that the engine is *unable* to invent. Sell that, honestly.

## 2. Competitor teardown

### 2.1 India

| Company | Strengths | Published price | Gaps we can use | Src |
|---|---|---|---|---|
| **Outpero** | Telugu first, 7 Indian languages, calls a new lead in under 30 s, inbound + bulk, done-for-you setup | ₹5 / ₹6.8 per min on the home page; ₹1,899 per 30 days + from ₹3/min on industry pages; one-off builds ₹29,999–39,999 | Pricing differs from page to page. We found no public mention of photo-of-register import, a regression gate, or TRAI gating | [P](https://outpero.com/) [P](https://outpero.com/telugu-ai-voice-agents) [P](https://outpero.com/deploy) |
| **Bolna** | Self-serve builder, large volume (claims 500k calls a day), many providers | from $0.06/min (≈ ₹5.5) + telephony; platform fee $0.02/min; enterprise reported at ₹1.75–2 | Built for developers; the client wires up leads, retries and compliance | [P](https://www.bolna.ai/pricing) [S](https://inc42.com/features/the-unit-economics-of-indias-voice-ai-boom/) |
| **Sarvam voice agents** | Own STT, TTS and LLM for Indian languages; best unit cost | ₹3.50 pay-as-you-go, ₹3.25 Pro (₹9,999/month), ₹3.15 Growth, ₹3.00 Business; telephony and GST extra | It is our supplier and a competitor. It sells the engine, not the workflow around it | [P](https://docs.sarvam.ai/voice-agents/pricing) |
| **SquadStack** | Outcome-based pricing; AI + human telecallers | Fixed fee + success fee + setup | Enterprise sales cycle | [P](https://squadstack.ai/pricing) |
| **Gnani.ai** | Claims 40+ languages, voice-to-voice research model, banks as clients | Quote only | Too big for a dance academy or a clinic | [P](https://www.gnani.ai/technology/integrations) [S](https://analyticsindiamag.com/ai-features/exclusive-gnani-to-debut-inya-voiceos-indias-first-voice-to-voice-5-billion-foundational-model) |

### 2.2 Global

| Company | Strengths | Published price | Gaps in India | Src |
|---|---|---|---|---|
| **Vapi** | Most flexible developer platform | $0.05/min + every provider at cost (all-in ≈ $0.13–0.30); 10 lines included, then $10 per line | A user reports poor Hinglish; 3–8× Indian prices | [S](https://www.morphllm.com/best-ai-voice-agent-platforms) [P](https://vapi.ai/community/m/1437389028428353546) |
| **Retell** | Fast, clean builder; documented QA → simulation → improve loop | $0.07–0.31/min | Indian telephony and Telugu are do-it-yourself | [P](https://www.retellai.com/learn/how-to-improve-a-voice-agent-after-launch) [S](https://resources.rework.com/tools/ai-agents/vapi-vs-retell-vs-bland) |
| **Bland** | Own stack, claims ~400 ms | from $0.14/min, $299 / $499 tiers | Price, languages | [S](https://resources.rework.com/tools/ai-agents/vapi-vs-retell-vs-bland) |
| **ElevenLabs Agents** | Best voice quality | about $0.08/min beyond plan, LLM extra | Price; no Indian dialing or compliance | [S](https://www.morphllm.com/best-ai-voice-agent-platforms) |
| **Synthflow** | No-code, agency white-label | Sources disagree ($0.09/min vs about $30k/year) | Same | S |

Latency figures published by these vendors (400–800 ms) are marketing claims measured in different ways. Ours are defined in [05 §2.3](05-CORE-ALGORITHMS-AND-PIPELINES.md) and measured by a test.

## 3. Where we win

| # | Wedge | Why it is hard to copy quickly | Proof we must show |
|---|---|---|---|
| 1 | **Photo of a paper register → verified leads → calls** | Two independent readers, digit-level confidence, a 3-second human check | ≥ 99.5% correct digits among auto-accepted rows (P3-05) |
| 2 | **Compliance gate inside the database** | Every call path passes one SQL function; rules are data the owner can edit in a minute | Zero illegal dials in the 1,000-lead test (P4-12) |
| 3 | **Facts the agent cannot invent or leak** | Prices are absent from the prompt until asked; every number is checked before speech | Golden calls "never says fees unasked" pass 100% |
| 4 | **Improves itself, safely** | Engine can change wording but has no way to express a new fact or price; regression gate before every change | Before/after win-rate report per approved change |
| 5 | **Telugu-first, then Hindi, Tamil, English, mixed speech** | Native wording and lexicons per language, not translated prompts | Native-speaker sign-off per template (P7-08) |
| 6 | **Agency-ready from day one** | Owner panel sells plans and credits, allocates lines, languages and features per client, and shows the real profit of each | Create a client and hand over a login in under 3 minutes; answer a credit request in one click |
| 7 | **One agent, many jobs, at the same time** | Facts, voice and manners are taught once; each job has its own law, steps and results; lines are shared fairly | Three jobs, 900 people, one agent, at once, with nothing mixed up (P4-12) |
| 8 | **A mistake reaches 20 people, not 1,000** | Try-out is on by default and stops by itself | Pilot pauses in the SQL proof |
| 9 | **Nothing is lost after the call** | Follow-up list with owner and due time, WhatsApp on the same brain, automations | Time from "I want a person" to a person's call |

**Moat over time:** (a) per-industry templates with hundreds of golden calls; (b) labelled Telugu/Tenglish phone-call failures nobody else has; (c) numbers with a clean complaint record; (d) client lock-in through results history, not through contracts.

**What we do not claim:** "undetectable as AI", "under 500 ms always", "100% accuracy", "fully automatic learning with no human".

## 4. Who we sell to

Start with three: **education, clinics, real estate**. They have paper or ad leads, high value per conversion, and Telugu/Hindi callers. Each playbook is a template in `src/agents/templates/`. Every template has at least three jobs (missions): one that invites or confirms, one that reminds, one that answers the phone. Any other business starts from `general`.

| Vertical | Outbound job | Inbound job | Win | Tools | Must-handle moments |
|---|---|---|---|---|---|
| **Education / academies** (reference: Pace Creators) | Call enquiry register, invite to visit or demo class | Timings, batches, location | Visit booked | calendar, WhatsApp location | Fees only when asked; parent busy; child answers |
| **Clinics / hospitals** | Reminders, follow-up, recall | Book, move, cancel an appointment | Appointment kept | calendar | Emergencies go to a human at once; never give medical advice |
| **Restaurants / cafés** | Confirm large bookings, win back regulars | Table booking, hours, menu, parking | Table booked | calendar with capacity, SMS | Friday-night noise, party size, "is it veg?", allergies → human |
| **Real estate** | Qualify portal leads in 30 s | Project questions | Site visit | calendar, transfer to sales | Budget, loan status, broker vs buyer; no promised returns |
| **D2C / support** | COD confirmation, delivery issue | Order status, return request | Issue solved or ticket made | lookup_record, create_ticket | Angry customer; never ask for OTP or card |
| **Automotive** | Service due, test drive | Service booking, pick-up | Slot booked | calendar | Vehicle number spelled out |
| **Home services** | Quote follow-up, AMC renewal | Book a technician | Visit booked | calendar, SMS | Address capture → send a WhatsApp location request instead |
| **Collections** | Polite due reminder, promise to pay | Payment questions | Promise date | none that take money | 08:00–19:00 only, 2 attempts a day, never threaten, never tell a relative about the debt |
| **B2B SaaS** | Demo qualification | First-line questions | Meeting booked | calendar, transfer | Gatekeeper, decision-maker, English/Hinglish |

## 5. Regulation and telephony reality

This is an engineer's reading, not legal advice. Ask a telecom-compliance lawyer to confirm before the first paid campaign.

| Rule | Status on 12 Dec 2026 | What the product does | Src |
|---|---|---|---|
| Ordinary 10-digit numbers may not be used for promotional calls; promotions go from **140**-series, service and transactional from **1600** | In force | `phone_numbers.series` + `compliance_rules.allowed_series` | [P: TRAI PR 11/2025](https://trai.gov.in/sites/default/files/2025-02/PR_No.11of2025.pdf) |
| Automated and AI-voice calls must be **declared to the operator in advance** with the caller IDs; undeclared = spam | Third Amendment, 18 Sept 2026. Secondary sources give 60 days, so about 17 Nov 2026 | `a2p_declared_at` required per number | [P: PR 119/2026](https://www.trai.gov.in/sites/default/files/2026-09/PR_No119of2026.pdf) |
| 3 complaints in 10 days plus an AI spam flag can trigger action; first offence = outgoing calls barred 15 days, repeat = 1-year disconnection | In force | Immediate DNC, 5% opt-out auto-pause, per-number volume alerts | same |
| An enquiry allows contact for **7 days** only, with a verifiable record | In force | `inquiry_valid_days`, consent proof per lead | same |
| Termination charge on commercial calls (up to ₹0.05/min) | **Deferred** by the Fourth Amendment, 4 Nov 2026. Only this part was deferred | none needed now | [P: Regulation 09 of 2026](https://www.trai.gov.in/sites/default/files/2026-11/Regulation_TCCCPR_04112026.pdf) |
| Promotional calling hours 10:00–21:00 | Derived from default-off bands; some vendor pages say 9–9, we use the stricter | `compliance_rules` | S |
| 1601 series for retail, hospitals, food apps, travel | Being phased in from 27 Nov 2026; small clinics, schools and restaurants unclear (V-10) | `series` value exists already | S |
| Loan recovery calls only 08:00–19:00 | RBI circular, 12 Aug 2022 | separate `collections` purpose | S |
| DPDP Act: consent, erasure, breach notice; penalties up to ₹250 crore | Rules notified Nov 2025, most duties about May 2027 (V-11) | consent basis, `lead.erase`, retention limits | S |
| Saying "this is an AI" on the call | No explicit rule found | **On by default anyway**; the agent never denies it | none |

> [!IMPORTANT]
> The Pace Creators demo calls from an ordinary 10-digit number (the prototype still uses Exotel until P2-12). That is fine for testing with people who agreed. It is **not** a legal way to run promotional campaigns. Before the first real campaign each client needs: DLT Principal Entity registration, a 140-series number, the platform registered as their telemarketer, and the automated-calling declaration. The owner panel tracks these four steps per client.

**Telephony facts that limit the design**

| Fact | Effect |
|---|---|
| Plivo India starts an account with [2 new calls a second and 50 at the same time](https://www.plivo.com/docs/voice/concepts/account-limits) | 108 new calls a minute with our safety margin. 140 and 160 series are counted separately. More lines: Plivo Enterprise (V-03) |
| [₹0.38 a minute, 30-second pulse](https://www.plivo.com/voice/pricing/in/), in and out; audio streaming, recording and machine detection cost nothing extra | A 65-second call costs us 90 seconds, not 2 minutes. Our credit has the same 30 seconds |
| [Only India-registered businesses](https://www.plivo.com/docs/voice/concepts/india-calling); both ends of a call in India; the caller ID must be a number rented from Plivo | Each client needs company papers before real calls. No calls to or from other countries |
| [140 series](https://www.plivo.com/docs/voice/concepts/140-series-provisioning): DLT registration with Tata only, telemarketer registered in Mumbai or Karnataka, a no-objection letter per number, 5–10 working days. [160 series](https://www.plivo.com/docs/voice/concepts/160-series-provisioning): banks, insurers and similar only, 7–14 working days | Start the papers on the day a client signs. The plan's "start later" exists for this |
| Plivo says cold calling is prohibited, an enquiry is valid 7 days, and [proof of consent must be shown within 5 working days](https://www.plivo.com/docs/voice/concepts/ucc-management) | Same as our consent rules; the lead page exports the proof |
| Audio must stay in India; unclear whether that includes our audio server | V-21, a go/no-go test call before anything is built on it (03 §4) |

## 6. Unit economics

Cost build-up is in [03 §10](03-SYSTEM-ARCHITECTURE.md#10-observability-and-cost): about **₹1.61 per connected minute** `E`, of which ₹0.38 is Plivo. Real figures replace this estimate from the first call on (`/owner/costs`).

**What we sell** (seeded in the database; the owner can change everything, for all or for one client). One credit = one started half minute of talking:

| Plan | Per month | Credits | = talking time | Price per minute | Our cost if all is used `E` | Margin `E` | Lines | For |
|---|---|---|---|---|---|---|---|---|
| Starter | ₹2,999 | 1,000 | 500 min | ₹6.00 | ₹805 | 73% | 2 | one branch |
| Growth | ₹9,999 | 4,000 | 2,000 min | ₹5.00 | ₹3,220 | 68% | 10 | ads + campaigns |
| Scale | ₹29,999 | 14,000 | 7,000 min | ₹4.29 | ₹11,270 | 62% | 30 | multi-branch, call centre |
| Custom | agreed | agreed | | | | | up to 1,000 | large companies |

Not in these margins: numbers (₹200 a month each), payment fees, support time, and hosting while there are few clients. Unused credits make the margin higher, because they end with the month unless the plan says otherwise.

Extra credits: 500 for ₹1,500, 2,000 for ₹5,600, 10,000 for ₹25,000. They do not expire. All prices are without GST.

**Why credits and not rupees per minute:** one number covers calls, photos and messages; the client plans with "about 800 calls left" instead of a price list; and our cost stays out of every conversation. Sarvam sells an agent at ₹3–3.50 and Outpero at ₹5 per minute, so Growth sits at the market price and wins on results.

**What 1,000 leads cost a client** (45% answer, 90 s average, Growth plan) `E`:

| | Value |
|---|---|
| Conversations in the first pass | 450 |
| Credits used | about 1,575 (3.5 per conversation, because the last half minute is rounded up) |
| That is worth | ₹3,940 at the Growth price (₹8.75 per conversation) |
| Our cost | about ₹1,130 (Plivo ₹300, AI ₹830) |
| At 10% bookings | 45 visits, ₹88 or 35 credits each |
| Time with 10 lines | about 104 minutes |
| A human telecaller at about 150 dials a day | about 7 working days |

## 7. What can go wrong in the market

| Risk | Response |
|---|---|
| Sarvam moves up into workflows | Adapters for STT/TTS are replaceable (ADR-008); our value is leads, compliance, templates, improvement |
| A client misuses the tool and numbers get barred | Per-client numbers and DLT identity, so one client's behaviour cannot bar another's number |
| People dislike AI calls | Disclosure, short calls, instant opt-out, one-tap human transfer |
| Rules change again | Rules are rows in `compliance_rules`, not code |
