# Round prompt template

Copy this into `<workspace>/.local/codex-bridge/prompts/<msgId>.md` and fill it in.
Delete any section that genuinely does not apply — but never delete
**Constraints** or **Verification**.

## Pick the shape first

| Task type | Shape | Rule |
| --- | --- | --- |
| Exploration / critique | **What-only** | State the goal, the questions to answer, and budget/safety redlines. Grant explicit freedom to explore and to disagree with your draft. Do **not** micromanage the *how*. |
| Implementation / fix | **Bounded spec** | Name exact target files, verification commands, hard constraints, and the user-confirmed deliverable form. |

**Long rounds.** If the full specification would push the dispatch past ~6,000
characters (`codex queue --message` is a CLI argument, and long args risk
truncation on Windows), move the detail into
`.local/codex-bridge/specs/<topic>.md` and keep the prompt as a 5–10 line
pointer: goal, spec path to read, hard redlines, receipt path.

---

## Goal

One sentence. The single deliverable of this round.

## Target

Exact files, directories, or modules in scope. Name them.

## Acceptance criteria

Checkable statements, not adjectives.

- [ ] ...
- [ ] ...

## Verification (you must run these and paste the output)

```bash
# e.g.
npm run test -- <pattern>
npm run build
npx playwright test e2e/<spec>.spec.ts
```

## Constraints

- Only touch the paths listed under **Target**.
- Do not modify `<protected paths>`.
- No `git commit`, no `git push`, no deploys.
- No dependency additions or version bumps.
- Do not reformat files you are not otherwise changing.

## Context

Links to specs, prior receipts, screenshots, or the failing log. Paste the exact
error text rather than describing it.

## Out of scope

Explicitly list the tempting adjacent work that must **not** happen this round.

---

## Notes for the orchestrator

- One round = one verifiable deliverable, roughly 5–12 minutes of Codex work.
- If a round comes back with a mismatched deliverable form (e.g. HTML when the
  user confirmed Vue), reject it before reviewing details.
- Fix rounds get a new id: `r3` → `r3-2`, and repeat the exact failure output.
