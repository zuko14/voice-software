# 00: Start here (every AI agent, every session)

You are building a multi-tenant AI voice workforce platform: agents that call and answer customers in Indian languages for any business.
The thinking is done and written down. **Your job is one task, exactly as specified, proven by its tests.**

## 1. Boot: five steps, in this order

1. Read this file to the end.
2. Run these. Both must succeed before you change anything:
   ```bash
   node docs/tools/docs.mjs check
   ```
   ```bash
   git status --short && git log --oneline -5
   ```
3. Read [PROGRESS.md](PROGRESS.md): section 2 and the three newest log entries only.
4. Run this. It prints **your task**:
   ```bash
   node docs/tools/docs.mjs next
   ```
5. Read only the sections named in the task's **Read** line, plus the "Global constraints" at the top of [07-PHASED-IMPLEMENTATION-PLAN.md](07-PHASED-IMPLEMENTATION-PLAN.md).

Then say in one sentence which task you are doing, and begin.

| If the task is already `IN_PROGRESS` | Read the last log entry and `git diff`, then continue it. Do not start over |
|---|---|
| **If `next` says nothing is ready** | Look at section 2 of PROGRESS.md and tell the human which item blocks you |
| **If `check` fails on a clean checkout** | Fix that first. The documents are the source of truth |

## 2. What is where

| Need | Document |
|---|---|
| Why we build this, rivals, prices, law | [01-MARKET-RESEARCH-AND-STRATEGY.md](01-MARKET-RESEARCH-AND-STRATEGY.md) |
| Screens, people, real-life situations, non-goals | [02-PRODUCT-REQUIREMENTS-AND-UX.md](02-PRODUCT-REQUIREMENTS-AND-UX.md) |
| Services, folders, settings, scaling, failures | [03-SYSTEM-ARCHITECTURE.md](03-SYSTEM-ARCHITECTURE.md) |
| Tables and SQL (**source of truth**, extracted to files) | [04-DATABASE-SCHEMA-AND-RLS.md](04-DATABASE-SCHEMA-AND-RLS.md) |
| Formulas, thresholds, state machines | [05-CORE-ALGORITHMS-AND-PIPELINES.md](05-CORE-ALGORITHMS-AND-PIPELINES.md) |
| Types, routes, events (**source of truth**, extracted to files) | [06-API-AND-EVENT-CONTRACTS.md](06-API-AND-EVENT-CONTRACTS.md) |
| Tasks | [07-PHASED-IMPLEMENTATION-PLAN.md](07-PHASED-IMPLEMENTATION-PLAN.md) |
| Colours, glass, type, components, wording, speed budgets | [08-DESIGN-SYSTEM.md](08-DESIGN-SYSTEM.md) |
| What was decided and what is still unknown | [DECISIONS.md](DECISIONS.md) |
| Status and log | [PROGRESS.md](PROGRESS.md) |

When two documents disagree: 04 wins for tables, 06 for types and routes, 05 for numbers and behaviour, 02 for what the user sees. Fix the loser in the same commit.

## 3. The work loop

1. `node docs/tools/docs.mjs set <task id> IN_PROGRESS`
2. Write the tests from the task's **Enforce** line first. Run them and see them fail for the right reason.
3. Write the smallest code that passes. Create only the files in **Files**.
4. Run the task's **Verify** command, then `npm run check`. Both must pass.
5. Read your own diff once as a stranger: does each line serve the task?
6. Finish as in section 6.

**Read code before you use it.** Open the file that exports a function before calling it. If a name in a task does not exist in the code, search for it; if it is really missing, a dependency was not finished: say so, do not invent it.

## 4. Rules that are never broken

**Truth**
1. Never say a test passed unless you ran it in this session and saw it pass. Paste the last lines of the output in the log when something is unusual.
2. Never guess how an outside service behaves. Read its live documentation, or look in `docs/DECISIONS.md` section 2. If you still cannot tell, do what "Until then" says.
3. Never loosen a test, a limit or a type to make something pass. Fix the code, or stop and report.

**Safety**
4. Every path that dials a person goes through `app.dial_block_reason`. There are no exceptions, not for tests with real numbers, not for "just one call".
5. The agent never says a fact, price or promise that is not approved, and never denies being an AI. The guardrail runs before every sentence.
6. Every query is tenant-safe: inside `withTenant()`, or with `tenant_id` written out.
7. Secrets: never read `.env`, never print a key, never put one in code, tests, docs or logs. Setting names are in doc 03, section 5.
8. Phone numbers and transcripts are personal data. Use only made-up people in tests; mask numbers in logs.
9. Ask the human before anything that costs money, calls or messages a real person, deletes data, deploys, or changes an account.

**Calls**
10. Nothing in a live call waits for the database, an embedding or a synchronous task over 10 ms.
11. A caller never hears silence because of our error. Every failure path ends in a spoken line and a saved result.
12. One call finishes once: one final state, one charge, one set of follow-ups, whatever arrives twice. The same for costs: every provider event has a key (05 §8.3).
13. Nothing a client can open shows our cost, margin, token counts or a provider's price: no reply, export, log line or error text.

**Code**
14. TypeScript with erasable syntax only: no `enum`, no `namespace`, no parameter properties. Imports end in `.ts`.
15. Types come from `src/contracts/`. Never edit that folder: change doc 06, then `npm run docs:extract`.
16. No new dependency, folder, setting or pattern without an ADR. Prefer the platform, then what is already installed.
17. No extra features, options, wrappers or "for later" code. A deliberate shortcut gets a comment: `shortcut: <the limit>, <when to upgrade>`.
18. Comments say why, in one line. Names say what.
19. Money a client pays is whole paise. What providers charge us is paise with four decimals, plus the original dollars. Credits are whole numbers. The three never mix. Phones are E.164. Times are UTC in the database and the client's time zone on screen.

## 5. Keeping your context small

- Do not open whole documents, `node_modules`, lock files, fixtures or generated files. Search, then read the part you need.
- The task, its **Read** sections and the files it lists are normally enough (under 25,000 tokens). If you need much more, the task is too big: split it (section 7).
- One task per session. When it is done, stop. A fresh session is cheaper and makes fewer mistakes than a long one.
- If your context is filling up in the middle of a task: leave the task `IN_PROGRESS`, commit only if the tests pass and the human asked for commits, and write a log entry with the exact next step.

## 6. Finishing a task

1. `node docs/tools/docs.mjs set <task id> DONE`. It refuses if a dependency is open.
2. Add one entry at the top of the log in [PROGRESS.md](PROGRESS.md): task, result, surprises, what the next session must know. Five lines at most.
3. If you decided something another agent could undo by accident, add an ADR to [DECISIONS.md](DECISIONS.md). If you learned the answer to a `V-` question, close that row.
4. If reality differed from a document, change the document now, not later.
5. `npm run check` once more.
6. Commit when the human has asked for commits: one task, one commit, message `P0-04: shared libraries`. Never push or deploy without being asked.

**Not done** means: a failing or skipped test, a `TODO`, a fake left in real code, or an edge case from **Enforce** without a test. Then the status stays `IN_PROGRESS`, or `BLOCKED` with the reason in Notes.

## 7. When something does not fit

| Situation | Do |
|---|---|
| The task contradicts the code or another document | Stop. Write both facts in the log, propose the fix, ask the human if it changes behaviour |
| The task is too large for one session | Split it in doc 07: keep the id for the first part, and use the next free number in that phase for the rest. Add the new row to PROGRESS.md, run `check` |
| You need a table column or a type | Add a **new** migration block to doc 04 (or change doc 06), extract, and mention it in the log. Never change a migration that has been applied anywhere |
| You found a bug outside your task | Add a line to the log under "Found". Fix it now only if your task cannot pass without it |
| A provider's behaviour is different from the docs | Save the raw example in `test/fixtures/`, update doc 06 and the `V-` row |
| Three honest attempts failed | Set `BLOCKED`, write what you tried and what you saw, stop |

## 8. Commands

| Command | Does | Works from |
|---|---|---|
| `node docs/tools/docs.mjs check` | Links, sections, task ids, tables, settings, routes, jobs, file ownership, statuses | now |
| `node docs/tools/docs.mjs next` | Prints your task | now |
| `node docs/tools/docs.mjs set <id> <status>` | Updates plan, table and pointer | now |
| `node docs/tools/docs.mjs extract` | Writes the SQL and types from docs 04 and 06 into the code | P0-02 |
| `npm test` | All unit and database tests. No network, no money | now (prototype), P0-01 (all) |
| `npm run check` | Docs + types + tests | P0-01 |
| `npm start` | The prototype demo | now, until P2-12 |

## 9. First message to give a new session

```text
Read docs/00-START-HERE-AGENT-PROTOCOL.md and follow it. Do the next task, then stop and report:
the task id, the files changed, the Verify output, and anything I must decide.
```
