// Akun 3 launch scalper — Pump.fun Paper Sprint, instans azazex (11 Des 2026).
//
// Pendekatan: pada replay pump.fun, hampir semua koin mati muda, tetapi
// slot-slot pertama setelah sebuah launch menyimpan sinyal paling tajam.
// Bot ini hanya bertaruh kecil pada launch yang tampak organik, lalu
// keluar cepat. Empat tahap sweep lokal di atas dev window kit ini
// (sim.ts bawaan kit) yang menentukan angkanya:
//
//   tahap 1, pintu keluar: TP 10% / SL 30% / tahan 100 slot -> -0,034 SOL
//   tahap 2, ukuran/usia/pembeli: 0,2 SOL, usia <= 2, 3-10 pembeli -> +0,33
//   tahap 3, ukuran/pembeli/TP: 0,3 SOL, 3-100 pembeli, TP 7% -> +0,83
//   tahap 4, SL/tahan + jendela dev/real: SL 30%, tahan 200, dev 0,3-2,5,
//   real 1-100 -> +0,97; TP 5% dipilih setelah uji ketahanan (rata-rata
//   empat undian failed-tx +0,92, terburuk +0,88, fee 2x +0,49).
//   Verifikasi akhir dengan grade-local kit (--driver process):
//   Net PnL +0,9388 SOL, drawdown maks 1,18%, 330 fill, 142 koin,
//   interval 90% [0,287, 1,749] SOL, fee 2x +0,5083 SOL.
//   (result_sha256 tiap snapshot ada di COORDINATOR.md — sha berubah
//   setiap kali isi file berubah, jadi tidak ditulis di dalam repo.)
//
// Syarat masuk (semua harus lolos): creator menyetor 0,3-2,5 SOL miliknya
// di slot create; minimal 3 dompet berbeda selain creator sudah membeli;
// creator belum pernah menjual; cadangan real SOL kurva 1-100; keputusan
// diambil paling lambat 2 slot setelah CreateEvent. Satu posisi 0,3 SOL
// per koin (tetap tunduk pada batas 1% cadangan real per balasan).
// Keluar: TP +5%, SL -30%, batas tahan 200 slot, atau creator menjual
// saat posisi masih dipegang.
//
// Deterministik: tidak ada jam, tidak ada acak, tidak ada I/O. Semua
// keputusan hanya fungsi dari batch yang masuk, dan iterasi hanya pada
// map yang menjaga urutan sisipan, sehingga dua run pada data yang sama
// mengeluarkan order yang sama persis.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Usia termuda (slot sejak CreateEvent) saat koin boleh dibeli. */
  minAge: number;
  /** Usia tertua saat pembelian pertama masih boleh diputuskan. */
  maxAge: number;
  /** SOL yang ditargetkan per koin (tiap balasan tetap dibatasi 1% cadangan real). */
  stakeSol: number;
  /** Pembelian tunggal terkecil yang masih layak membayar biaya tx (SOL). */
  minBuySol: number;
  /** Jendela cadangan real SOL saat keputusan diambil. */
  minRealSol: number;
  maxRealSol: number;
  /** Pembelian creator sendiri di slot create (SOL): jendela. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Pembeli berbeda selain creator sebelum masuk, paling banyak. */
  maxBuyers: number;
  /** Pembeli berbeda selain creator sebelum masuk, paling sedikit. */
  minBuyers: number;
  /** Lamport dijual pihak lain / lamport dibeli, dalam bps, paling banyak. */
  maxSellRatioBps: number;
  /** Keluar saat posisi bernilai sekian di atas biayanya (bps). */
  takeProfitBps: number;
  /** Keluar saat posisi bernilai sekian di bawah biayanya (bps). */
  stopLossBps: number;
  /** Trailing stop: setelah naik setidaknya trailArmBps, keluar saat turun trailBps dari nilai terbaik. */
  trailArmBps: number;
  trailBps: number;
  /** Keluar setelah memegang selama sekian slot. */
  maxHoldSlots: number;
  /** Keluar saat creator menjual selagi posisi dipegang. */
  exitOnDevSell: boolean;
  /** Lewati koin yang creatornya sudah menjual sebelum masuk. */
  skipDevSold: boolean;
  /** Slippage yang diizinkan untuk pembelian (bps). */
  buySlippageBps: number;
}

// Angka final — diambil dari daerah datar grid sweep (TP 500 vs 700 dan
// SL 3000 vs 5000 hampir tidak berbeda), bukan dari satu sel terbaik.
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
  // Trailing stop dimatikan (arm di +100000% tidak pernah tersentuh): pada
  // dev window trailing stop lebih banyak mengembalikan cuan daripada
  // mengamankannya, jadi pintu keluar hanya TP / SL / batas waktu /
  // creator dump.
  trailArmBps: 100_000,
  trailBps: 100_000,
  maxHoldSlots: 200,
  exitOnDevSell: true,
  skipDevSold: true,
  buySlippageBps: 10_000,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Biaya kurva saat menjual: protokol 95 bps + creator 30 bps. */
const SELL_FEE_BPS = 125n;

interface Launch {
  createdAt: number;
  creator: Pubkey;
  creatorBuy: bigint;
  buyers: Set<Pubkey>;
  boughtLamports: bigint;
  soldByOthers: bigint;
  creatorSold: boolean;
  /** Jangan pernah beli lagi (sudah keluar, gugur seleksi, atau selesai). */
  closed: boolean;
}

interface Position {
  openedAt: number;
  /** Biaya tx yang sudah dibayar untuk order posisi ini. */
  txSpent: bigint;
  /** Nilai jual terbaik yang terlihat (lamport, setelah biaya kurva, sebelum biaya tx). */
  peak: bigint;
}

const toLamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

/** Hasil menjual `tokens` pada (vq, vt), setelah biaya kurva. */
function exitQuote(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, Position>();
  const exiting = new Set<Pubkey>();

  const target = toLamports(p.stakeSol);
  const floor = toLamports(p.minBuySol);
  const realLo = toLamports(p.minRealSol);
  const realHi = toLamports(p.maxRealSol);
  const devLo = toLamports(p.minDevBuySol);
  const devHi = toLamports(p.maxDevBuySol);

  function inFlight(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Serap event batch ini ke catatan tiap launch.
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          launches.set(ev.mint, {
            createdAt: ev.slot,
            creator: ev.creator,
            creatorBuy: 0n,
            buyers: new Set(),
            boughtLamports: 0n,
            soldByOthers: 0n,
            creatorSold: false,
            closed: false,
          });
        } else if (ev.event === 'TradeEvent') {
          const rec = launches.get(ev.mint);
          if (rec === undefined) continue;
          const size = BigInt(ev.sol_amount);
          const fromCreator = ev.user === rec.creator;
          if (ev.is_buy) {
            rec.boughtLamports += size;
            if (fromCreator && ev.slot === rec.createdAt) rec.creatorBuy += size;
            else if (!fromCreator) rec.buyers.add(ev.user);
          } else if (fromCreator) {
            rec.creatorSold = true;
          } else {
            rec.soldByOthers += size;
          }
        } else {
          const rec = launches.get(ev.mint);
          if (rec !== undefined) rec.closed = true;
        }
      }

      const orders: OrderInput[] = [];
      const perReply = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const quotes = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const mark of batch.marks) {
        quotes.set(mark.mint, {
          vq: BigInt(mark.virtual_quote_reserves),
          vt: BigInt(mark.virtual_token_reserves),
        });
      }

      // Lacak fill: pembelian yang terisi membuka catatan posisi, sedangkan
      // penutupan harness (client_id berawalan '_') menghapusnya.
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          open.delete(fill.mint);
          exiting.delete(fill.mint);
          continue;
        }
        const pos = open.get(fill.mint);
        if (fill.status !== 'rejected' && pos !== undefined) {
          pos.txSpent += BigInt(fill.tx_fee_lamports);
        }
        if (fill.side === 'buy' && fill.status === 'filled' && pos === undefined) {
          open.set(fill.mint, {
            openedAt: fill.slot,
            txSpent: BigInt(fill.tx_fee_lamports),
            peak: 0n,
          });
        }
      }
      for (const mint of [...exiting]) {
        if (!inFlight(state, mint, 'sell')) exiting.delete(mint);
      }
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !inFlight(state, mint, 'buy')) {
          open.delete(mint);
        }
      }

      // Pintu keluar dulu: take profit, stop loss, batas waktu, creator dump.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= perReply) break;
        if (exiting.has(mint)) continue;
        const rec = launches.get(mint);
        let track = open.get(mint);
        if (track === undefined) {
          track = { openedAt: state.slot, txSpent: txFee, peak: 0n };
          open.set(mint, track);
        }
        let quote = quotes.get(mint);
        if (quote === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          quote = {
            vq: curve.virtual_quote_reserves,
            vt: curve.virtual_token_reserves,
          };
        }
        const nowValue = exitQuote(pos.token_amount, quote.vq, quote.vt) - txFee;
        const cost = pos.cost_lamports + track.txSpent;
        if (nowValue > track.peak) track.peak = nowValue;
        let leave = false;
        if (cost > 0n) {
          if (nowValue * BPS >= cost * (BPS + BigInt(p.takeProfitBps))) leave = true;
          if (nowValue * BPS <= cost * (BPS - BigInt(p.stopLossBps))) leave = true;
          // Trailing stop: setelah posisi naik trailArmBps, amankan gerak
          // saat nilainya turun trailBps dari titik terbaiknya.
          if (
            track.peak * BPS >= cost * (BPS + BigInt(p.trailArmBps)) &&
            nowValue * BPS <= track.peak * (BPS - BigInt(p.trailBps))
          ) {
            leave = true;
          }
        }
        if (state.slot - track.openedAt >= p.maxHoldSlots) leave = true;
        if (rec !== undefined && p.exitOnDevSell && rec.creatorSold) leave = true;
        if (!leave) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        exiting.add(mint);
        if (rec !== undefined) rec.closed = true;
      }

      // Pintu masuk: koin muda yang lolos filter launch organik.
      let cashLeft = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const [mint, rec] of launches) {
        if (orders.length >= perReply) break;
        if (rec.closed) continue;
        const age = state.slot - rec.createdAt;
        if (age > p.maxAge) {
          rec.closed = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (openCount >= state.hello.caps.max_open_positions) continue;
        if (inFlight(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (rec.creatorSold && p.skipDevSold) {
          rec.closed = true;
          continue;
        }
        const realReserve = curve.real_quote_reserves;
        if (realReserve < realLo || realReserve > realHi) continue;
        if (rec.creatorBuy < devLo || rec.creatorBuy > devHi) continue;
        if (rec.buyers.size < p.minBuyers || rec.buyers.size > p.maxBuyers) continue;
        if (
          rec.boughtLamports > 0n &&
          (rec.soldByOthers * BPS) / rec.boughtLamports > BigInt(p.maxSellRatioBps)
        ) {
          continue;
        }
        const sizeCap = state.maxBuyLamports(mint);
        const size = target < sizeCap ? target : sizeCap;
        if (size < floor) continue;
        if (cashLeft < size + txFee) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: size,
          max_slippage_bps: p.buySlippageBps,
        });
        cashLeft -= size + txFee;
        openCount += 1;
      }
      return orders;
    },
  };
}
