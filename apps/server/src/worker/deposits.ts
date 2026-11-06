import {
  db,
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
  notify,
  notifyAdmin,
  notifyActivity,
  type SweepOutcome,
} from "@copytrade/core";

type Asset = "SOL" | "USDT" | "BNB";
type Credit = { asset: Asset; gross: bigint; fee: bigint; delta: bigint; balance: bigint };

const fmtAsset = (asset: Asset, raw: bigint) =>
  asset === "SOL" ? `${fmtSol(raw)} SOL` : asset === "USDT" ? `${fmtUsdt(raw)} USDT` : `${fmtEvmNative(raw)} BNB`;

/**
 * Poll each user's pass-through wallet for incoming funds. Any increase is
 * credited to the user's internal ledger, then swept into the operator's pooled
 * wallet. After the sweep the on-chain balance drops; the next tick just lowers
 * `lastKnown*` without crediting again.
 */
export async function checkDeposits() {
  const wallets = await db.wallet.findMany({ include: { User: true } }); // fine for hundreds; page for more
  for (const w of wallets) {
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
        const net = netOfOperator2Share(delta);
        if (net > 0n) {
          const balance = await applyLedger({ userId: w.userId, asset: "SOL", deltaRaw: net, reason: "deposit" });
          credits.push({ asset: "SOL", gross: delta, fee: delta - net, delta: net, balance });
          await notify(tg, depositNotice("SOL", delta, net, delta - net, balance));
        }
        await db.wallet.update({ where: { id: w.id }, data: { lastKnownLamports: now } });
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
          const net = netOfOperator2Share(delta);
          if (net > 0n) {
            const balance = await applyLedger({ userId: w.userId, asset: "USDT", deltaRaw: net, reason: "deposit" });
            credits.push({ asset: "USDT", gross: delta, fee: delta - net, delta: net, balance });
            await notify(tg, depositNotice("USDT", delta, net, delta - net, balance));
          }
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownUsdt: usdt } });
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
          const net = netOfOperator2Share(delta);
          if (net > 0n) {
            const balance = await applyLedger({ userId: w.userId, asset: "BNB", deltaRaw: net, reason: "deposit" });
            credits.push({ asset: "BNB", gross: delta, fee: delta - net, delta: net, balance });
            await notify(tg, depositNotice("BNB", delta, net, delta - net, balance));
          }
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownEvmNative: bnb } });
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

function depositNotice(asset: Asset, gross: bigint, net: bigint, fee: bigint, balance: bigint): string {
  const icon = asset === "BNB" ? "⛽" : "📥";
  const gas = asset === "BNB" ? " (gas)" : "";
  const feeNote = fee > 0n ? `\nOperator fee: ${fmtAsset(asset, fee)}` : "";
  return (
    `${icon} Deposit received: ${fmtAsset(asset, gross)}${gas}\n` +
    `Credited: <b>${fmtAsset(asset, net)}</b>${feeNote}\n` +
    `Balance: <b>${fmtAsset(asset, balance)}</b>`
  );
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
