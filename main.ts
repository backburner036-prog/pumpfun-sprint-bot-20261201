// Pump.fun paper-trading bot for make.fun's Six-Hour Pump.fun Paper Trading Sprint.
// A launch sniper with a rug filter (strategy.ts), run by the grader as `node /bot/main.ts`.
// The protocol lives in the vendored SDK shim (vendor/agentfun-bot.ts, a byte-identical
// copy of the kit's pilot vendor file). The strategy is a pure function of the batches
// it is fed: no clock, no randomness, no I/O — two runs on the same data agree exactly.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
