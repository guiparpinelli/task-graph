# Agent & GitHub Issues Workflow

`task-graph` is a **strictly read-only** local pipeline visualizer over [`herdr`](https://herdr.dev) and **GitHub Issues**.
Do **not** use `task-graph` to create issues, mutate labels, spawn agents, or create/publish Draft Releases.

## Source of Truth
- **Backlog & dependencies:** Manage directly with `gh` (`gh issue list`, `gh issue create`, `gh issue edit`). Declare DAG dependencies in the GitHub Issue body via `Depends on: #12, #15`.
- **Live pipeline visibility:** `task-graph` automatically reads live `herdr` panes, active issue references (`#N`), live subagents (`browser-qa`, `pr-reviewer`, etc.), and open GitHub Issues (via read-only `gh issue list`).

## Read-Only Inspection CLI
```bash
npm run task -- sync        # Refresh local tasks.json cache from GitHub Issues
npm run task -- next        # List unblocked open issues ranked by unblock count
npm run task -- active      # List active issues
npm run task -- worktrees   # Inspect non-main git worktrees across repos.json
```
