// Frost Replay — entry point. The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the wire protocol in the vendored kit shim (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, FROST_PARAMS } from './strategy.ts';

await runBot(createStrategy(FROST_PARAMS));
