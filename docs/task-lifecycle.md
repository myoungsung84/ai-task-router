# Task Lifecycle

> How a Task's `workflow.steps[]` gets decided in the first place —
> `TaskPurpose` + Settings' Role config, not something assembled by hand — is
> covered in [architecture.md](./architecture.md#task-purpose--roles-replaces-hand-built-workflow-steps).
> Everything below is what happens once that Workflow exists, which hasn't
> changed.

## Status values

| status      | meaning                                                                  |
| ----------- | ------------------------------------------------------------------------ |
| `QUEUED`    | created, not started yet (or reset after a FAILED/CANCELLED restart)     |
| `RUNNING`   | git prepared, an `implement`/`analyze` Step in progress                  |
| `REVIEWING` | a `review` Step in progress                                              |
| `READY`     | every Step finished with no review reporting `WARNING`                   |
| `WARNING`   | some `review` Step reported issues, or a review Step's own run failed    |
| `FAILED`    | git preparation failed, or an `implement`/`analyze` Step exited non-zero |
| `CANCELLED` | user cancelled while a Step was RUNNING                                  |

Each `Task.workflow.steps[]` entry tracks its own `status` (`PENDING |
RUNNING | SUCCESS | SKIPPED | FAILED | CANCELLED`) independently, so the
dashboard can show e.g. "Claude ✅ / Codex 리뷰 중" while the overall `status`
is still `REVIEWING`. Which Agent (`claude`/`codex`) runs a given Step, and
whether that Step `implement`s, `analyze`s, or `review`s, is entirely up to
the Task's Workflow — nothing in the executor assumes Claude implements and
Codex reviews.

## Flow

```
create (QUEUED, workflow = Task's own or Settings' default)
   │  POST /api/tasks/:id/start
   ▼
validate projectPath exists
   ▼
git: is repo? capture current branch, uncommitted-changes flag
   ▼
git: resolve branch
   - branch given + exists        → checkout it
   - branch given + doesn't exist → checkout -b <branch> [<baseBranch>]
   - branch not given             → stay on current branch
   (any checkout conflict from uncommitted changes → FAILED, nothing forced)
   ▼
status = RUNNING
   ▼
for each Step in workflow.steps, in order:
   │
   ├─ action == "review"?
   │     git diff empty? → Step SKIPPED (skipReason=NO_CHANGES), no CLI spawned, continue
   │
   ├─ Step status = RUNNING
   │     status = "REVIEWING" if action=="review" else "RUNNING"
   │     spawn the Step's agent (claude -p / codex exec) with the Step's
   │     permission mapped to the CLI's own sandbox/permission flag
   │     (write → can edit files; read-only → cannot)
   │     stdout/stderr streamed line-by-line over SSE as they arrive
   │
   ├─ cancelled mid-run?             → Step CANCELLED, status = CANCELLED (stop)
   ├─ non-review Step failed?        → Step FAILED, status = FAILED (stop; later Steps stay PENDING)
   ├─ review Step's own run failed?  → Step FAILED, task keeps going (WARNING at the end,
   │                                    earlier Steps' results are never discarded)
   └─ succeeded                      → Step SUCCESS, continue to next Step
   ▼
all Steps done: any review Step reported "WARNING"? → status = WARNING
                                         otherwise    → status = READY
   ▼
completedAt set, Markdown history written/updated, OS notification
(Windows toast / macOS Notification Center) fired for READY / WARNING / FAILED
```

## Review Steps only run when there's something to review

Before a `review`-action Step runs, the executor checks `git diff` /
`git status` in the project. No changes → the Step is marked `SKIPPED` with
`skipReason: "NO_CHANGES"` and the reviewing CLI is never spawned — an
`analyze`-only Workflow (or any Workflow whose earlier Steps made no
changes) never burns a Codex/Claude review call for nothing.

## Managed follow-up chain (opt-in per Task)

A Task created with `managedFollowUp: true` (allowed only for an explicit
`purpose: "implement"`) starts a server-owned chain. Every time a chain
member reaches a terminal status, `managed-follow-up-service.ts` decides, in
this order:

```
CANCELLED / FAILED                         → chain STOPPED
review skipped / failed / unparseable      → chain STOPPED
grading not explicit or incomplete         → chain STOPPED (REVIEW_INCONSISTENT)
Security HIGH/CRITICAL, needsClarification,
riskyChangeDetected                        → chain STOPPED
contradictory answer (PASS with issues,
WARNING with nothing to fix, …)            → chain STOPPED (REVIEW_INCONSISTENT)
reviewer UNCERTAIN about a prior issue     → chain STOPPED (INSUFFICIENT_EVIDENCE)
review PASS + evidence                     → ancestor WARNINGs → READY, chain COMPLETED
review PASS without evidence               → chain STOPPED (INSUFFICIENT_EVIDENCE)
same issue seen for the 4th time           → chain STOPPED (REPEATED_ISSUE)
10 follow-up Tasks already created         → chain STOPPED (ITERATION_LIMIT)
otherwise                                  → new fix_and_rereview Task, started immediately
```

The decision is made from the review's **raw answer**, re-read strictly by
`managed-review.ts` — not from the stored, leniently normalized
`ReviewOutcome`. Every chain criterion must be graded exactly once with an
explicit `PASS`/`FAIL`, severities/categories/flags must be valid, and (for a
follow-up) every issue ever raised in the chain must carry a verdict. The
lenient `parseReviewJson` used by ordinary Tasks is unchanged. "Evidence" for
completion means: zero issues, all original criteria `PASS`, and every prior
issue `RESOLVED` with a stated reason.

Issues are tracked by a stable id (`MI-1`, `MI-2`, …) assigned on first
sighting and kept for the life of the chain. A follow-up's review Step is
given the whole ledger — not just the previous review's issues — and answers
`priorIssues[{id, status, reason}]` plus a `priorIssueId` on each issue it
reports; whether a reworded finding is the same problem is the reviewer's
call, and `UNCERTAIN` stops the chain. Each id is counted at most once per
review; a FAILed criterion is counted separately under its own id.

Chain state lives on the root Task only (`managedFollowUp.chain`). A member
is recorded in `evaluatedTaskIds` before its decision is acted on, so a
repeated terminal signal never creates a second follow-up. On boot, a chain
that was still `ACTIVE` is stopped (`SERVER_RESTARTED`) rather than resumed.
Per-Task notifications are suppressed while the chain is active; one
notification is sent when it completes or stops.

Guards around a chain:

- When a chain stops while its last Task is `READY` (review skipped, or a PASS
  the server would not trust), that Task is set back to `WARNING` so nothing
  awaiting a decision reads as done. Review results are left untouched.
- `resolve-warning` and delete are refused (409) for members of an `ACTIVE`
  chain.
- `startTask` refuses (409) a chain member unless the chain is `ACTIVE` and
  that Task is its last, never-evaluated, `QUEUED` member — a stopped chain's
  queued/failed/cancelled Task cannot be restarted into an untracked write.

See README's "관리형 후속 작업" section for the full contract.

## Starting a Task

`startTask` checks status, chain membership and the same-project guard, then
awaits a git check, then **re-reads the Task and repeats every check**. From
that second check to `executeTask` registering the run there is no `await`,
so two concurrent starts (same Task, or two Tasks on one project) cannot both
proceed, and a Task cancelled during the git check is not started.

## Explicit non-goals (by design, not oversight)

- A `WARNING` review never triggers another implement/analyze run unless it
  was opted into — globally via Settings' Auto Fix, or per Task via
  `managedFollowUp`. Otherwise the user reads the issues and decides.
- Each `review` Step runs **at most once** per Task attempt.
- Cancelling only kills that Task's own active Step's process tree
  (`taskkill /T /F` on Windows) — other tasks, including ones on the same
  project path, are unaffected (though same-project concurrent starts are
  already blocked — see architecture.md).
- No `git reset --hard`, `git clean -fd`, `git push --force`, merge, rebase,
  or worktree creation anywhere in this codebase.

## Legacy data

Tasks stored before the Workflow model existed have no `workflow` field on
disk. `apps/server/src/tasks/legacy-task-normalizer.ts` synthesizes an
equivalent two-Step Workflow (`claude/implement` → `codex/review`) from
their old `claudeStatus`/`codexStatus`/`claudeResult`/`codexReviewResult`
fields the first time the server loads them, and persists that Workflow
(and a backfilled Job ID) back — additively, without touching `logs` or the
original result fields. See `docs/architecture.md`.
