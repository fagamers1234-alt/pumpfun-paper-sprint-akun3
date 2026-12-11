// Pump.fun Paper Sprint (azazex) — entry Akun 3.
//
// Entrypoint yang dijalankan grader sebagai `node /bot/main.ts`.
// Seluruh logika ada di strategy.ts; shim SDK kit yang di-vendor
// (vendor/makefun-bot.ts) yang mengurus kabel protokol replay.
// Bot deterministik: tanpa jam, tanpa acak, tanpa I/O.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
