# 08: Design system

> The brief: glass, stunning, and very fast. This file makes those three compatible. Screens are in [02-PRODUCT-REQUIREMENTS-AND-UX.md](02-PRODUCT-REQUIREMENTS-AND-UX.md).

## 1. Idea: "dusk over the harbour"

The product started in Visakhapatnam, a port city, and its job is carrying voices across distance. The interface is one wide evening sky over water, seen through panes of glass. The sky is a single still image made of colour fields, and the glass panes sit over it.

**The one memorable element is the voice line.** Every live call is drawn as a horizontal thread of sound: the customer's voice rises above the thread, the agent's falls below it. The same thread is the audio player on a call page, the live lane in the monitor, the progress mark in a campaign and the logo. Nothing else on the screen moves by itself.

Everything around it is quiet: no gradient text, no glowing borders, no decorative icons, no numbers counting up.

## 2. Colour

Define as CSS variables in `web/src/styles/tokens.css`. Components never use raw hex values.

| Token | Night (default) | Day | Use |
|---|---|---|---|
| `--deep` | `#10233F` | `#DCE8F2` | page base |
| `--tide` | `#1C4E6B` | `#B9D6E4` | second sky field |
| `--ember` | `#E8846B` | `#F2A48F` | third sky field only, at most 35% opacity at its centre |
| `--pane` | `rgb(12 27 49 / .62)` | `rgb(255 255 255 / .66)` | fill of every glass pane |
| `--text` | `#F1F6FA` | `#10233F` | text |
| `--quiet` | `#B4C8D6` | `#3F5467` | secondary text |
| `--lamp` | `#FFC857` | `#7A4F00` | primary action, customer's voice |
| `--lamp-ink` | `#1B1602` | `#FFFFFF` | text on `--lamp` |
| `--reef` | `#6BDCC5` | `#0A5F52` | agent's voice, success |
| `--ember-text` | `#FFAE98` | `#9A3A22` | "needs a person", unsure digits |
| `--alarm` | `#FFA3A3` | `#A8211A` | errors, destructive |

Rules: one primary button per view. Status is never colour alone; it always has a word. Charts use `--reef`, `--lamp`, `--ember-text` and `--quiet` in that order, at most four series.

**Contrast, calculated** for the worst sky pixel behind a pane (tide + 35% ember): every text colour above reaches at least **5.9:1** in both themes. On the **bare sky** only `--text` passes (5.6:1), so nothing else may be placed outside a pane. P0-08 ships this calculation as a test; a token change that breaks it fails the build.

## 3. Glass that does not cost frames

`backdrop-filter` is recalculated whenever anything behind it changes, and it is slow on the cheap Android phones our clients use. So there are two kinds of glass, and they look the same.

| Kind | How | Where | Limit |
|---|---|---|---|
| **Real glass** | `backdrop-filter: blur(18px) saturate(140%)` over a translucent fill | side bar, top bar, one open dialog or sheet | **3 on screen at once** |
| **Painted glass** | the translucent `--pane` fill only; the sky behind is already soft, so there is nothing to blur | every card, panel and table container | unlimited |

```css
.pane       { background: var(--pane); border: 1px solid color-mix(in oklab, var(--text) 14%, transparent); box-shadow: inset 0 1px 0 color-mix(in oklab, var(--text) 18%, transparent); }
.pane-real  { composes: pane; backdrop-filter: blur(18px) saturate(140%); }
@media (prefers-reduced-transparency: reduce) { .pane, .pane-real { background: var(--deep); backdrop-filter: none; } }
```

(`composes` is shown for meaning; in Tailwind write it as an `@utility`.)

- The sky is one fixed element with three radial colour fields, painted once. It never animates and is not an image file.
- Rows inside a table or list have **no** pane, shadow or filter; only a hover fill.
- Panes are never nested. A group inside a pane is separated by space or one hairline.
- Never animate blur, box-shadow, width or height. Only `transform` and `opacity`.

## 4. Type

| Role | Family | Size / line / weight |
|---|---|---|
| Page title | Anek Latin | 30 / 36 / 600 |
| Section title | Anek Latin | 20 / 28 / 600 |
| Body | Anek Latin | 16 / 24 / 400 |
| Small | Anek Latin | 14 / 20 / 400 |
| Figures in tables | Anek Latin, `font-variant-numeric: tabular-nums` | as body |

**Why Anek:** it is one family drawn together for Latin, Telugu, Devanagari, Tamil, Kannada, Malayalam, Bengali, Gujarati and Gurmukhi (open licence, variable weight). A transcript that mixes "fees ఎంత" with English looks like one voice instead of two fonts fighting. Self-host per script with `unicode-range`, so a script is downloaded only when its letters appear. Real file sizes: Latin 45 KB, Tamil 51 KB, Telugu 140 KB, Devanagari 257 KB. Use the **weight axis only**: adding the width axis makes Latin 104 KB and breaks the budget in §10. Telugu needs a line height of at least 1.6: use `:lang(te) { line-height: 1.65 }`.

Sentence case everywhere. No capitals for labels, no letter-spacing tricks, no monospace.

## 5. Space, shape, layout

- 4 px grid: 4, 8, 12, 16, 24, 32, 48.
- Radius says what a thing is: 20 for a page-level pane, 12 for a control or a dialog, full for a person or a live call. Table rows have none.
- Side bar 232 px, collapsible to 64; below 900 px it becomes a bottom bar with five items.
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
