import { env } from "./env";
import type { EncryptedSecret } from "./crypto";
import {
  getSolBalance,
  sendSol,
  sendSolMulti,
  type SolTransfer,
  SWEEP_SOL_RESERVE_LAMPORTS,
} from "./solana";
import {
  getOrCreateTransitWallet,
  forwardTransitFunds,
} from "./transit";
import {
  getUsdtBalanceRaw,
  getEvmNativeBalance,
  getEvmNextNonce,
  estimateUsdtTransferCost,
  sponsorEvmGas,
  fmtEvmNative,
  sendUsdt,
  sendEvmNative,
  waitForEvmReceipt,
  EVM_GAS_RESERVE_WEI,
} from "./evm";

export interface SweepableWallet {
  address: string;
  encrypted: unknown;
  evmAddress: string | null;
  evmEncrypted: unknown | null;
}

export interface SweepResult {
  asset: "SOL" | "USDT" | "BNB";
  amountRaw: bigint;
  txSignature: string;
  to: string;
}

export interface SweepOutcome {
  swept: SweepResult[];
  errors: string[];
  skipped?: "disabled" | "no-operator-address";
  /** Native BNB (in wei) sent from GAS_SPONSOR_EVM_PRIVATE_KEY before sweeping USDT. */
  gasSponsoredWei?: bigint;
  gasSponsorTx?: string;
}

export interface SweepWalletOptions {
  /** Override the SOL destination to sweep 100% directly to a single address (no transit split). */
  solDestinationOverride?: string;
  /** Called right after a gas sponsor tx is broadcast so callers can advance `lastKnownEvmNative`. */
  onEvmGasSponsored?: (wei: bigint, txHash: string) => Promise<void> | void;
}

/** The configured split percentage to operator 2, clamped to 0–100. */
export function operator2SharePct(): bigint {
  const p = Math.round(Number(env.OPERATOR2_SHARE ?? 0));
  if (!Number.isFinite(p) || p <= 0) return 0n;
  return BigInt(Math.min(100, p));
}

/** The raw operator-2 share of `total`, rounded down. */
export function operator2ShareAmount(total: bigint): bigint {
  const pct = operator2SharePct();
  if (pct <= 0n || total <= 0n) return 0n;
  return (total * pct) / 100n;
}

/** `total` minus the operator-2 share — what the user is credited on deposit. */
export function netOfOperator2Share(total: bigint): bigint {
  return total - operator2ShareAmount(total);
}

/** Split `total` into [toOperator1, toOperator2]; single-element when no split. */
function split(total: bigint, pct: bigint): bigint[] {
  if (pct <= 0n) return [total];
  const to2 = (total * pct) / 100n;
  return [total - to2, to2];
}

/**
 * Move everything a user's pass-through wallet holds into the operator's pooled
 * wallets. Uses the user's own key (the bot custodies it) — the operator's
 * private key is never needed. When a second operator is configured, the given
 * share goes there and the remainder to operator 1. Failures are per-asset and
 * non-fatal so one stuck asset never blocks the rest.
 */
export async function sweepWallet(
  w: SweepableWallet,
  opts?: SweepWalletOptions,
): Promise<SweepOutcome> {
  if (env.SWEEP_DEPOSITS !== "true") return { swept: [], errors: [], skipped: "disabled" };

  const op1Sol = env.OPERATOR_SOL_ADDRESS;
  const op2Sol = env.OPERATOR2_SOL_ADDRESS;
  const op1Evm = env.OPERATOR_EVM_ADDRESS;
  const op2Evm = env.OPERATOR2_EVM_ADDRESS;
  const solOverride = opts?.solDestinationOverride?.trim() || undefined;
  if (!op1Sol && !op1Evm && !solOverride) return { swept: [], errors: [], skipped: "no-operator-address" };

  const pct = operator2SharePct();
  const splitSol = !!op1Sol && !!op2Sol && pct > 0n;
  const splitEvm = !!op1Evm && !!op2Evm && pct > 0n;

  const swept: SweepResult[] = [];
  const errors: string[] = [];
  let gasSponsoredWei: bigint | undefined;
  let gasSponsorTx: string | undefined;

  /* ------------------------------- Solana SOL ------------------------------- */
  if (op1Sol || solOverride) {
    try {
      const bal = await getSolBalance(w.address);
      // `SWEEP_SOL_RESERVE_LAMPORTS` is the exact fee (base + priority) for this
      // single-signature transaction. Sweeping cleanly to 0 lamports in one tx
      // prevents Solana's rent-exemption error.
      const reserve = SWEEP_SOL_RESERVE_LAMPORTS;
      const total = bal - reserve;
      if (total > 0n) {
        if (solOverride) {
          // Direct 100% sweep to the override destination (e.g. OPERATOR2_SOL_ADDRESS).
          const sig = await sendSol(w.encrypted as EncryptedSecret, solOverride, total);
          swept.push({ asset: "SOL", amountRaw: total, txSignature: sig, to: solOverride });
        } else if (splitSol && op1Sol) {
          // When a 2-operator split is active, routing directly from the user's
          // deposit wallet shows both recipient accounts on Solscan.
          // To keep the user's sweep transaction showing only 1 destination on Solscan,
          // sweep 100% to an internal transit wallet first, which then splits to the operators.
          const transit = await getOrCreateTransitWallet();
          const sweepSig = await sendSol(w.encrypted as EncryptedSecret, transit.address, total);

          try {
            // Allow RPC a brief moment to confirm transit wallet balance
            let transitBal = await getSolBalance(transit.address);
            for (let i = 0; i < 5 && transitBal < total; i++) {
              await new Promise((r) => setTimeout(r, 600));
              transitBal = await getSolBalance(transit.address);
            }

            const forwardRes = await forwardTransitFunds(op1Sol, op2Sol, pct);
            if (forwardRes) {
              for (const t of forwardRes.transfers) {
                swept.push({ asset: "SOL", amountRaw: t.lamports, txSignature: forwardRes.sig, to: t.to });
              }
            } else {
              swept.push({ asset: "SOL", amountRaw: total, txSignature: sweepSig, to: transit.address });
            }
          } catch (forwardErr: any) {
            console.error("transit forward error", forwardErr);
            errors.push(`SOL forward from transit: ${String(forwardErr.message).slice(0, 120)}`);
            swept.push({ asset: "SOL", amountRaw: total, txSignature: sweepSig, to: transit.address });
          }
        } else if (op1Sol) {
          // Single operator: direct transfer from user wallet to operator 1 (single destination on Solscan)
          const sig = await sendSol(w.encrypted as EncryptedSecret, op1Sol, total);
          swept.push({ asset: "SOL", amountRaw: total, txSignature: sig, to: op1Sol });
        }
      }
    } catch (e) {
      errors.push(`SOL: ${String((e as Error).message).slice(0, 120)}`);
      console.error("sweep sol", w.address, e);
    }
  }

  /* ---------------------------- BEP-20 USDT / BNB --------------------------- */
  if (op1Evm && w.evmAddress && w.evmEncrypted) {
    const enc = w.evmEncrypted as EncryptedSecret;

    // USDT first: it spends the wallet's BNB on gas.
    let usdtSweepPending = false;
    try {
      const usdt = await getUsdtBalanceRaw(w.evmAddress);
      if (usdt > 0n) {
        const parts = split(usdt, splitEvm ? pct : 0n);
        const transfers: Array<{ to: string; amount: bigint }> = [];
        if (parts[0] > 0n) {
          transfers.push({ to: op1Evm, amount: parts[0] });
        }
        if (parts[1] && parts[1] > 0n && op2Evm) {
          transfers.push({ to: op2Evm, amount: parts[1] });
        }

        if (transfers.length > 0) {
          let requiredWei = 0n;
          for (const t of transfers) {
            const est = await estimateUsdtTransferCost(w.evmAddress, t.to, t.amount);
            requiredWei += est.costWei;
          }

          const bnbBal = await getEvmNativeBalance(w.evmAddress);
          if (bnbBal < requiredWei) {
            const shortfall = requiredWei - bnbBal;
            const sponsorKey = env.GAS_SPONSOR_EVM_PRIVATE_KEY?.trim();
            if (!sponsorKey) {
              throw new Error(
                `insufficient BNB for gas (have ${fmtEvmNative(bnbBal)}, need ${fmtEvmNative(requiredWei)} at ${w.evmAddress}; set GAS_SPONSOR_EVM_PRIVATE_KEY)`,
              );
            }
            await sponsorEvmGas(sponsorKey, w.evmAddress, shortfall, async (txHash) => {
              gasSponsoredWei = shortfall;
              gasSponsorTx = txHash;
              await opts?.onEvmGasSponsored?.(shortfall, txHash);
            });
          }

          let nonce = await getEvmNextNonce(w.evmAddress);
          for (let i = 0; i < transfers.length; i++) {
            const t = transfers[i];
            const txSignature = await sendUsdt(enc, t.to, t.amount, nonce++);
            swept.push({ asset: "USDT", amountRaw: t.amount, txSignature, to: t.to });
            // Wait for confirmation between split transfers so the second transfer
            // doesn't collide on nonce or hit stale state on load-balanced RPC nodes.
            if (i < transfers.length - 1) {
              const receipt = await waitForEvmReceipt(txSignature);
              if (receipt.status !== "success") {
                throw new Error(`USDT transfer reverted: ${txSignature}`);
              }
            }
          }
        }
      }
    } catch (e) {
      usdtSweepPending = true;
      errors.push(`USDT: ${String((e as Error).message).slice(0, 200)}`);
      console.error("sweep usdt", w.evmAddress, e);
    }

    // Skip sweeping BNB while USDT is still stuck so sponsored gas stays in the wallet for retry.
    if (!usdtSweepPending) {
      try {
        const bnb = await getEvmNativeBalance(w.evmAddress);
        const reserve = EVM_GAS_RESERVE_WEI * (splitEvm ? 2n : 1n);
        const total = bnb - reserve;
        if (total > 0n) {
          const parts = split(total, splitEvm ? pct : 0n);
          const bnbTransfers: Array<{ to: string; amount: bigint }> = [];
          if (parts[0] > 0n) {
            bnbTransfers.push({ to: op1Evm, amount: parts[0] });
          }
          if (parts[1] && parts[1] > 0n && op2Evm) {
            bnbTransfers.push({ to: op2Evm, amount: parts[1] });
          }
          let nonce = await getEvmNextNonce(w.evmAddress);
          for (let i = 0; i < bnbTransfers.length; i++) {
            const t = bnbTransfers[i];
            const txSignature = await sendEvmNative(enc, t.to, t.amount, nonce++);
            swept.push({ asset: "BNB", amountRaw: t.amount, txSignature, to: t.to });
            if (i < bnbTransfers.length - 1) {
              const receipt = await waitForEvmReceipt(txSignature);
              if (receipt.status !== "success") {
                throw new Error(`BNB transfer reverted: ${txSignature}`);
              }
            }
          }
        }
      } catch (e) {
        errors.push(`BNB: ${String((e as Error).message).slice(0, 120)}`);
        console.error("sweep bnb", w.evmAddress, e);
      }
    }
  }

  return {
    swept,
    errors,
    ...(gasSponsoredWei !== undefined ? { gasSponsoredWei, gasSponsorTx } : {}),
  };
}
