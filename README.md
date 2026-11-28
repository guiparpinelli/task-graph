# task-graph

Local **Mission Control** for concurrent AI coding agents, backed by [`herdr`](https://herdr.dev) and **GitHub Issues**.

## Why

Running multiple AI agents across terminal panes makes it hard to see what is actually working, what is blocked on your input, and which GitHub Issues block other work.

`task-graph` keeps **GitHub Issues** as the single source of truth for your backlog and gives you two focused local views:

1. **Live Graph**
   - **Live Agents (`herdr`):** Reads live agent state directly from `herdr api snapshot` (`working`, `blocked`, `idle`, `done`) and detects the active LLM model/effort in `kebab-case` from each terminal pane footer. Click any node to read its live terminal tail, focus the pane in `herdr`, or send a prompt.
   - **Blocked Chains:** Renders *only* GitHub Issues that participate in real dependency edges (`Depends on: #N` or `Blocked by: #N` in the issue body). Flat unlinked issues stay out of the graph.
2. **Inbox**
   - **Needs you:** Blocked `herdr` agents + `status:needs-me` GitHub Issues.
   - **Draft Releases:** Staged GitHub Draft Releases with 1-click publish to production.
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

## CLI

```bash
npm run task -- sync                       # Pull open GitHub Issues into local DAG cache
npm run task -- next                       # List unblocked issues ranked by unblock count
npm run task -- plan --project web-app --title "feat(ui): ..." --desc "..." --depends-on "#12"
npm run task -- park --from web-app-12 --title "fix(api): ..." --desc "..."
npm run task -- start web-app-12 --mode code --model gemini-4-neon
npm run task -- pipeline web-app-12 --ui   # Spawn ephemeral subagent stages
npm run task -- needs-me web-app-12 --note "Option A: ... | Option B: ... | Rec: A"
npm run task -- tag web-app-12 --tag v1.2.0 --changes "Change 1|Change 2" --risk nenhum --test "Check /" --rollback "Redeploy v1.1.0"
npm run task -- release-notes              # Print pending GitHub Draft Releases
npm run task -- deploy web-app@v1.2.0      # Publish Draft Release on GitHub
npm run task -- worktrees                  # List non-main git worktrees across repos
```

## Tests & Build

```bash
npm test
npm run build
```
