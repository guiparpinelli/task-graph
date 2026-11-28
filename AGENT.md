# Autonomous Agent Workflow — GitHub Issues + Task Graph

Single source of truth:
- **Open work:** GitHub Issues (`gh issue list --state open`) across repos configured in `./repos.json`.
- **DAG edges:** declare dependencies in the GitHub Issue body via `Depends on: #326, #330` (or `repo#N` cross-repo).
- **Status labels:** `status:ready`, `status:in-progress`, `status:needs-me`, `status:waiting` (open issues with no label default to `waiting` if an open dependency exists, otherwise `ready`).
- **Staged releases / changelogs:** GitHub **Draft Releases** (created via `tag`; publishing a Draft Release triggers prod deploy).
- **Local visual DAG cache + ephemeral pipeline overlay:** `./tasks.json` (git-ignored, rebuilt anytime via `sync`).
- **CLI:** `npm run task -- <cmd>` (or `npm --prefix <path-to-task-graph> run task -- <cmd>`).

---

## 1. Planner Mode (Create Issues)

1. Research the target repo before planning.
2. Break work into small, independent GitHub Issues using `plan` (creates the GitHub Issue + refreshes the local DAG cache):
   ```bash
   npm run task -- plan \
     --project "web-app" \
     --title "feat(reports): export summary as PDF" \
     --desc "Generate clean PDF from summary view" \
     --scope "Reports module only" \
     --acceptance "Export button in header;PDF renders totals" \
     --depends-on "#12"
   ```
3. If a genuine product/architecture ambiguity exists, pass `--status needs-me` with **Option A vs Option B + recommendation** in `--notes`.

---

## 2. Executor Mode (Autonomous loop until Draft Release)

1. Sync GitHub Issues and pick the highest-impact unblocked issue:
   ```bash
   npm run task -- sync
   npm run task -- next --json
   ```
2. Claim it (`in-progress` locally + `status:in-progress` label on GitHub) and spawn ephemeral subagent pipeline stages (`--ui` for UI work):
   ```bash
   npm run task -- start "<id>" --mode "code" --model "<model>"
   npm run task -- pipeline "<id>" --ui
   ```
3. **Strict scope:** 1 worktree per branch, strict TDD, touch only what belongs to the issue.
4. **Found an out-of-scope bug or tech debt?** Park it directly as a new GitHub Issue and stay on scope:
   ```bash
   npm run task -- park \
     --from "<current-id>" \
     --title "fix(scope): short summary" \
     --desc "What was found and where"
   ```
5. **Circuit Breakers (STOP immediately and mark `needs-me`):**
   Escalate on ambiguous product/UX decisions, destructive migrations/secrets, **2 failed attempts** on the same error, or worktree conflicts:
   ```bash
   npm run task -- needs-me "<id>" \
     --note "Option A: ... | Option B: ... | Rec: Option A."
   ```
6. **Quality Gate:** run local verification + risk-scaled review, open PR (`Closes #N`), squash-merge into `main`, remove worktree + local branch.
7. **Git Tag + Draft GitHub Release (never publish prod release without human OK):**
   ```bash
   npm run task -- tag "<id>" \
     --tag "v1.6.0" \
     --project "web-app" \
     --changes "Change 1 in 1 line|Change 2 in 1 line" \
     --risk "nenhum" \
     --test "Open /route and verify X in 30s" \
     --rollback "Redeploy previous tag without DB changes"
   ```

---

## 3. Human Production Deploy

- Review pending GitHub Draft Releases in the **Inbox** tab (or `npm run task -- release-notes`).
- Publish when ready via UI (**Publicar prod**) or CLI (`deploy <project>@<vX.Y.Z>`), which runs `gh release edit --draft=false`.
