#!/usr/bin/env tsx
/**
 * Recover SPL USDC accidentally sent to user Solana deposit wallets and move it
 * to OPERATOR2_SOL_ADDRESS (or --to <address>).
 *
 * Defaults to DRY-RUN mode (read-only). Pass --execute to broadcast transactions.
 *
 * Usage:
 *   pnpm --filter server sweep-usdc
 *   pnpm --filter server sweep-usdc -- --wallet <SOL_ADDRESS>
 *   pnpm --filter server sweep-usdc -- --telegram-id <TG_ID> --execute
 *   pnpm --filter server sweep-usdc -- --username <TG_USER> --execute
 *   FEE_PAYER_SECRET=<BASE58_PRIVKEY> pnpm --filter server sweep-usdc -- --execute
 */

import { Keypair, PublicKey } from "@solana/web3.js";
import {
  db,
  connectDB,
  disconnectDB,
  env,
  USDC,
  conn,
  fmtSol,
  getSolBalance,
  scanMintAtasBatch,
  getAssociatedTokenAddress,
  sweepSplToken,
  keypairFromBase58,
  decryptSecret,
  decryptSecretKms,
  getPoolKeypair,
  getTransitWallet,
  type EncryptedSecret,
  type KmsEncryptedSecret,
} from "@copytrade/core";

const TX_FEE_BUFFER_LAMPORTS = 50_000n; // ~0.00005 SOL covers base + priority fees
const ATA_RENT_BUFFER_LAMPORTS = 2_100_000n; // ~0.0021 SOL covers ATA creation rent + tx fees

interface CliOptions {
  execute: boolean;
  closeAta: boolean;
  wallet?: string;
  telegramId?: bigint;
  username?: string;
  to?: string;
  feePayerSecret?: string;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    execute: false,
    closeAta: false,
    feePayerSecret: process.env.FEE_PAYER_SECRET?.trim() || undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--execute" || arg === "--yes") {
      opts.execute = true;
    } else if (arg === "--close-ata") {
      opts.closeAta = true;
    } else if (arg === "--wallet") {
      opts.wallet = argv[++i];
    } else if (arg === "--telegram-id") {
      const val = argv[++i];
      if (!val) throw new Error("--telegram-id requires a value");
      opts.telegramId = BigInt(val);
    } else if (arg === "--username") {
      const val = argv[++i];
      if (!val) throw new Error("--username requires a value");
      opts.username = val.replace(/^@/, "").toLowerCase();
    } else if (arg === "--to") {
      opts.to = argv[++i];
    } else if (arg === "--fee-payer-secret") {
      opts.feePayerSecret = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function formatTokenAmount(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(decimals, "0");
  return `${whole}.${frac}`;
}

async function decryptWalletKeypair(encRaw: unknown): Promise<Keypair> {
  const enc = encRaw as { v?: number };
  if (enc?.v === 2) {
    return Keypair.fromSecretKey(await decryptSecretKms(encRaw as KmsEncryptedSecret));
  }
  return Keypair.fromSecretKey(decryptSecret(encRaw as EncryptedSecret));
}

interface FeePayerCandidate {
  label: string;
  keypair: Keypair;
  balanceLamports: bigint;
}

async function loadExternalFeePayers(explicitSecret?: string): Promise<FeePayerCandidate[]> {
  const candidates: FeePayerCandidate[] = [];

  if (explicitSecret) {
    const kp = keypairFromBase58(explicitSecret);
    const balanceLamports = await getSolBalance(kp.publicKey.toBase58());
    candidates.push({ label: `FEE_PAYER_SECRET (${kp.publicKey.toBase58()})`, keypair: kp, balanceLamports });
  }

  try {
    const poolKp = await getPoolKeypair();
    if (poolKp) {
      const balanceLamports = await getSolBalance(poolKp.publicKey.toBase58());
      candidates.push({ label: `pool wallet (${poolKp.publicKey.toBase58()})`, keypair: poolKp, balanceLamports });
    }
  } catch (e) {
    console.warn("Could not inspect pool wallet for fee payment:", (e as Error).message);
  }

  try {
    const transit = await getTransitWallet();
    if (transit) {
      const transitKp = await decryptWalletKeypair(transit.encrypted);
      const balanceLamports = await getSolBalance(transit.address);
      candidates.push({ label: `transit wallet (${transit.address})`, keypair: transitKp, balanceLamports });
    }
  } catch (e) {
    console.warn("Could not inspect transit wallet for fee payment:", (e as Error).message);
  }

  return candidates;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: pnpm --filter server sweep-usdc -- [options]",
        "",
        "Options:",
        "  --execute                   Broadcast transactions (default: dry-run)",
        "  --wallet <address>          Only inspect/sweep a specific Solana deposit wallet",
        "  --telegram-id <id>          Only inspect/sweep a specific user's Telegram ID",
        "  --username <name>           Only inspect/sweep a specific Telegram username",
        "  --to <address>              Override destination (default: OPERATOR2_SOL_ADDRESS)",
        "  --fee-payer-secret <b58>    Base58 secret key to pay SOL fees / ATA rent",
        "  --close-ata                 Close emptied source USDC token account and reclaim rent",
      ].join("\n"),
    );
    return;
  }

  const destination = (opts.to ?? env.OPERATOR2_SOL_ADDRESS ?? "").trim();
  if (!destination) {
    throw new Error("OPERATOR2_SOL_ADDRESS is not set (or pass --to <address>)");
  }
  new PublicKey(destination); // validate base58 Solana address

  await connectDB();

  const externalFeePayers = await loadExternalFeePayers(opts.feePayerSecret);

  try {
    const wallets = await db.wallet.findMany({
      ...(opts.wallet ? { where: { address: opts.wallet } } : {}),
      include: { user: true },
    });

    const filtered = wallets.filter((w) => {
      if (opts.telegramId !== undefined && w.user?.telegramId !== opts.telegramId) return false;
      if (opts.username !== undefined && (w.user?.username ?? "").toLowerCase() !== opts.username) return false;
      return true;
    });

    console.log(`Mode: ${opts.execute ? "EXECUTE (live transactions)" : "DRY-RUN (no transactions sent)"}`);
    console.log(`Destination (OPERATOR2_SOL_ADDRESS): ${destination}`);
    console.log(`Scanning ${filtered.length} wallet(s) for Solana USDC (${USDC})...\n`);

    const ataExistsCache = new Map<string, boolean>();
    const hasDestAta = async (programId: string): Promise<boolean> => {
      if (ataExistsCache.has(programId)) return ataExistsCache.get(programId)!;
      const destAta = getAssociatedTokenAddress(destination, USDC, programId);
      const info = await conn.getAccountInfo(new PublicKey(destAta), "confirmed");
      const exists = info !== null;
      ataExistsCache.set(programId, exists);
      return exists;
    };

    let foundCount = 0;
    let sweptCount = 0;
    let errorCount = 0;

    const usdcByWallet = await scanMintAtasBatch(
      filtered.map((w) => w.address),
      USDC,
    );

    for (const w of filtered) {
      const accounts = usdcByWallet.get(w.address) ?? [];
      if (accounts.length === 0) continue;
      foundCount += 1;

      const totalRaw = accounts.reduce((sum, a) => sum + a.raw, 0n);
      const decimals = accounts[0].decimals;
      const usdcFormatted = formatTokenAmount(totalRaw, decimals);
      const who = w.user?.username
        ? `@${w.user.username} (tg:${w.user.telegramId})`
        : w.user
          ? `tg:${w.user.telegramId}`
          : `wallet:${w.id}`;

      const sourceSol = await getSolBalance(w.address);
      const missingAtas = await Promise.all(accounts.map((a) => hasDestAta(a.programId))).then((res) =>
        res.some((exists) => !exists),
      );
      const neededLamports = missingAtas ? ATA_RENT_BUFFER_LAMPORTS : TX_FEE_BUFFER_LAMPORTS;

      // Prefer explicit/external fee payer if provided, else source wallet if funded, else pool/transit wallet.
      let chosenPayer: FeePayerCandidate | null = null;
      let isSelfPaying = false;
      if (opts.feePayerSecret && externalFeePayers[0]) {
        if (externalFeePayers[0].balanceLamports >= neededLamports) {
          chosenPayer = externalFeePayers[0];
        } else {
          console.warn(
            `  ⚠️ Provided fee payer ${externalFeePayers[0].label} has only ${fmtSol(externalFeePayers[0].balanceLamports)} SOL (needs ${fmtSol(neededLamports)} SOL); checking fallbacks...`,
          );
        }
      }
      if (!chosenPayer && sourceSol >= neededLamports) {
        isSelfPaying = true;
      } else if (!chosenPayer) {
        chosenPayer = externalFeePayers.find((c) => c.balanceLamports >= neededLamports) ?? null;
      }

      const feePayerLabel = isSelfPaying
        ? `source wallet (${w.address}) (${fmtSol(sourceSol)} SOL)`
        : chosenPayer
          ? `${chosenPayer.label} (${fmtSol(chosenPayer.balanceLamports)} SOL)`
          : `NONE (need >= ${fmtSol(neededLamports)} SOL)`;

      console.log(`Found ${usdcFormatted} USDC in ${w.address} [${who}]`);
      console.log(
        `  Token accounts: ${accounts.length} | Source SOL: ${fmtSol(sourceSol)} SOL | Dest ATA exists: ${!missingAtas}`,
      );
      console.log(`  Fee payer: ${feePayerLabel}`);

      if (!opts.execute) {
        console.log(`  [dry-run] Would transfer ${usdcFormatted} USDC -> ${destination}\n`);
        continue;
      }

      if (!isSelfPaying && !chosenPayer) {
        console.error(
          `  ❌ Skipped: no fee payer with >= ${fmtSol(neededLamports)} SOL. ` +
            `Pass --fee-payer-secret <base58> (or FEE_PAYER_SECRET=...) or fund ${w.address} with ${fmtSol(neededLamports)} SOL.\n`,
        );
        errorCount += 1;
        continue;
      }

      const ownerKp = await decryptWalletKeypair(w.encrypted);
      try {
        const res = await sweepSplToken({
          owner: ownerKp,
          to: destination,
          mint: USDC,
          feePayer: isSelfPaying ? ownerKp : chosenPayer!.keypair,
          closeSourceAccounts: opts.closeAta,
        });

        if (res) {
          sweptCount += 1;
          ataExistsCache.clear(); // destination ATA now exists for subsequent wallets
          if (!isSelfPaying && chosenPayer) {
            chosenPayer.balanceLamports = await getSolBalance(chosenPayer.keypair.publicKey.toBase58());
          }
          console.log(`  ✅ Moved ${formatTokenAmount(res.totalRaw, res.decimals)} USDC -> ${destination}`);
          console.log(`  TX: https://solscan.io/tx/${res.sig}\n`);

          await db.auditLog
            .create({
              data: {
                userId: w.userId ?? null,
                action: "manual_usdc_sweep",
                meta: {
                  walletId: w.id,
                  from: w.address,
                  to: destination,
                  mint: USDC,
                  amountRaw: res.totalRaw.toString(),
                  amountUsdc: formatTokenAmount(res.totalRaw, res.decimals),
                  txSignature: res.sig,
                  feePayer: isSelfPaying ? w.address : chosenPayer!.keypair.publicKey.toBase58(),
                  closedAccounts: res.closedAccounts,
                },
              },
            })
            .catch(() => {});
        }
      } catch (e) {
        errorCount += 1;
        console.error(`  ❌ Transfer failed for ${w.address}:`, (e as Error).message, "\n");
      } finally {
        ownerKp.secretKey.fill(0);
      }
    }

    console.log(`Done. Wallets with USDC: ${foundCount}, Swept: ${sweptCount}, Errors: ${errorCount}`);
    if (foundCount > 0 && !opts.execute) {
      console.log(`Re-run with --execute to transfer the USDC to ${destination}.`);
    }
    if (errorCount > 0) process.exitCode = 1;
  } finally {
    for (const c of externalFeePayers) {
      c.keypair.secretKey.fill(0);
    }
    await disconnectDB();
  }
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(2);
});
