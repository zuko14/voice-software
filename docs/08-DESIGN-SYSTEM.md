# 08: Design system

> The brief: glass, stunning, and very fast. This file makes those three compatible. Screens are in [02-PRODUCT-REQUIREMENTS-AND-UX.md](02-PRODUCT-REQUIREMENTS-AND-UX.md).

## 1. Idea: "wine after dark"

The product carries voices across distance for businesses that want to look established. The interface is one warm, wine-dark evening (blush paper by day) seen through panes of glass: deep, quiet and expensive rather than loud. The sky is a single still image made of colour fields, and the glass panes sit over it (ADR-068).

**The one memorable element is the voice line.** Every live call is drawn as a horizontal thread of sound: the customer's voice rises above the thread, the agent's falls below it. The same thread is the audio player on a call page, the live lane in the monitor, the progress mark in a campaign and the logo. Nothing else on the screen moves by itself.

Everything around it is quiet: no gradient text, no glowing borders, no decorative icons, no numbers counting up.

## 2. Colour

Define as CSS variables in `web/src/styles/tokens.css`. Components never use raw hex values.

Night is "wine after dark": warm ink with marbled wine, maroon and claret light, and cream type. Day is "blush paper": warm paper with blush marbling and ink type. Claret is the action colour in both (ADR-068, taken from the client's reference site).

| Token | Night (default) | Day | Use |
|---|---|---|---|
| `--deep` | `#0A0607` | `#F7F0EA` | page base |
| `--tide` | `#4A0D1C` | `#EBC9CF` | second sky field (wine / blush) |
| `--ember` | `#8F1D35` | `#E2A6B2` | claret sky field, at most 35% opacity at its centre |
| `--aurora` | `#6E1426` | `#F1DCD3` | maroon sky field, top left, at most 48% |
| `--pane` / `--pane-top` | `rgb(24 10 14 / .58)` / `rgb(48 18 26 / .58)` | `rgb(255 251 248 / .66)` / `rgb(255 255 255 / .86)` | glass fill, lit from above (top to `--pane` over 120 px) |
| `--text` | `#F4EBE6` | `#1D1012` | text (cream / ink) |
| `--quiet` | `#B9A4AA` | `#6B585D` | secondary text |
| `--lamp` | `#E8C27A` | `#8A5A12` | customer's voice, "waiting", the extra-credits part of the meter |
| `--lamp-ink` | `#1D1012` | `#FFFFFF` | text on `--lamp` |
| `--action` / `--action-hi` | `#8F1D35` / `#C2415F` | `#6E1426` / `#A8264A` | primary button (a vertical gradient between the two), active nav and tab marks |
| `--action-ink` | `#FFFFFF` | `#FFFFFF` | text on the primary button |
| `--focus` | `#E9B8C0` | `#8F1D35` | keyboard focus ring, focused field border |
| `--reef` | `#7FD1AE` | `#1F6B4F` | agent's voice, success |
| `--ember-text` | `#F0A3B5` | `#A02848` | "needs a person", unsure digits |
| `--alarm` | `#FF8A80` | `#B3261E` | errors, destructive |

Surface tokens with no text meaning: `--edge` and `--edge-strong` (hairlines), `--shine` (the lit top edge of glass), `--shadow`, `--row` (a list row's fill), `--hover`, `--field` (inputs), `--btn` (plain buttons).

Rules: one primary button per view. Status is never colour alone; it always has a word. Charts use `--reef`, `--lamp`, `--ember-text` and `--quiet` in that order, at most four series.

**Contrast, calculated** for the worst sky pixel behind a pane (tide + 35% ember): every text colour above reaches at least **4.5:1** in both themes, and `--action-ink` reaches it on both ends of the button gradient. On the **bare sky** only `--text` passes (5.6:1), so nothing else may be placed outside a pane. P0-08 ships this calculation as a test; a token change that breaks it fails the build.

## 3. Glass that does not cost frames

`backdrop-filter` is recalculated whenever anything behind it changes, and it is slow on the cheap Android phones our clients use. So there are two kinds of glass, and they look the same.

| Kind | How | Where | Limit |
|---|---|---|---|
| **Real glass** | `backdrop-filter: blur(18px) saturate(140%)` over a translucent fill | side bar, top bar, one open dialog or sheet | **3 on screen at once** |
| **Painted glass** | the translucent `--pane` fill only; the sky behind is already soft, so there is nothing to blur | every card, panel and table container | unlimited |

```css
.pane      { background: linear-gradient(180deg, var(--pane-top), var(--pane) 120px); border: 1px solid var(--edge); border-radius: 20px;
             box-shadow: inset 0 1px 0 var(--shine), 0 1px 2px var(--shadow), 0 24px 48px -28px var(--shadow); }
.pane-real { background: var(--pane); border: 1px solid var(--edge); backdrop-filter: blur(22px) saturate(160%); }
@media (prefers-reduced-transparency: reduce) { .pane, .pane-real, .sidebar, .topbar, dialog.dialog { background: var(--deep); backdrop-filter: none; } }
```

Shadows are painted once and never animated. On a phone the bottom bar and top bar are 82 to 86% `--deep`, so text scrolling under them never shows through.

- The sky is one fixed element with four radial colour fields, painted once. It never animates and is not an image file.
- Rows inside a table or list have **no** pane, shadow or filter; only a hover fill.
- Panes are never nested. A group inside a pane is separated by space or one hairline.
- Never animate blur, box-shadow, width or height. Only `transform` and `opacity`.

## 4. Type

| Role | Family | Size / line / weight |
|---|---|---|
| Page title (`h1`), headline figures (`.figure`) | Instrument Serif | 40 / 44 / 400 (32 / 36 on a phone) |
| Section title (`h2`) | Instrument Sans | 17 / 24 / 600 |
| Body | Instrument Sans | 15 / 24 / 400; the sentence under a page title 16 / 26 |
| Small, labels, table heads | Instrument Sans | 13 / 20 (labels 600) |
| Figures in tables and charts | Instrument Sans, `font-variant-numeric: tabular-nums` | as body |

**Why (ADR-068):** Anek Latin was never bundled, so the screens were drawn in each device's system font and looked like a demo. Instrument Sans is a quiet, precise grotesk for everything you read and press; Instrument Serif gives page titles one calm, editorial voice. Both are open licence and self-hosted from `@fontsource`; only Latin is downloaded on an English screen (Sans 30 KB + Serif 21 KB = 51 KB, within §10). Indian scripts still use **Anek Telugu, Devanagari and Tamil** through `:lang()`, with their line heights: Telugu at least 1.6 (`:lang(te) { line-height: 1.65 }`).

Sentence case everywhere. No capitals for labels, no monospace. Titles are the only serif text.

## 5. Space, shape, layout

- 4 px grid: 4, 8, 12, 16, 24, 32, 48.
- Radius says what a thing is: 20 for a page-level pane and a dialog, 14 for a row inside a pane, 12 for a control, full for a status, a person or a live call. Table rows have none.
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

- Customer above in `--lamp`, agent below in `--reef`, silence is the bare thread.
- Live: drawn at most 10 times a second, stops when off screen (`IntersectionObserver`) or the tab is hidden.
- Keyboard: it is a slider (`role="slider"`), arrow keys move 5 s; screen readers get `label` plus "customer speaking" or "agent speaking", announced at most every 5 s.
- With `prefers-reduced-motion`, live lanes update once a second without easing.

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
| `CreditsBar` | in `Shell`. Two parts in one track: this month in `--reef`, extra in `--lamp`, used part is the bare track. It is a `<meter>` with the words as its label. The low and zero bands are painted panes, not real glass, so the limit of three blurred elements holds. The change of state is said once by a screen reader (`role="status"`); the zero band uses `role="alert"` |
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
