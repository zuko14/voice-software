# 08: Design system

> The brief: glass, stunning, and very fast. This file makes those three compatible. Screens are in [02-PRODUCT-REQUIREMENTS-AND-UX.md](02-PRODUCT-REQUIREMENTS-AND-UX.md).

## 1. Idea: "daylight"

Kremark carries voices across distance for businesses that want to look established. The interface is a gallery in the morning: porcelain walls, soft window light, clear glass, and ink. It is light for everyone by default; the dark companion is the same room at night, and only the person can choose it (Account, "Appearance": light, dark, or follow the device; kept in this browser) (ADR-069).

Two voices, two materials: **sapphire is the agent, champagne is the customer.** The same pair runs through the voice line, the credits tube, the charts and the owner's money ribbon, where champagne is what was kept.

**The one memorable element is the voice line.** Every live call is drawn as a horizontal thread of sound: the customer's voice rises above the thread, the agent's falls below it. The same thread is the audio player on a call page, the live lane in the monitor, the progress mark in a campaign and the logo. Nothing else on the screen moves by itself.

Everything around it is quiet: no gradient text, no glowing borders, no decorative icons, no numbers counting up.

## 2. Colour

Define as CSS variables in `web/src/styles/tokens.css`. Components never use raw hex values.

Daylight is porcelain, obsidian and sapphire with one warm metal, champagne (ADR-069). The primary button is obsidian in light and pearl in dark.

| Token | Light (default) | Dark | Use |
|---|---|---|---|
| `--deep` | `#F1F4F9` | `#090E17` | page base |
| `--tide` | `#DEE8F5` | `#10203A` | sky field at the foot of the page |
| `--ember` | `#C7D7ED` | `#1C3A68` | sky field, top right, at most 34% at its centre |
| `--aurora` | `#FFFFFF` | `#16243B` | window light, top left |
| `--pane-top` | `rgb(255 255 255 / .96)` | `rgb(36 49 72 / .8)` | painted glass, where the light falls |
| `--pane` | `rgb(255 255 255 / .7)` | `rgb(20 29 45 / .74)` | painted glass, away from the light |
| `--glass` | `rgb(255 255 255 / .56)` | `rgb(17 25 40 / .6)` | real glass (blurred) |
| `--text` | `#0E1420` | `#EDF2FA` | text |
| `--quiet` | `#4F5C6E` | `#A2AFC3` | secondary text |
| `--accent` | `#1D4A8C` | `#94B8EC` | agent's voice, links, the current thing |
| `--gold` | `#A87A2A` | `#D8AE66` | customer's voice, kept money, extra credits (a fill, never text) |
| `--lamp` | `#7A5206` | `#E6BE78` | "waiting" as text |
| `--action` | `#0F1622` | `#D3DDEC` | primary button, with `--action-hi` as the lit top |
| `--action-ink` | `#FFFFFF` | `#0E1420` | text on the primary button |
| `--focus` | `#1D4A8C` | `#94B8EC` | keyboard focus ring |
| `--reef` | `#14664A` | `#7ED0AB` | success |
| `--ember-text` | `#2B4F96` | `#A9C3F2` | "needs a person", unsure digits |
| `--alarm` | `#A8282C` | `#FF9C95` | errors, destructive |
| `--series-1` | `#2B5FAB` | `#4F86D0` | chart series 1 |
| `--series-2` | `#B07C22` | `#C08A2E` | chart series 2 |
| `--series-3` | `#6E9BD6` | `#7FA9E0` | chart series 3 |

Surface tokens with no text meaning: `--edge` and `--edge-strong` (hairlines), `--shine` (the lit top edge), `--rim` (the inner rim), `--caustic` (the faint pool of light at the foot of a pane), `--shadow` and `--lift` (contact and ambient shadow), `--row`, `--hover`, `--field`, `--btn-top` and `--btn`, `--well` (sunken tracks and tabs), `--cost-1` to `--cost-4` (one hue, dark to light, for the parts of a cost).

Rules: one primary button per view. Status is never colour alone; it always has a word. Charts use `--series-1` to `--series-3` in that order, with a legend for two or more series and a table behind every chart. Chart text is `--text` or `--quiet`, never the series colour.

**Contrast, calculated** by `test/web/contrast.test.ts` for the worst sky pixel, behind a pane and bare: every text colour above reaches at least **4.5:1** in both themes, and `--action-ink` reaches it on both ends of the button. A token change that breaks it fails the build.

## 3. Glass that does not cost frames

`backdrop-filter` is recalculated whenever anything behind it changes, and it is slow on the cheap Android phones our clients use. So there are two kinds of glass, and they look the same.

| Kind | How | Where | Limit |
|---|---|---|---|
| **Real glass** | `backdrop-filter: blur(26px) saturate(175%)` over `--glass` | side bar, top bar, one open dialog or sheet | **3 on screen at once** |
| **Painted glass** | the translucent `--pane` fill only; the sky behind is already soft, so there is nothing to blur | every card, panel and table container | unlimited |

```css
--glass-shadow: inset 0 1px 0 var(--shine), inset 0 0 0 1px var(--rim), inset 0 -22px 34px -26px var(--caustic), 0 1px 2px var(--shadow), 0 26px 48px -34px var(--lift);
.pane-real:not(dialog), dialog[open].pane-real { -webkit-backdrop-filter: blur(26px) saturate(175%); backdrop-filter: blur(26px) saturate(175%); }
```

The painted recipe is five still layers: a fill lit from the top left, a lit top edge, an inner rim, a faint pool of light at the foot, and a soft ambient shadow. Three traps, all covered by `shell.spec.ts` or `a11y.spec.ts`: write `backdrop-filter` **after** the `-webkit-` line (the build keeps only the last, and Chrome ignores the prefixed one); a closed `<dialog>` must not carry a blur; and `prefers-reduced-transparency` must use the same selectors, or it loses to them.

Shadows are painted once and never animated. On a phone the bottom bar and top bar are 82 to 86% `--deep`, so text scrolling under them never shows through.

- The sky is one fixed element with four radial colour fields, painted once. It never animates and is not an image file.
- Rows inside a table or list have **no** pane, shadow or filter; only a hover fill.
- Panes are never nested. A group inside a pane is separated by space or one hairline.
- Never animate blur, box-shadow, width or height. Only `transform` and `opacity`.

## 4. Type

| Role | Size / line / weight |
|---|---|
| The day in one sentence (`.lead`) | 42 / 50 / 520 (28 / 35 on a phone) |
| The one money figure (`.figure-xl`) | 76 / 82 / 480 (44 / 50 on a phone) |
| Page title (`h1`) | 38 / 44 / 560 (30 / 36 on a phone) |
| Section title (`h2`) | 17 / 24 / 620 |
| Body | 15 / 24 / 400; the sentence under a page title 16 / 26 |
| Small, labels, table heads | 13 / 20 (labels 600) |

**One Latin family, Hanken Grotesk (ADR-069):** sharp at display size with tight tracking, plain at 13 px, and one variable file carries every weight. Self-hosted from `@fontsource-variable`; Latin plus the file that holds ₹ is within the 60 KB of §10. Figures are tabular and lining everywhere. Indian scripts use **Anek Telugu, Devanagari and Tamil** through `:lang()`; Telugu line height is 1.7 and must never go below 1.6.

Sentence case everywhere. No capitals for labels, no monospace, no serif.

## 5. Space, shape, layout

- 4 px grid: 4, 8, 12, 16, 24, 32, 48.
- Radius says what a thing is: 20 to 24 for a page-level pane and a dialog, 14 to 16 for a group inside a pane, 12 to 14 for a control, full for a status, a person or a live call. Table rows have none.
- Side bar 248 px, collapsible to 64; below 900 px it becomes a bottom bar with five items.
- Content is left-aligned, maximum 1320 px. Text columns never exceed 70 characters.

```text
desktop                                          phone
+--------+-------------------------------+      +----------------+
| side   | Title              [ action ] |      | Title   action |
| bar    | one-sentence answer           |      | answer         |
|        | +-------------+ +-----------+ |      | +------------+ |
|        | | main list   | | context   | |      | | main list  | |
|        | +-------------+ +-----------+ |      | +------------+ |
+--------+-------------------------------+      |  bottom bar    |
                                                +----------------+
```

Each page opens with one sentence that answers "how is it going?", then the thing to act on, then detail. Not a row of four number tiles.

## 6. The voice line

`web/src/ui/VoiceLine.tsx`, canvas, no library.

```ts
export type VoiceSegment = { who: 'customer' | 'agent'; start_ms: number; end_ms: number; peaks: number[] }; // peaks 0..1, one per 100 ms
export function VoiceLine(props: { segments: VoiceSegment[]; duration_ms: number; live?: boolean; position_ms?: number; onSeek?(ms: number): void; label: string }): JSX.Element;
```

- Customer above in `--gold`, agent below in `--accent`, silence is the bare thread.
- Live: drawn at most 10 times a second, stops when off screen (`IntersectionObserver`) or the tab is hidden.
- Keyboard: it is a slider (`role="slider"`), arrow keys move 5 s; screen readers get `label` plus "customer speaking" or "agent speaking", announced at most every 5 s.
- With `prefers-reduced-motion`, live lanes update once a second without easing.

The same line opens Home as `DayLine`: the working day as sound, its height the calls made in that hour and its dark core the people reached. It is one still SVG, and the same numbers are said in words for a screen reader. `Wave` on the sign-in page is the two voices meeting; the K of the mark is cut by the same line.

## 7. Motion

| Moment | Motion |
|---|---|
| Opening a dialog or sheet | 160 ms, from the element that opened it |
| New live call | lane slides into place, 200 ms |
| Needs a person | lane moves to the top once, 240 ms, and its label changes. No pulsing |
| Page change | none |

`prefers-reduced-motion: reduce` removes all of them.

## 8. Components

One folder, `web/src/ui/`. Build each when its first screen needs it, with native elements where they exist: `<dialog>`, `<select>`, `<input type="date">`, `popover`.

| Component | Notes |
|---|---|
| `Button` | `primary` (one per view), `plain`, `danger`; has a busy state that keeps its width |
| `Pane` | painted glass; `real` prop is allowed only in `Shell` and `Dialog` |
| `Table` | real `<table>`; virtualised above 200 rows; turns into stacked rows on a phone |
| `Field` | label above, help below, error in place of the help; `aria-describedby` |
| `Dialog`, `Sheet` | native `<dialog>`, focus returns to the opener |
| `Status` | word + dot |
| `Empty` | one sentence and one action |
| `DigitBoxes` | ten inputs that behave as one; paste works; unsure digits outlined in `--ember-text` |
| `LangText` | sets `lang` so the right font, line height and screen-reader voice are used |
| `Money`, `Phone`, `When` | one place for ₹ with Indian digit groups (₹1,25,000), masked numbers, and "today 4:20 pm" |
| `Credits` | whole number with Indian digit groups and the word "credits" once per group of numbers. Never a ₹ sign next to it |
| `CreditsBar` | in `Shell`. Two parts in one track: this month in `--accent`, extra in `--gold`, used part is the bare track. It is a `<meter>` with the words as its label. The low and zero bands are painted panes, not real glass, so the limit of three blurred elements holds. The change of state is said once by a screen reader (`role="status"`); the zero band uses `role="alert"` |
| `CostTable` | owner only, lives in `web/src/pages/owner/`, loaded with that route. Rupees with two decimals, dollars small beside them, estimates with "≈" |

## 9. Words

| Say | Not |
|---|---|
| Call 912 people | Launch campaign |
| Only if asked | Conditional disclosure |
| What the agent can say | Knowledge base |
| Lines (calls at the same time) | Concurrency |
| Job | Mission, use case, flow |
| Batch 1, batch 2 | Wave, segment |
| Try with 20 people first | Pilot, canary |
| Follow-up | Task, ticket |
| When this happens, call them | Trigger, workflow |
| Please check | Low confidence |
| Paused: credits used up | Error 402 |
| Request extra credits | Top up, recharge, upgrade |
| About 810 calls left | 2,840 units |
| What this call cost us | COGS, unit economics |
| Net profit, margin | EBITDA, contribution |
| 9 rows to check | OCR verification queue |
| Tested on 24 saved calls | Regression suite passed |

A button keeps its word in the result: "Publish" leads to "Published". Errors do not apologise; they say what to do.

## 10. Speed budget

Measured on a mid-range Android (4× CPU slowdown, 4G) by `test/web/budget.spec.ts` (P7-06), and the build fails when a budget is broken.

| Measure | Budget |
|---|---|
| Largest contentful paint, `/app` signed in | ≤ 1.8 s |
| JavaScript for the first screen | ≤ 180 KB gzip |
| Interaction to next paint | ≤ 200 ms |
| Layout shift | ≤ 0.05 |
| Fonts on an English screen | ≤ 60 KB |
| Live monitor with 50 lanes | ≥ 50 frames a second while scrolling |

How: routes are lazy, charts load only on Reports and Costs, the credits bar comes from one small request shared by all pages and refreshed by Realtime, lists are fetched with the route (not after it renders), data is cached with TanStack Query and refreshed by Realtime events rather than by polling, skeletons have the final layout's size.
