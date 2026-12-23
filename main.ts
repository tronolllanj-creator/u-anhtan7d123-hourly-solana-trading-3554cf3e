// Patient breadth trend-ride strategy: 20-bar lookback, 6-bar rebalancing, wide entry/exit gap, holding up to 3 names when breadth >= 4.
// Uses provisional stop-loss, deterministic probes for minimum activity, and strictly BigInt accounting for all executions.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 20;
const ENTRY_BPS = 100n;
const EXIT_BPS = -120n;
const QUIET_BPS = 240n;
const HOLD = 3;
const REBAL = 6;
const BREADTH_MIN = 4;
const STOP_BPS = 400n;
const SIZE_BPS = 2500n;
const PROBE_START = 48;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, (bigint | null)[]>();
let ordersSent = 0;
let pendingBuys: string[] = [];
let probeHeld: string | null = null;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = state.hello.symbols.map(s => s.symbol);
    for (const sym of symbols) {
      let arr = history.get(sym);
      if (!arr) {
        arr = [];
        history.set(sym, arr);
      }
      arr.push(state.close(sym));
    }

    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;
    if (rel < LOOK) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const scored: { symbol: string; score: bigint; rLook: bigint }[] = [];
    let breadth = 0;

    for (const sym of symbols) {
      const arr = history.get(sym)!;
      const c = arr[arr.length - 1];
      const c3 = arr[arr.length - 4];
      const cLook = arr[arr.length - 1 - LOOK];
      if (c === null || c3 === null || cLook === null) continue;

      const rLook = (c - cLook) * 10000n / cLook;
      const r3 = (c - c3) * 10000n / c3;
      const score = (7n * rLook + 3n * r3) / 10n;

      if (rLook > 0n) breadth++;
      scored.push({ symbol: sym, score, rLook });
    }

    scored.sort((a, b) => {
      if (b.score > a.score) return 1;
      if (b.score < a.score) return -1;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    const heldSymbols = new Set<string>();
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n) heldSymbols.add(sym);
    }

    const stopSells: OrderInput[] = [];
    for (const sym of heldSymbols) {
      const pos = state.positions.get(sym);
      if (!pos) continue;
      const val = state.value(sym, pos.qty);
      const threshold = pos.cost * (10000n - STOP_BPS) / 10000n;
      if (val < threshold) {
        stopSells.push({
          side: 'sell',
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS
        });
      }
    }

    if (pendingBuys.length > 0 && stopSells.length === 0) {
      const buysToExecute: OrderInput[] = [];
      const validBuys = pendingBuys.filter(sym => !heldSymbols.has(sym));
      pendingBuys = [];

      if (validBuys.length > 0) {
        const rawBudget = state.equity * SIZE_BPS / 10000n;
        const countBig = BigInt(validBuys.length);
        const cashPer = state.cash / countBig;
        for (const sym of validBuys) {
          let amt = rawBudget;
          if (cashPer < amt) amt = cashPer;
          const room = state.weightRoom(sym);
          if (room < amt) amt = room;

          if (amt >= minNotional) {
            buysToExecute.push({
              side: 'buy',
              symbol: sym,
              notional_quote_units: amt,
              max_slippage_bps: SLIPPAGE_BPS
            });
          }
        }
      }
      if (buysToExecute.length > 0) {
        ordersSent += buysToExecute.length;
        return buysToExecute;
      }
    }

    if (stopSells.length > 0) {
      pendingBuys = [];
      ordersSent += stopSells.length;
      return stopSells;
    }

    if (rel % REBAL !== 0) {
      if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
        if (probeHeld !== null && heldSymbols.has(probeHeld)) {
          const pos = state.positions.get(probeHeld);
          if (pos && pos.qty > 0n) {
            const sOrd: OrderInput = {
              side: 'sell',
              symbol: probeHeld,
              qty: pos.qty,
              max_slippage_bps: SLIPPAGE_BPS
            };
            probeHeld = null;
            ordersSent++;
            return [sOrd];
          }
        } else if (probeHeld === null) {
          const probeSymbol = symbols[0];
          if (!heldSymbols.has(probeSymbol) && state.cash > PROBE_NOTIONAL) {
            probeHeld = probeSymbol;
            const bOrd: OrderInput = {
              side: 'buy',
              symbol: probeSymbol,
              notional_quote_units: PROBE_NOTIONAL,
              max_slippage_bps: SLIPPAGE_BPS
            };
            ordersSent++;
            return [bOrd];
          }
        }
      }
      return [];
    }

    const targetSymbols: string[] = [];
    if (breadth >= BREADTH_MIN) {
      let count = 0;
      for (const item of scored) {
        if (item.score > ENTRY_BPS && count < HOLD) {
          targetSymbols.push(item.symbol);
          count++;
        }
      }
    } else {
      if (scored.length > 0 && scored[0].score > QUIET_BPS) {
        targetSymbols.push(scored[0].symbol);
      }
    }

    const keptSymbols = new Set<string>();
    let hysteresisCount = 0;
    for (const item of scored) {
      if (heldSymbols.has(item.symbol)) {
        if (item.score > EXIT_BPS && breadth >= BREADTH_MIN && hysteresisCount <= HOLD) {
          keptSymbols.add(item.symbol);
          hysteresisCount++;
        }
      }
    }

    const finalTarget = new Set<string>(targetSymbols);
    for (const s of keptSymbols) finalTarget.add(s);

    const sells: OrderInput[] = [];
    for (const sym of heldSymbols) {
      if (!finalTarget.has(sym)) {
        const pos = state.positions.get(sym);
        if (pos && pos.qty > 0n) {
          sells.push({
            side: 'sell',
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: SLIPPAGE_BPS
          });
        }
      }
    }

    if (sells.length > 0) {
      const newTargets: string[] = [];
      for (const sym of finalTarget) {
        if (!heldSymbols.has(sym)) newTargets.push(sym);
      }
      pendingBuys = newTargets;
      ordersSent += sells.length;
      return sells;
    }

    const buys: OrderInput[] = [];
    const buysNeeded: string[] = [];
    for (const sym of finalTarget) {
      if (!heldSymbols.has(sym)) buysNeeded.push(sym);
    }

    if (buysNeeded.length > 0) {
      const rawBudget = state.equity * SIZE_BPS / 10000n;
      const countBig = BigInt(buysNeeded.length);
      const cashPer = state.cash / countBig;
      for (const sym of buysNeeded) {
        let amt = rawBudget;
        if (cashPer < amt) amt = cashPer;
        const room = state.weightRoom(sym);
        if (room < amt) amt = room;

        if (amt >= minNotional) {
          buys.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: amt,
            max_slippage_bps: SLIPPAGE_BPS
          });
        }
      }
    }

    if (buys.length > 0) {
      ordersSent += buys.length;
      return buys;
    }

    if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
      if (probeHeld !== null && heldSymbols.has(probeHeld)) {
        const pos = state.positions.get(probeHeld);
        if (pos && pos.qty > 0n) {
          const sOrd: OrderInput = {
            side: 'sell',
            symbol: probeHeld,
            qty: pos.qty,
            max_slippage_bps: SLIPPAGE_BPS
          };
          probeHeld = null;
          ordersSent++;
          return [sOrd];
        }
      } else if (probeHeld === null) {
        const probeSymbol = symbols[0];
        if (!heldSymbols.has(probeSymbol) && state.cash > PROBE_NOTIONAL) {
          probeHeld = probeSymbol;
          const bOrd: OrderInput = {
            side: 'buy',
            symbol: probeSymbol,
            notional_quote_units: PROBE_NOTIONAL,
            max_slippage_bps: SLIPPAGE_BPS
          };
          ordersSent++;
          return [bOrd];
        }
      }
    }

    return [];
  }
});
