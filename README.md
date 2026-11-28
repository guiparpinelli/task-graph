# task-graph

Local **read-only** pipeline visualizer for concurrent AI coding agents, backed by [`herdr`](https://herdr.dev) and **GitHub Issues**.

## Why

Running multiple AI agents across terminal panes makes it hard to see what is actually working, which issue each loop is executing, what subagents are running, and which GitHub Issues block other work.

`task-graph` never mutates GitHub (no issue creation, no label writes, no draft releases) and never spawns or prompts agents. It gives you two read-only local views:

1. **Live Graph**
   - **Live Agents (`herdr`):** Reads live agent state from `herdr api snapshot` (`working`, `blocked`, `idle`, `done`), detects the active LLM model/effort in `kebab-case`, links each pane to its active GitHub Issue, and surfaces live running subagents from the terminal strip (`workspace -> pane -> issue -> subagents`). Click any node to read its live terminal tail or focus the pane in `herdr`.
   - **Blocked Chains:** Renders *only* GitHub Issues that participate in real dependency edges (`Depends on: #N` or `Blocked by: #N` in the issue body). Flat unlinked issues stay out of the graph.
2. **Inbox**
   - **Needs you:** Blocked `herdr` agents (focus terminal) + `status:needs-me` GitHub Issues (link to GitHub).
   - **Backlog:** Unblocked GitHub Issues ranked by how many issues they unblock.
   - **Stale Worktrees:** Git worktrees on disk with no live `herdr` agent inside them (isolated as cleanup alerts, never shown as active).

## Setup

Requires Node.js 22+, [`gh`](https://cli.github.com/) (authenticated), and optionally [`herdr`](https://herdr.dev) for live terminal agent tracking.

```bash
cp repos.example.json repos.json
# Edit repos.json with your GitHub repositories and local checkout paths

npm install
npm run task -- sync
npm run dev
```

## Read-Only CLI

```bash
npm run task -- sync        # Pull open GitHub Issues into the local read cache
npm run task -- next        # List unblocked issues ranked by unblock count
npm run task -- active      # List in-progress issues
npm run task -- list        # List all cached issues
npm run task -- worktrees   # List non-main git worktrees across repos
```

## Tests & Build

```bash
npm test
npm run build
```
