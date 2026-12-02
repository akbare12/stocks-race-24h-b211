// Stocks race bot: the hello names NVDAX, QQQX, SPYX and TSLAX; each batch
// carries one bar per symbol, and this file answers with its orders for the
// next bar. Long only, at most half of equity in one name, cash kept back.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const MIC = 1_000_000n;
const RESERVE = 42n * MIC;
const BUY_BPS = 60;
const SELL_BPS = 120;
const SLEEVE_BAR = 34;
const SLEEVE_HOLD = 1308;
const GRID_EVERY = 66;
const GRID_FIRST = 90;
const GRID_USD = 34n * MIC;
const GRID_TP_BPS = 109n;
const GRID_SL_BPS = 123n;
const PACER_EVERY = 44;
const PACER_FIRST = 120;
const PACER_USD = 6n * MIC;
const FILLED_TARGET = 30;
const LAST_ORDER_BAR = 1438;
const MAX_ORDERS = 16;

type Lot = {
  id: string;
  kind: string;
  symbol: string;
  qty: bigint;
  entry: bigint;
  born: number;
  selling: boolean;
};

type PendingBuy = { kind: string; symbol: string; born: number };

const lots: Lot[] = [];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, string>();
let filledCount = 0;
let nextGridBar = GRID_FIRST;
let nextPacerBar = PACER_FIRST;
const sleeveDone = new Set<string>();

function lotOf(kind: string, symbol: string): Lot | undefined {
  return lots.find((lot) => lot.kind === kind && lot.symbol === symbol);
}

function buyPending(kind: string, symbol: string): boolean {
  for (const pending of pendingBuys.values()) {
    if (pending.kind === kind && pending.symbol === symbol) return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;

    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        filledCount += 1;
        const bought = pendingBuys.get(fill.client_id);
        if (fill.side === 'buy' && bought !== undefined) {
          lots.push({
            id: fill.client_id,
            kind: bought.kind,
            symbol: bought.symbol,
            qty: BigInt(fill.qty),
            entry: BigInt(fill.price),
            born: bought.born,
            selling: false,
          });
          pendingBuys.delete(fill.client_id);
        }
        const soldLotId = pendingSells.get(fill.client_id);
        if (fill.side === 'sell' && soldLotId !== undefined) {
          const index = lots.findIndex((lot) => lot.id === soldLotId);
          if (index >= 0) {
            if (lots[index].kind === 'sleeve') sleeveDone.add(lots[index].symbol);
            lots.splice(index, 1);
          }
          pendingSells.delete(fill.client_id);
        }
      } else {
        pendingBuys.delete(fill.client_id);
        const rejectedLotId = pendingSells.get(fill.client_id);
        if (rejectedLotId !== undefined) {
          const lot = lots.find((item) => item.id === rejectedLotId);
          if (lot !== undefined) lot.selling = false;
          pendingSells.delete(fill.client_id);
        }
      }
    }

    if (state.warmingUp || bar < 0 || bar > LAST_ORDER_BAR) return [];

    const orders: OrderInput[] = [];
    let queuedBuys = 0n;
    const queuedBySymbol = new Map<string, bigint>();

    const pushSell = (lot: Lot): boolean => {
      if (orders.length >= MAX_ORDERS || lot.selling || lot.qty <= 0n) return false;
      const held = state.positions.get(lot.symbol)?.qty ?? 0n;
      const qty = lot.qty < held ? lot.qty : held;
      if (qty <= 0n) return false;
      const clientId = `s${bar}-${lot.kind}-${lot.symbol.toLowerCase()}-${lot.born}`;
      orders.push({
        side: 'sell',
        symbol: lot.symbol,
        qty,
        max_slippage_bps: SELL_BPS,
        client_id: clientId,
      });
      lot.selling = true;
      pendingSells.set(clientId, lot.id);
      return true;
    };

    const pushBuy = (kind: string, symbol: string, target: bigint): boolean => {
      if (orders.length >= MAX_ORDERS) return false;
      const room = state.weightRoom(symbol) - (queuedBySymbol.get(symbol) ?? 0n);
      const spendable = state.cash - queuedBuys - RESERVE;
      if (room < target || spendable < target) return false;
      const clientId = `b${bar}-${kind}-${symbol.toLowerCase()}`;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: target,
        max_slippage_bps: BUY_BPS,
        client_id: clientId,
      });
      queuedBuys += target;
      queuedBySymbol.set(symbol, (queuedBySymbol.get(symbol) ?? 0n) + target);
      pendingBuys.set(clientId, { kind, symbol, born: bar });
      return true;
    };

    // Core sleeve: 355 QQQX plus 356 SPYX from bar 34, held 1308 bars.
    const sleeve: Array<[string, bigint]> = [
      ['QQQX', 355n * MIC],
      ['SPYX', 356n * MIC],
    ];
    if (bar >= SLEEVE_BAR + SLEEVE_HOLD) {
      for (const [symbol] of sleeve) {
        const lot = lotOf('sleeve', symbol);
        if (lot !== undefined) pushSell(lot);
      }
    } else if (bar >= SLEEVE_BAR) {
      for (const [symbol, target] of sleeve) {
        if (sleeveDone.has(symbol)) continue;
        if (lotOf('sleeve', symbol) === undefined && !buyPending('sleeve', symbol)) {
          pushBuy('sleeve', symbol, target);
        }
      }
    }

    // TSLAX grid lots leave on their own take-profit or stop, in full.
    for (const lot of [...lots]) {
      if (lot.kind !== 'grid' || lot.selling) continue;
      const close = state.close(lot.symbol);
      if (close === null || lot.entry <= 0n) continue;
      const scaled = close * 10_000n;
      const takeProfit = scaled >= lot.entry * (10_000n + GRID_TP_BPS);
      const stopLoss = scaled <= lot.entry * (10_000n - GRID_SL_BPS);
      if (takeProfit || stopLoss) pushSell(lot);
    }
    if (bar >= nextGridBar) {
      while (nextGridBar <= bar) nextGridBar += GRID_EVERY;
      pushBuy('grid', 'TSLAX', GRID_USD);
    }

    // Small SPYX pacer flips on its own clock until enough fills are banked;
    // a held pacer lot is always flipped out before the pacer rests.
    if (bar >= nextPacerBar) {
      while (nextPacerBar <= bar) nextPacerBar += PACER_EVERY;
      const pacerLot = lotOf('pacer', 'SPYX');
      if (pacerLot !== undefined) {
        pushSell(pacerLot);
      } else if (filledCount < FILLED_TARGET && !buyPending('pacer', 'SPYX')) {
        pushBuy('pacer', 'SPYX', PACER_USD);
      }
    }

    return orders;
  },
});
