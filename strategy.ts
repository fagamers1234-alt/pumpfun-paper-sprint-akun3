// Launch scalper for the agent-fun pump.fun replay (agent-fun/replay/v2).
// Akun 3 — instans azazex (2026-12-11). Adaptasi dari launch scalper Akun 3
// sendiri (entry 9 Des 2026, dev -0,0735 SOL), di-retune penuh pada dev
// window kit ini lewat 4 tahap sweep lokal (sim.ts kit):
//   tahap 1 (exit): TP 10% / SL 30% / hold 100 paling baik  -> -0,0338
//   tahap 2 (stake/age/buyer): stake 0,2, age 2, buyer 3-10 -> +0,3324
//   tahap 3 (stake/buyer/TP): stake 0,3, buyer 3-100, TP 7% -> +0,8322
//   tahap 4 (SL/hold + dev/real): SL 30%, hold 200, dev 0,3-2,5,
//            real 1-100 -> +0,9744; TP 5% dipilih setelah cek robustness
//            (mean 4 fail-key +0,9185, worst +0,8793, 2x fee +0,4925).
//
// Ide: kebanyakan koin pump.fun mati cepat, tapi slot-slot pertama setelah
// launch membawa sinyal paling kuat. Launch layak dipertaruhkan kecil saat
// terlihat organik: creator menyetor modal sendiri yang wajar (0,3-2,5 SOL
// di slot create), sudah ada minimal 3 pembeli berbeda (bukan cluster
// creator), creator belum menjual, dan kurva sudah memegang sedikit real
// SOL (1-100). Taruhan 0,3 SOL per koin (tetap dibatasi 1% dari real
// reserve per reply), target cepat +5%, stop -30% (jarang kena; exit
// utama adalah TP / batas waktu 200 slot / creator dump).
//
// Semua keputusan adalah fungsi murni dari batch yang masuk: tanpa jam,
// tanpa random, tanpa I/O. Iterasi hanya pada map berurutan, jadi dua run
// pada data yang sama menghasilkan order yang sama byte per byte.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since the CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot (SOL): window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Skip a coin whose creator sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
}

// Parameter final — dipilih dari sweep di atas, preferensi ke daerah datar
// (TP 500 vs 700 dan SL 3000 vs 5000 hampir sama), bukan sel terbaik tunggal.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 2,
  stakeSol: 0.3,
  minBuySol: 0.005,
  minRealSol: 1.0,
  maxRealSol: 100,
  minDevBuySol: 0.3,
  maxDevBuySol: 2.5,
  maxBuyers: 100,
  minBuyers: 3,
  maxSellRatioBps: 10_000,
  takeProfitBps: 500,
  stopLossBps: 3000,
  // Trailing stop off (arm di +100000% tidak pernah kena): pada dev window
  // trailing stop mengembalikan lebih banyak daripada yang diamankan, jadi
  // exit hanya TP / SL / batas waktu / creator dump.
  trailArmBps: 100_000,
  trailBps: 100_000,
  maxHoldSlots: 200,
  exitOnDevSell: true,
  skipDevSold: true,
  buySlippageBps: 10_000,
};

const LAMPORTS = 1_000_000_000n;
/** Curve fees on a sell: protocol 95 bps + creator 30 bps. */
const SELL_FEE_BPS = 125n;

interface Coin {
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's orders so far. */
  txPaid: bigint;
  /** Best sell value seen (lamports, after curve fees, before tx fee). */
  best: bigint;
}

const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  const stake = sol(p.stakeSol);
  const minBuy = sol(p.minBuySol);
  const minReal = sol(p.minRealSol);
  const maxReal = sol(p.maxRealSol);
  const minDevBuy = sol(p.minDevBuySol);
  const maxDevBuy = sol(p.maxDevBuySol);

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Read this batch's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            devBuy: 0n,
            buyers: new Set(),
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const amount = BigInt(e.sol_amount);
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += amount;
            if (isDev && e.slot === c.createSlot) c.devBuy += amount;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += amount;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Track fills: a filled buy opens a position record, a harness close
      // (client_id starting with '_') drops it.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first: take profit, stop loss, time limit, creator dump.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.stopLossBps))) exit = true;
          // Trailing stop: once the position has run up trailArmBps, bank
          // the move when it gives back trailBps from its best value.
          if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: young coins that pass the organic-launch filter.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (hasPending(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && p.skipDevSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < minReal || rq > maxReal) continue;
        if (c.devBuy < minDevBuy || c.devBuy > maxDevBuy) continue;
        if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (c.bought > 0n && (c.soldByOthers * BPS) / c.bought > BigInt(p.maxSellRatioBps)) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        open += 1;
      }
      return orders;
    },
  };
}
