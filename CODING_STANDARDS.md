# CODING_STANDARDS.md

Judgement-call standards enforced during review (mechanical checks live in `scripts/guard.mjs` and `tsconfig.json`).

## Online UI & Copy

1. **Terse labels**: In-game buttons, status strips, seat badges, and interactive previews use short action verbs or status nouns (`准备`, `开始下一局`, `轮到 Bob`). Rule explanations belong exclusively in `RulesDialog.tsx` / `OnlineRulesDialog.tsx`.
2. **Zero vertical shift**: Status or result strips above `.online-room__seats` lock a constant height across all phases (`lobby`, `dealing`, `player-turn`, `round-over`) so seat tiles keep fixed coordinates.
3. **Desktop cascade audit**: Any edit to `.action-dock`, `.game-button`, or shared layout classes in `online.css` verifies its interaction with `app.css` at `min-width: 1001px` and confirms buttons stay inside the viewport.
4. **Real-browser verification**: UI changes are checked in a rendered desktop viewport (`1280px`) across phase transitions before sign-off; if preview cannot run, the handoff explicitly lists unverified items.

## Game Engine & Server Authority

1. **Zero-sum PvP clarity**: Online duel has no house dealer. Any change to `settleAllSeats` must preserve chip-pot conservation across 2–5 players, ties, double-down, and ghost seats—or explicitly document and unit-test any intentional exception.
2. **Strict view masking**: Any new hidden-card-derived field on `SeatView` (like `natural` or `charlie`) stays masked to non-owners until `holeRevealed === true`.
3. **Mode isolation**: Changes to online duel mechanics never alter offline single-player reducers (`reducer.ts`, `dealer.ts`, `result.ts`).
