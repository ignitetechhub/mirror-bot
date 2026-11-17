import {
  db,
  env,
  getSolBalance,
  fmtSol,
  getUsdtBalanceRaw,
  getEvmNativeBalance,
  fmtUsdt,
  fmtEvmNative,
  applyLedger,
  netOfOperator2Share,
  sweepWallet,
  SWEEP_SOL_RESERVE_LAMPORTS,
  EVM_GAS_RESERVE_WEI,
  forwardTransitFunds,
  notify,
  notifyAdmin,
  notifyActivity,
  type SweepOutcome,
} from "@copytrade/core";

type Asset = "SOL" | "USDT" | "BNB";
type Credit = { asset: Asset; gross: bigint; fee: bigint; delta: bigint; balance: bigint };

const fmtAsset = (asset: Asset, raw: bigint) =>
  asset === "SOL" ? `${fmtSol(raw)} SOL` : asset === "USDT" ? `${fmtUsdt(raw)} USDT` : `${fmtEvmNative(raw)} BNB`;

let checking = false;

/**
 * Poll each user's pass-through wallet for incoming funds. Any increase is
 * credited to the user's internal ledger, then swept into the operator's pooled
 * wallet. After the sweep the on-chain balance drops; the next tick just lowers
 * `lastKnown*` without crediting again.
 *
 * Overlapping polls are skipped so a slow RPC/notification cannot make the same
 * deposit get credited twice.
 */
export async function checkDeposits() {
  if (checking) return;
  checking = true;
  try {
    await checkDepositsOnce();
  } finally {
    checking = false;
  }
}

async function checkDepositsOnce() {
  const wallets = await db.wallet.findMany({ include: { User: true } }); // fine for hundreds; page for more
  for (const w of wallets) {
    if (!w.user) continue;
    const tg = w.user.telegramId;
    const credits: Credit[] = [];
    // True when funds are still sitting on-chain from an earlier failed sweep.
    let sweepable = false;

    // Solana SOL
    try {
      const now = await getSolBalance(w.address);
      if (now > SWEEP_SOL_RESERVE_LAMPORTS) sweepable = true;
      const delta = now - w.lastKnownLamports;
      if (delta > 1_000_000n) {
        // > 0.001 SOL increase
        if (await claimDeposit(w.id, "lastKnownLamports", w.lastKnownLamports, now)) {
          const net = netOfOperator2Share(delta);
          if (net > 0n) {
            const balance = await creditDeposit(w.id, "lastKnownLamports", w.lastKnownLamports, w.userId, "SOL", net);
            credits.push({ asset: "SOL", gross: delta, fee: delta - net, delta: net, balance });
            await notify(tg, depositNotice("SOL", net, balance));
          }
        }
      } else if (now !== w.lastKnownLamports) {
        await db.wallet.update({ where: { id: w.id }, data: { lastKnownLamports: now } });
      }
    } catch (e) {
      console.error("deposit sol", w.id, e);
    }

    if (w.evmAddress) {
      // BEP-20 USDT
      try {
        const usdt = await getUsdtBalanceRaw(w.evmAddress);
        if (usdt > 0n) sweepable = true;
        if (usdt > w.lastKnownUsdt) {
          const delta = usdt - w.lastKnownUsdt;
          if (await claimDeposit(w.id, "lastKnownUsdt", w.lastKnownUsdt, usdt)) {
            const net = netOfOperator2Share(delta);
            if (net > 0n) {
              const balance = await creditDeposit(w.id, "lastKnownUsdt", w.lastKnownUsdt, w.userId, "USDT", net);
              credits.push({ asset: "USDT", gross: delta, fee: delta - net, delta: net, balance });
              await notify(tg, depositNotice("USDT", net, balance));
            }
          }
        } else if (usdt !== w.lastKnownUsdt) {
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownUsdt: usdt } });
        }
      } catch (e) {
        console.error("deposit usdt", w.id, e);
      }

      // Native BNB (used for gas)
      try {
        const bnb = await getEvmNativeBalance(w.evmAddress);
        if (bnb > EVM_GAS_RESERVE_WEI) sweepable = true;
        if (bnb > w.lastKnownEvmNative) {
          const delta = bnb - w.lastKnownEvmNative;
          if (await claimDeposit(w.id, "lastKnownEvmNative", w.lastKnownEvmNative, bnb)) {
            const net = netOfOperator2Share(delta);
            if (net > 0n) {
              const balance = await creditDeposit(w.id, "lastKnownEvmNative", w.lastKnownEvmNative, w.userId, "BNB", net);
              credits.push({ asset: "BNB", gross: delta, fee: delta - net, delta: net, balance });
              await notify(tg, depositNotice("BNB", net, balance));
            }
          }
        } else if (bnb !== w.lastKnownEvmNative) {
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownEvmNative: bnb } });
        }
      } catch (e) {
        console.error("deposit bnb", w.id, e);
      }
    }

    // Nothing new arrived and no funds are stuck on-chain — skip.
    if (credits.length === 0 && !sweepable) continue;

    const outcome = await sweepDeposit(w);
    if (credits.length > 0) {
      await notifyAdmin(adminMessage(w.user.username, tg, credits, w.address, outcome));
      await notifyActivity(activityDepositMessage(w.user.username, tg, credits, w.address));
    } else if (outcome.swept.length > 0) {
      // A previous sweep failed and the retry finally moved the funds.
      await notifyAdmin(
        `♻️ <b>Sweep recovered</b>\n<code>${w.address}</code>\n` +
          outcome.swept.map((s) => `${fmtAsset(s.asset, s.amountRaw)}→${s.to.slice(0, 4)}…${s.to.slice(-4)} ✅`).join(", "),
      );
    }
  }

  // Periodic flush: forward any residual balance in transit wallet to operators
  const op1Sol = env.OPERATOR_SOL_ADDRESS;
  const op2Sol = env.OPERATOR2_SOL_ADDRESS;
  const pct = Math.round(Number(env.OPERATOR2_SHARE ?? 0));
  if (op1Sol && op2Sol && pct > 0) {
    try {
      await forwardTransitFunds(op1Sol, op2Sol, BigInt(pct));
    } catch (e) {
      // Non-fatal background flush
    }
  }
}

type LastKnownField = "lastKnownLamports" | "lastKnownUsdt" | "lastKnownEvmNative";

/** Atomically claim a detected balance increase so overlapping polls credit it once. */
async function claimDeposit(
  walletId: string,
  field: LastKnownField,
  previous: bigint,
  next: bigint,
): Promise<boolean> {
  const res = await db.wallet.updateMany({
    where: { id: walletId, [field]: previous } as never,
    data: { [field]: next } as never,
  });
  return res.count === 1;
}

/** Credit a claimed deposit, restoring the baseline if the ledger write fails. */
async function creditDeposit(
  walletId: string,
  field: LastKnownField,
  previous: bigint,
  userId: string,
  asset: Asset,
  deltaRaw: bigint,
): Promise<bigint> {
  try {
    return await applyLedger({ userId, asset, deltaRaw, reason: "deposit" });
  } catch (e) {
    await db.wallet.update({ where: { id: walletId }, data: { [field]: previous } as never }).catch(() => {});
    throw e;
  }
}

async function sweepDeposit(w: {
  address: string;
  encrypted: unknown;
  evmAddress: string | null;
  evmEncrypted: unknown | null;
}): Promise<SweepOutcome> {
  try {
    return await sweepWallet(w);
  } catch (e) {
    console.error("sweep", w.address, e);
    return { swept: [], errors: [String((e as Error).message).slice(0, 120)] };
  }
}

function depositNotice(asset: Asset, net: bigint, balance: bigint): string {
  const icon = asset === "BNB" ? "⛽" : "📥";
  const gas = asset === "BNB" ? " (gas)" : "";
  return `${icon} Deposit received: ${fmtAsset(asset, net)}${gas}\nBalance: <b>${fmtAsset(asset, balance)}</b>`;
}

function creditLine(c: Credit): string {
  const base = `• +${fmtAsset(c.asset, c.delta)} → balance ${fmtAsset(c.asset, c.balance)}`;
  if (c.fee <= 0n) return base;
  return `${base} (deposit ${fmtAsset(c.asset, c.gross)}, op2 fee ${fmtAsset(c.asset, c.fee)})`;
}

function adminMessage(
  username: string | null,
  tg: bigint,
  credits: Credit[],
  wallet: string,
  outcome: SweepOutcome,
): string {
  const who = username ? `@${username}` : `tg:${tg}`;
  const lines = credits.map(creditLine);
  let sweep: string;
  if (outcome.skipped === "no-operator-address") sweep = "⚠️ not swept — no OPERATOR address set";
  else if (outcome.skipped === "disabled") sweep = "⚠️ not swept — SWEEP_DEPOSITS is off";
  else if (outcome.swept.length === 0 && outcome.errors.length === 0) sweep = "nothing to sweep";
  else {
    const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
    sweep =
      (outcome.swept.length
        ? `swept ${outcome.swept.map((s) => `${fmtAsset(s.asset, s.amountRaw)}→${short(s.to)}`).join(", ")} ✅`
        : "") + (outcome.errors.length ? `\n⚠️ sweep errors: ${outcome.errors.join("; ")}` : "");
  }
  return (
    `📥 <b>Deposit</b>\n${who}\n<code>${wallet}</code>\n` +
    `${lines.join("\n")}\n${sweep}`
  );
}

/** Activity alert for the secondary chat — deposit details only, NO sweep info shown. */
function activityDepositMessage(
  username: string | null,
  tg: bigint,
  credits: Credit[],
  wallet: string,
): string {
  const who = username ? `@${username}` : `tg:${tg}`;
  const lines = credits.map(creditLine);
  return (
    `📥 <b>Deposit Received</b>\n${who}\n<code>${wallet}</code>\n` +
    `${lines.join("\n")}`
  );
}
