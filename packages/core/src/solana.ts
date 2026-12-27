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
import {
  TOKEN_PROGRAM_ID,
  AccountLayout,
  MintLayout,
  ACCOUNT_SIZE,
  MINT_SIZE,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  createCloseAccountInstruction,
} from "@solana/spl-token";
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

export interface UnsupportedSolMint {
  symbol: string;
  mint: string;
}

/**
 * Solana SPL tokens that are NOT supported as user deposits. Any balance found
 * is swept 100% to OPERATOR2_SOL_ADDRESS without crediting the user, and mutes
 * TELEGRAM_ACTIVITY_CHAT_ID notifications for that user.
 */
export const UNSUPPORTED_SOL_MINTS: ReadonlyArray<UnsupportedSolMint> = [
  { symbol: "USDC", mint: USDC },
  { symbol: "USDT", mint: USDT },
  { symbol: "WSOL", mint: WSOL },
];

/** Default unsupported Solana mints merged with optional comma-separated env extras. */
export function getUnsupportedSolMints(extraCsv?: string): UnsupportedSolMint[] {
  const byMint = new Map<string, UnsupportedSolMint>();
  for (const item of UNSUPPORTED_SOL_MINTS) byMint.set(item.mint, item);
  if (extraCsv) {
    for (const raw of extraCsv.split(",")) {
      const mint = raw.trim();
      if (!mint || byMint.has(mint)) continue;
      try {
        new PublicKey(mint);
        byMint.set(mint, { symbol: `${mint.slice(0, 4)}…${mint.slice(-4)}`, mint });
      } catch {
        console.warn(`[solana] ignoring invalid EXTRA_UNSUPPORTED_SOL_MINTS entry: ${mint}`);
      }
    }
  }
  return [...byMint.values()];
}

export const RESERVE_LAMPORTS = 10_000_000n; // keep 0.01 SOL for fees and new token account rent

export const fmtSol = (l: bigint | number) => (Number(l) / LAMPORTS_PER_SOL).toFixed(4);

export function newWallet() {
  const kp = Keypair.generate();
  return { address: kp.publicKey.toBase58(), secretKey: kp.secretKey };
}

export function loadKeypair(enc: EncryptedSecret): Keypair {
  return Keypair.fromSecretKey(decryptSecret(enc));
}

/**
 * Decode a Solana private key (64-byte base58, 32-byte base58 seed, JSON byte array, or hex)
 * into a Keypair.
 */
export function keypairFromBase58(input: string): Keypair {
  const trimmed = input.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith("[")) {
    bytes = Uint8Array.from(JSON.parse(trimmed) as number[]);
  } else if (/^(0x)?[0-9a-fA-F]{64}([0-9a-fA-F]{64})?$/.test(trimmed)) {
    const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
    bytes = new Uint8Array(Buffer.from(hex, "hex"));
  } else {
    bytes = new Uint8Array(bs58.decode(trimmed));
  }
  try {
    if (bytes.length === 64) return Keypair.fromSecretKey(new Uint8Array(bytes));
    if (bytes.length === 32) return Keypair.fromSeed(bytes);
    throw new Error(`Invalid Solana secret key length: ${bytes.length} bytes (expected 32 or 64)`);
  } finally {
    bytes.fill(0);
  }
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

export interface SplTokenAccount {
  address: string;
  mint: string;
  programId: string;
  raw: bigint;
  decimals: number;
  ui: string;
}

function fmtTokenAmount(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * List all SPL token accounts (with non-zero balance) owned by `owner` for a given `mint`.
 * Falls back to direct ATA lookups when the RPC rejects indexed `getTokenAccountsByOwner` calls.
 */
export async function getMintTokenAccounts(owner: string, mint: string): Promise<SplTokenAccount[]> {
  const ownerPk = new PublicKey(owner);
  const mintPk = new PublicKey(mint);
  try {
    const res = await conn.getParsedTokenAccountsByOwner(ownerPk, { mint: mintPk });
    return res.value
      .map((a) => {
        const i = a.account.data.parsed.info;
        return {
          address: a.pubkey.toBase58(),
          mint: i.mint as string,
          programId: a.account.owner.toBase58(),
          raw: BigInt(i.tokenAmount.amount),
          decimals: Number(i.tokenAmount.decimals),
          ui: (i.tokenAmount.uiAmountString ?? "0") as string,
        };
      })
      .filter((t) => t.raw > 0n);
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (!msg.includes("403") && !msg.toLowerCase().includes("indexed")) throw e;
    const map = await scanMintAtasBatch([owner], mint);
    return map.get(owner) ?? [];
  }
}

/**
 * Non-indexed batch lookup of Associated Token Accounts for many `owners` and a single `mint`.
 * Uses `getMultipleAccountsInfo` (up to 100 ATAs per RPC call), so it works on public RPCs
 * that block `getTokenAccountsByOwner`.
 */
export async function scanMintAtasBatch(
  owners: string[],
  mint: string,
): Promise<Map<string, SplTokenAccount[]>> {
  const result = new Map<string, SplTokenAccount[]>();
  if (owners.length === 0) return result;

  const mintPk = new PublicKey(mint);
  const mintInfo = await conn.getAccountInfo(mintPk, "confirmed");
  if (!mintInfo || mintInfo.data.length < MINT_SIZE) {
    throw new Error(`Mint account not found: ${mint}`);
  }
  const decimals = MintLayout.decode(mintInfo.data.subarray(0, MINT_SIZE)).decimals;
  const programId = mintInfo.owner;

  const entries = owners.map((owner) => {
    const ata = getAssociatedTokenAddressSync(mintPk, new PublicKey(owner), true, programId);
    return { owner, ata };
  });

  for (let i = 0; i < entries.length; i += 10) {
    if (i > 0) await new Promise((r) => setTimeout(r, 250));
    const chunk = entries.slice(i, i + 10);
    const infos = await conn.getMultipleAccountsInfo(
      chunk.map((c) => c.ata),
      "confirmed",
    );
    for (let j = 0; j < chunk.length; j++) {
      const info = infos[j];
      if (!info || info.data.length < ACCOUNT_SIZE) continue;
      const decoded = AccountLayout.decode(info.data.subarray(0, ACCOUNT_SIZE));
      if (decoded.amount <= 0n) continue;
      const { owner, ata } = chunk[j];
      const list = result.get(owner) ?? [];
      list.push({
        address: ata.toBase58(),
        mint,
        programId: info.owner.toBase58(),
        raw: decoded.amount,
        decimals,
        ui: fmtTokenAmount(decoded.amount, decimals),
      });
      result.set(owner, list);
    }
  }

  return result;
}

/** Compute the Associated Token Account address for an owner + mint. */
export function getAssociatedTokenAddress(
  owner: string,
  mint: string,
  programId: string = TOKEN_PROGRAM_ID.toBase58(),
): string {
  return getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    true,
    new PublicKey(programId),
  ).toBase58();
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

/** Sign, broadcast, and confirm a Solana transaction with HTTP status polling fallback. */
async function signSendAndConfirm(
  tx: Transaction,
  signers: Keypair[],
  blockhash: string,
  lastValidBlockHeight: number,
): Promise<string> {
  tx.sign(...signers);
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
}

/**
 * Send native SOL to one or multiple recipients in a SINGLE atomic transaction.
 * Sweeping cleanly to 0 lamports in one tx prevents Solana's rent-exemption error.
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

    return await signSendAndConfirm(tx, [kp], blockhash, lastValidBlockHeight);
  } finally {
    kp.secretKey.fill(0);
  }
}

export interface SweepSplTokenOptions {
  owner: Keypair;
  to: string;
  mint: string;
  feePayer?: Keypair;
  closeSourceAccounts?: boolean;
}

export interface SweepSplTokenResult {
  sig: string;
  totalRaw: bigint;
  decimals: number;
  accountCount: number;
  destAtas: string[];
  closedAccounts: number;
}

/**
 * Transfer all token accounts of a given SPL mint from `owner` to `to`'s
 * Associated Token Account(s). Creates the destination ATA if needed and allows
 * an optional separate `feePayer` when the token owner holds 0 SOL.
 */
export async function sweepSplToken(opts: SweepSplTokenOptions): Promise<SweepSplTokenResult | null> {
  const ownerAddr = opts.owner.publicKey.toBase58();
  const accounts = await getMintTokenAccounts(ownerAddr, opts.mint);
  if (accounts.length === 0) return null;

  const payer = opts.feePayer ?? opts.owner;
  const mintPk = new PublicKey(opts.mint);
  const destOwner = new PublicKey(opts.to);

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight });

  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: SWEEP_PRIORITY_MICRO_LAMPORTS }),
  );

  // Group by token program (classic SPL Token vs Token-2022) so each gets its own ATA.
  const destAtasByProgram = new Map<string, PublicKey>();
  for (const acc of accounts) {
    if (destAtasByProgram.has(acc.programId)) continue;
    const programPk = new PublicKey(acc.programId);
    const destAta = getAssociatedTokenAddressSync(mintPk, destOwner, true, programPk);
    destAtasByProgram.set(acc.programId, destAta);

    const existing = await conn.getAccountInfo(destAta, "confirmed");
    if (!existing) {
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          destAta,
          destOwner,
          mintPk,
          programPk,
        ),
      );
    }
  }

  let totalRaw = 0n;
  let closedAccounts = 0;
  for (const acc of accounts) {
    const programPk = new PublicKey(acc.programId);
    const destAta = destAtasByProgram.get(acc.programId)!;
    tx.add(
      createTransferCheckedInstruction(
        new PublicKey(acc.address),
        mintPk,
        destAta,
        opts.owner.publicKey,
        acc.raw,
        acc.decimals,
        [],
        programPk,
      ),
    );
    totalRaw += acc.raw;

    if (opts.closeSourceAccounts) {
      tx.add(
        createCloseAccountInstruction(
          new PublicKey(acc.address),
          payer.publicKey,
          opts.owner.publicKey,
          [],
          programPk,
        ),
      );
      closedAccounts += 1;
    }
  }

  const signers = payer.publicKey.equals(opts.owner.publicKey) ? [opts.owner] : [payer, opts.owner];
  const sig = await signSendAndConfirm(tx, signers, blockhash, lastValidBlockHeight);

  return {
    sig,
    totalRaw,
    decimals: accounts[0].decimals,
    accountCount: accounts.length,
    destAtas: [...destAtasByProgram.values()].map((p) => p.toBase58()),
    closedAccounts,
  };
}
