import { Keypair } from "@solana/web3.js";
import { db } from "./db";
import { encryptSecret, decryptSecret, type EncryptedSecret } from "./crypto";
import {
  getSolBalance,
  newWallet,
  sendSolMulti,
  SWEEP_SOL_RESERVE_LAMPORTS,
  type SolTransfer,
} from "./solana";

const KEY = "transit_sol_encrypted";

export interface TransitWallet {
  address: string;
  encrypted: EncryptedSecret;
}

/** Check if transit wallet is already initialized. */
export async function hasTransitWallet(): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: KEY } });
  return !!row;
}

/** Load transit wallet keypair, or null if not yet created. */
export async function getTransitWallet(): Promise<TransitWallet | null> {
  const row = await db.setting.findUnique({ where: { key: KEY } });
  if (!row) return null;
  const encrypted = JSON.parse(row.value) as EncryptedSecret;
  const kp = Keypair.fromSecretKey(decryptSecret(encrypted));
  const address = kp.publicKey.toBase58();
  return { address, encrypted };
}

/** Get or create transit wallet encrypted keypair stored in DB. */
export async function getOrCreateTransitWallet(): Promise<TransitWallet> {
  const existing = await getTransitWallet();
  if (existing) return existing;

  const w = newWallet();
  const encrypted = encryptSecret(w.secretKey);
  w.secretKey.fill(0);
  const value = JSON.stringify(encrypted);
  await db.setting.upsert({
    where: { key: KEY },
    update: { value },
    create: { key: KEY, value },
  });
  return { address: w.address, encrypted };
}

/** Get the public address of the transit wallet. */
export async function getTransitAddress(): Promise<string | null> {
  const tw = await getTransitWallet();
  return tw ? tw.address : null;
}

/** Get live balance of transit wallet. */
export async function getTransitBalance(): Promise<bigint> {
  const tw = await getTransitWallet();
  if (!tw) return 0n;
  return getSolBalance(tw.address);
}

/** Split `total` into [toOperator1, toOperator2]; single-element when no split. */
function split(total: bigint, pct: bigint): bigint[] {
  if (pct <= 0n) return [total];
  const to2 = (total * pct) / 100n;
  return [total - to2, to2];
}

let transitForwardingLock = false;

/**
 * Forward any available balance in the transit wallet to Operator 1 and Operator 2
 * according to the configured split.
 */
export async function forwardTransitFunds(
  op1Sol: string,
  op2Sol: string | undefined,
  pct: bigint,
): Promise<{ sig: string; transfers: SolTransfer[] } | null> {
  if (transitForwardingLock) {
    return null;
  }
  transitForwardingLock = true;
  try {
    const tw = await getOrCreateTransitWallet();
    const bal = await getSolBalance(tw.address);
    const reserve = SWEEP_SOL_RESERVE_LAMPORTS;
    const total = bal - reserve;
    if (total <= 0n) return null;

    const parts = split(total, pct);
    const transfers: SolTransfer[] = [];
    if (parts[0] > 0n) {
      transfers.push({ to: op1Sol, lamports: parts[0] });
    }
    if (parts[1] && parts[1] > 0n && op2Sol) {
      transfers.push({ to: op2Sol, lamports: parts[1] });
    }
    if (transfers.length === 0) return null;

    const sig = await sendSolMulti(tw.encrypted, transfers);
    return { sig, transfers };
  } finally {
    transitForwardingLock = false;
  }
}
