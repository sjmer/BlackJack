# AGENTS.md

- **Review standards**: Read [CODING_STANDARDS.md](CODING_STANDARDS.md) during code review or before editing online UI / settlement logic.
- **Local handoff**: If `HANDOFF.md` exists (gitignored), consult it for room-lifecycle history and E2E testing caveats; keep all local paths out of tracked files.
- **Shared CSS cascade trap**: `packages/client/src/styles/online.css` reuses `.action-dock` and `.game-button`; `packages/client/src/styles/app.css` overrides them under `@media (min-width: 1001px)` (around L795–878). Inspect that media query before changing online layout or buttons.
- **Mode isolation**: Keep offline rules (`packages/game/src/{reducer,dealer,result}.ts`) completely isolated from online duel rules (`packages/game/src/{table,duel,view,chat}.ts`).
- **Windows launcher**: `start.cmd` must stay pure ASCII with CRLF, and only builds `packages/client/dist` when `index.html` is missing. After client edits, run `pnpm check` and verify no stale process is holding `:3000`.
- **Single check entrypoint**: Run `pnpm check` (guard + typecheck + test + client Vite build, without duplicate `tsc` runs).
