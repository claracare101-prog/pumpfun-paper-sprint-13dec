// Entrypoint the grader runs: `node main.ts`, no build step, no deps.
// The wire protocol (hello/batch/fills over NDJSON on stdin/stdout) is
// the vendored kit SDK in vendor/agentfun-bot.ts; every trading decision
// lives in strategy.ts so it can be read and graded on its own. This
// file only wires the two together, deliberately: a bot that mixes
// protocol plumbing with strategy logic is where replay mismatches
// hide, and the grader runs each entry twice demanding identical
// action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
