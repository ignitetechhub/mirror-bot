import {
  Connection,
  Keypair,
  PublicKey,
  LAMPORTS_PER_SOL,
  Transaction,
  SystemProgram,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import bs58 from "bs58";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { decryptSecret, type EncryptedSecret } from "./crypto";

let _conn: Connection | null = null;

export function getConnection(): Connection {
  if (!_conn) {
    const url =
      process.env.SOLANA_RPC_URL ||
      process.env.HELIUS_RPC_URL ||
      "https://solana-rpc.publicnode.com";
    _conn = new Connection(url, "confirmed");
  }
  return _conn;
}

/**
 * Lazily-built connection. `conn.getBalance(...)` etc. work as normal, but the
 * underlying Connection is only created on first use so importing core does not
 * require a configured RPC URL.
 */
export const conn = new Proxy({} as Connection, {
  get(_target, prop) {
    const c = getConnection() as unknown as Record<string | symbol, unknown>;
    const value = c[prop];
    return typeof value === "function" ? value.bind(c) : value;
  },
});

export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const QUOTE_MINTS = new Set([WSOL, USDC, USDT]);

export const RESERVE_LAMPORTS = 10_000_000n; // keep 0.01 SOL for fees and new token account rent

export const fmtSol = (l: bigint | number) => (Number(l) / LAMPORTS_PER_SOL).toFixed(4);

export function newWallet() {
  const kp = Keypair.generate();
  return { address: kp.publicKey.toBase58(), secretKey: kp.secretKey };
}

export function loadKeypair(enc: EncryptedSecret): Keypair {
  return Keypair.fromSecretKey(decryptSecret(enc));
}

export async function getSolBalance(address: string): Promise<bigint> {
  return BigInt(await conn.getBalance(new PublicKey(address)));
}

export async function getTokenBalances(address: string) {
  const res = await conn.getParsedTokenAccountsByOwner(new PublicKey(address), {
    programId: TOKEN_PROGRAM_ID,
  });
  return res.value
    .map((a) => {
      const i = a.account.data.parsed.info;
      return {
        mint: i.mint as string,
        raw: BigInt(i.tokenAmount.amount),
        ui: i.tokenAmount.uiAmountString as string,
      };
    })
    .filter((t) => t.raw > 0n);
}

export async function getTokenBalanceRaw(owner: string, mint: string): Promise<bigint> {
  const res = await conn.getParsedTokenAccountsByOwner(new PublicKey(owner), {
    mint: new PublicKey(mint),
  });
  return res.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}

/** Base fee: 5,000 lamports per transaction signature. */
export const SOL_BASE_FEE_LAMPORTS = 5_000n;
/** Priority price used on sweep transactions (micro-lamports per compute unit). */
export const SWEEP_PRIORITY_MICRO_LAMPORTS = 25_000;
/**
 * Compute unit limit requested on sweep transactions. A native transfer costs
 * ~150 CU, so this is a generous ceiling; it only has to be high enough to
 * never run out, because the priority fee is charged on the requested limit.
 * Keep it small so sweeps don't overpay for unused compute.
 */
export const SWEEP_COMPUTE_UNIT_LIMIT = 10_000;

/**
 * Native SOL kept back when sweeping a pass-through wallet.
 *
 * This must equal the EXACT transaction fee. Leaving too little makes the
 * transfer fail with `custom program error: 0x1` (ResultWithNegativeLamports);
 * leaving an amount between 1 lamport and the rent-exempt minimum makes it fail
 * with "insufficient funds for rent" instead. The fee is the 5,000-lamport base
 * fee plus the priority fee (`microLamports * computeUnitLimit / 1e6`), so the
 * wallet ends the sweep at exactly 0 lamports and is cleaned up.
 */
export const SWEEP_SOL_RESERVE_LAMPORTS =
  SOL_BASE_FEE_LAMPORTS +
  (BigInt(SWEEP_PRIORITY_MICRO_LAMPORTS) * BigInt(SWEEP_COMPUTE_UNIT_LIMIT) + 999_999n) / 1_000_000n;

export interface SolTransfer {
  to: string;
  lamports: bigint;
}

/** Send native SOL from an encrypted custodial key to a single recipient. */
export async function sendSol(
  enc: EncryptedSecret,
  to: string,
  lamports: bigint,
): Promise<string> {
  return sendSolMulti(enc, [{ to, lamports }]);
}

/**
 * Send native SOL to one or multiple recipients in a SINGLE atomic transaction.
 * Sweeping everything in one tx allows the account to be swept cleanly to 0
 * lamports, avoiding Solana's rent-exemption violation ("insufficient funds for rent")
 * that happens when an intermediate transfer leaves an account below the rent threshold.
 */
export async function sendSolMulti(
  enc: EncryptedSecret,
  transfers: SolTransfer[],
): Promise<string> {
  const validTransfers = transfers.filter((t) => t.lamports > 0n);
  if (validTransfers.length === 0) throw new Error("No transfers to execute");

  const kp = loadKeypair(enc);
  try {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: kp.publicKey, blockhash, lastValidBlockHeight });

    // Pin the compute unit limit so the priority fee is deterministic and can be
    // reserved exactly (see SWEEP_SOL_RESERVE_LAMPORTS).
    tx.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: SWEEP_COMPUTE_UNIT_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: SWEEP_PRIORITY_MICRO_LAMPORTS }),
    );

    for (const t of validTransfers) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: kp.publicKey,
          toPubkey: new PublicKey(t.to),
          lamports: t.lamports,
        }),
      );
    }

    tx.sign(kp);
    const sig = bs58.encode(tx.signature!);
    await conn.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });

    try {
      await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      return sig;
    } catch (err: any) {
      // If confirmTransaction timed out or threw block height exceeded, poll
      // getSignatureStatus with searchTransactionHistory: true. On public RPCs,
      // transactions frequently finalize on-chain while websocket confirmations drop.
      for (let attempt = 0; attempt < 6; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const status = await conn.getSignatureStatus(sig, { searchTransactionHistory: true });
          if (
            status.value &&
            !status.value.err &&
            (status.value.confirmationStatus === "confirmed" || status.value.confirmationStatus === "finalized")
          ) {
            return sig;
          }
          if (status.value?.err) {
            throw new Error(`Transaction failed on-chain: ${JSON.stringify(status.value.err)}`);
          }
        } catch (e: any) {
          if (e.message?.startsWith("Transaction failed on-chain")) throw e;
        }
      }
      throw err;
    }
  } finally {
    kp.secretKey.fill(0);
  }
}
