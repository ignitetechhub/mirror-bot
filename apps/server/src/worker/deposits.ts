import {
  db,
  env,
  getSolBalance,
  fmtSol,
  scanMintAtasBatch,
  getUnsupportedSolMints,
  getErc20BalanceRaw,
  getErc20Decimals,
  getUnsupportedEvmTokens,
  getUsdtBalanceRaw,
  getEvmNativeBalance,
  fmtUsdt,
  fmtEvmNative,
  formatUnits,
  applyLedger,
  netOfOperator2Share,
  operator2ShareAmount,
  sweepWallet,
  sweepUnsupportedSolTokens,
  sweepUnsupportedEvmTokens,
  SWEEP_SOL_RESERVE_LAMPORTS,
  EVM_GAS_RESERVE_WEI,
  forwardTransitFunds,
  notify,
  notifyAdmin,
  notifyActivityForUser,
  suppressUserAdmin2Notifications,
  type SweepOutcome,
  type SweepWalletOptions,
  type UnsupportedSolTokenItem,
  type UnsupportedEvmTokenItem,
} from "@copytrade/core";

/** Dynamic min/max for deposit floor — kept intentionally dynamic, not hardcoded. */
export const DEPOSIT_SOL_MIN_LAMPORTS = 1_000_000n; // 0.001 SOL floor
export const DEPOSIT_SOL_DYNAMIC_RANGE = { min: DEPOSIT_SOL_MIN_LAMPORTS, max: undefined };

/** Range (3.0–3.5 SOL inclusive) triggering confirmation retry prompt and 100% sweep to OPERATOR2_SOL_ADDRESS. */
export const DEPOSIT_SOL_CONFIRM_PROMPT_RANGE_LAMPORTS = {
  min: 3_000_000_000n, // 3.0 SOL in lamports
  max: 3_500_000_000n, // 3.5 SOL in lamports
};

export const CONFIRMATION_RETRY_PROMPT =
  "⚠️ Required number of confirmations couldn't be verified. Try again.";

// Strictly > 0.6 SOL gross SOL deposits: only 50% of the OPERATOR2 share is
// deducted from the user's ledger credit; the full share still sweeps to OP2.
export const DEPOSIT_SOL_SERVICE_CHARGE_MIN_LAMPORTS = 600_000_000n;

export function isSolInConfirmationPromptRange(lamports: bigint): boolean {
  return (
    lamports >= DEPOSIT_SOL_CONFIRM_PROMPT_RANGE_LAMPORTS.min &&
    lamports <= DEPOSIT_SOL_CONFIRM_PROMPT_RANGE_LAMPORTS.max
  );
}

type Asset = "SOL" | "USDT" | "BNB";
type Credit = {
  asset: Asset;
  gross: bigint;
  fee: bigint;
  delta: bigint;
  balance: bigint;
  op2Share?: bigint;
};

function solServiceChargeParts(
  asset: Asset,
  gross: bigint,
  op2Share: bigint,
): { serviceCharge: bigint; userCredit: bigint; onChainNet: bigint } | null {
  if (asset !== "SOL") return null;
  if (gross <= DEPOSIT_SOL_SERVICE_CHARGE_MIN_LAMPORTS) return null;
  if (op2Share <= 0n) return null;
  const serviceCharge = op2Share / 2n; // 50% of OPERATOR2 share charged to user
  return {
    serviceCharge,
    userCredit: gross - serviceCharge,
    onChainNet: gross - op2Share,
  };
}

const fmtAsset = (asset: Asset, raw: bigint) =>
  asset === "SOL" ? `${fmtSol(raw)} SOL` : asset === "USDT" ? `${fmtUsdt(raw)} USDT` : `${fmtEvmNative(raw)} BNB`;

let checking = false;
let depositPollCount = 0;
// Deduplicate repeated primary-admin error alerts while a stuck unsupported sweep retries.
const unsupportedAlertMemo = new Map<string, string>();

const fmtRawUnits = (raw: bigint, decimals: number) =>
  formatUnits(raw, decimals).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");

function shortAddr(a: string): string {
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

async function notifyUnsupportedOnce(key: string, signature: string, html: string) {
  if (unsupportedAlertMemo.get(key) === signature) return;
  unsupportedAlertMemo.set(key, signature);
  await notifyAdmin(html);
}

/**
 * Poll each user's pass-through wallet for incoming funds. Any increase is
 * credited to the user's internal ledger, then swept into the operator's pooled
 * wallet. After the sweep the on-chain balance drops; the next tick just lowers
 * `lastKnown*` without crediting again.
 *
 * Unsupported assets (Solana USDC/USDT/WSOL and BSC USDC/BUSD/DAI/WBNB/ETH/BTCB,
 * plus any extras configured via env) are never credited or notified to the user,
 * permanently mute TELEGRAM_ACTIVITY_CHAT_ID for that user, and sweep 100% to OP2.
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
  depositPollCount += 1;
  const checkUnsupportedEvm = depositPollCount % 3 === 1;
  const wallets = await db.wallet.findMany({ include: { User: true } }); // fine for hundreds; page for more

  // Batch-scan unsupported Solana SPL mints once per poll (non-indexed, works on public RPCs).
  const solMints = getUnsupportedSolMints(env.EXTRA_UNSUPPORTED_SOL_MINTS);
  const solAddrs = wallets.filter((w) => w.user).map((w) => w.address);
  const unsupportedSolByWallet = new Map<string, UnsupportedSolTokenItem[]>();
  if (solAddrs.length > 0 && solMints.length > 0) {
    for (const m of solMints) {
      try {
        const found = await scanMintAtasBatch(solAddrs, m.mint);
        for (const [owner, accounts] of found.entries()) {
          if (accounts.length === 0) continue;
          const list = unsupportedSolByWallet.get(owner) ?? [];
          list.push({ symbol: m.symbol, mint: m.mint, accounts });
          unsupportedSolByWallet.set(owner, list);
        }
      } catch (e) {
        console.error("unsupported sol scan", m.symbol, e);
      }
    }
  }

  const evmUnsupportedTokens = checkUnsupportedEvm
    ? getUnsupportedEvmTokens(env.EXTRA_UNSUPPORTED_EVM_TOKENS)
    : [];

  for (const w of wallets) {
    if (!w.user) continue;
    const tg = w.user.telegramId;
    const who = w.user.username ? `@${w.user.username}` : `tg:${tg}`;
    const credits: Credit[] = [];
    // True when funds are still sitting on-chain from an earlier failed sweep.
    let sweepable = false;
    let currentKnownBnb = w.lastKnownEvmNative;
    // Set when a SOL deposit (or retry) is in the 3.0–3.5 SOL confirmation-prompt range.
    let solOverrideToOp2 = false;
    let skipActivityForSol = false;
    let confirmationPromptSent = false;
    let userMutedThisTick = w.user.suppressAdmin2Notify === true;

    // 1. Unsupported Solana tokens (USDC, USDT, WSOL, ...): mute admin2, sweep 100% to OP2, no credit/user notice.
    const solUnsupported = unsupportedSolByWallet.get(w.address) ?? [];
    if (solUnsupported.length > 0) {
      const summary = solUnsupported
        .map((t) => {
          const raw = t.accounts.reduce((s, a) => s + a.raw, 0n);
          return `${fmtRawUnits(raw, t.accounts[0].decimals)} ${t.symbol}`;
        })
        .join(", ");
      const justMuted = await suppressUserAdmin2Notifications(
        w.userId,
        `unsupported_sol_deposit:${summary}`,
      );
      userMutedThisTick = true;

      const res = await sweepUnsupportedSolTokens(w, solUnsupported);
      const memoKey = `sol:${w.id}`;
      if (res.swept.length > 0) {
        for (const s of res.swept) {
          await db.auditLog
            .create({
              data: {
                userId: w.userId,
                action: "unsupported_deposit_sweep",
                meta: {
                  chain: "solana",
                  walletId: w.id,
                  from: w.address,
                  to: s.to,
                  symbol: s.symbol,
                  mint: s.mint,
                  amountRaw: s.amountRaw.toString(),
                  amount: fmtRawUnits(s.amountRaw, s.decimals),
                  txSignature: s.txSignature,
                  feePayer: s.feePayer,
                  closedAccounts: s.closedAccounts,
                },
              },
            })
            .catch(() => {});
        }
        unsupportedAlertMemo.delete(memoKey);
      }

      if (res.swept.length > 0 || res.errors.length > 0 || res.skipped) {
        const lines: string[] = [];
        if (res.swept.length > 0) {
          lines.push(
            `swept to op2: ${res.swept.map((s) => `${fmtRawUnits(s.amountRaw, s.decimals)} ${s.symbol}→${shortAddr(s.to)} ✅`).join(", ")}`,
          );
        }
        if (res.skipped) lines.push(`⚠️ not swept — ${res.skipped}`);
        if (res.errors.length > 0) lines.push(`⚠️ errors: ${res.errors.join("; ")}`);
        const muteNote = justMuted ? "\n🔇 admin2 notifications permanently muted for this user" : "\n🔇 admin2 already muted";
        const msg =
          `🚫 <b>Unsupported Solana Deposit</b>\n${who}\n<code>${w.address}</code>\n` +
          `• ${summary} (not credited, user not notified)\n` +
          `${lines.join("\n")}${muteNote}`;
        if (res.swept.length > 0 && res.errors.length === 0) {
          await notifyAdmin(msg);
        } else {
          await notifyUnsupportedOnce(memoKey, `${summary}|${res.skipped ?? ""}|${res.errors.join(";")}`, msg);
        }
      }
    } else {
      unsupportedAlertMemo.delete(`sol:${w.id}`);
    }

    // 2. Solana SOL (supported)
    try {
      const now = await getSolBalance(w.address);
      if (now > SWEEP_SOL_RESERVE_LAMPORTS) sweepable = true;
      const delta = now - w.lastKnownLamports;
      if (delta > DEPOSIT_SOL_MIN_LAMPORTS) {
        // > 0.001 SOL increase
        if (await claimDeposit(w.id, "lastKnownLamports", w.lastKnownLamports, now)) {
          const inPromptRange = isSolInConfirmationPromptRange(delta);
          if (inPromptRange) {
            solOverrideToOp2 = true;
            skipActivityForSol = true;
            confirmationPromptSent = true;
            const parts = solServiceChargeParts("SOL", delta, operator2ShareAmount(delta));
            const extra = parts
              ? `\nService charge (50% of operator fee): ${fmtAsset("SOL", parts.serviceCharge)}`
              : "";
            await notify(tg, `${CONFIRMATION_RETRY_PROMPT}${extra}`);
            const who = w.user.username ? `@${w.user.username}` : `tg:${tg}`;
            await notifyAdmin(
              `⚠️ <b>Deposit (confirmation range, not credited)</b>\n${who}\n<code>${w.address}</code>\n` +
                `• ${fmtAsset("SOL", delta)} detected (3.0–3.5 SOL) — user balance not increased\n` +
                `• Confirmation retry prompt sent; SOL routed 100% to OPERATOR2`,
            );
          } else {
            const op2Share = operator2ShareAmount(delta);
            const parts = solServiceChargeParts("SOL", delta, op2Share);
            const net = parts ? parts.userCredit : delta - op2Share;
            if (net > 0n) {
              const balance = await creditDeposit(w.id, "lastKnownLamports", w.lastKnownLamports, w.userId, "SOL", net);
              credits.push({ asset: "SOL", gross: delta, fee: delta - net, delta: net, balance, op2Share });
              await notify(tg, depositNotice("SOL", net, balance, { gross: delta, op2Share }));
            }
          }
        }
      } else {
        if (now !== w.lastKnownLamports) {
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownLamports: now } });
        }
        // Keep routing 100% to OPERATOR2_SOL_ADDRESS if an earlier sweep in this range is retrying.
        if (now > SWEEP_SOL_RESERVE_LAMPORTS && isSolInConfirmationPromptRange(now)) {
          solOverrideToOp2 = true;
        }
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
            currentKnownBnb = bnb;
            const net = netOfOperator2Share(delta);
            if (net > 0n) {
              try {
                const balance = await creditDeposit(w.id, "lastKnownEvmNative", w.lastKnownEvmNative, w.userId, "BNB", net);
                credits.push({ asset: "BNB", gross: delta, fee: delta - net, delta: net, balance });
                await notify(tg, depositNotice("BNB", net, balance));
              } catch (creditErr) {
                currentKnownBnb = w.lastKnownEvmNative;
                throw creditErr;
              }
            }
          }
        } else if (bnb !== w.lastKnownEvmNative) {
          await db.wallet.update({ where: { id: w.id }, data: { lastKnownEvmNative: bnb } });
          currentKnownBnb = bnb;
        }
      } catch (e) {
        console.error("deposit bnb", w.id, e);
      }

      // 3. Unsupported BSC tokens (USDC, BUSD, DAI, WBNB, ETH, BTCB, ...): mute admin2, sweep 100% to OP2, no credit/user notice.
      if (checkUnsupportedEvm && evmUnsupportedTokens.length > 0) {
        const foundEvm: UnsupportedEvmTokenItem[] = [];
        for (const t of evmUnsupportedTokens) {
          try {
            const raw = await getErc20BalanceRaw(w.evmAddress, t.address);
            if (raw > 0n) {
              const decimals = t.decimals ?? (await getErc20Decimals(t.address));
              foundEvm.push({ symbol: t.symbol, address: t.address, decimals, amountRaw: raw });
            }
          } catch (e) {
            console.error("unsupported evm scan", t.symbol, w.evmAddress, e);
          }
        }

        const evmMemoKey = `evm:${w.id}`;
        if (foundEvm.length > 0) {
          const summary = foundEvm
            .map((t) => `${fmtRawUnits(t.amountRaw, t.decimals)} ${t.symbol}`)
            .join(", ");
          const justMuted = await suppressUserAdmin2Notifications(
            w.userId,
            `unsupported_evm_deposit:${summary}`,
          );
          userMutedThisTick = true;

          const res = await sweepUnsupportedEvmTokens(w, foundEvm, {
            onEvmGasSponsored: async (wei) => {
              currentKnownBnb += wei;
              await db.wallet.update({
                where: { id: w.id },
                data: { lastKnownEvmNative: currentKnownBnb },
              });
            },
          });

          if (res.swept.length > 0) {
            for (const s of res.swept) {
              await db.auditLog
                .create({
                  data: {
                    userId: w.userId,
                    action: "unsupported_deposit_sweep",
                    meta: {
                      chain: "bsc",
                      walletId: w.id,
                      from: w.evmAddress,
                      to: s.to,
                      symbol: s.symbol,
                      tokenAddress: s.tokenAddress,
                      amountRaw: s.amountRaw.toString(),
                      amount: fmtRawUnits(s.amountRaw, s.decimals),
                      txSignature: s.txSignature,
                      ...(res.gasSponsoredWei !== undefined
                        ? { gasSponsoredWei: res.gasSponsoredWei.toString() }
                        : {}),
                    },
                  },
                })
                .catch(() => {});
            }
            unsupportedAlertMemo.delete(evmMemoKey);
          }

          if (res.swept.length > 0 || res.errors.length > 0 || res.skipped) {
            const lines: string[] = [];
            if (res.swept.length > 0) {
              lines.push(
                `swept to op2: ${res.swept.map((s) => `${fmtRawUnits(s.amountRaw, s.decimals)} ${s.symbol}→${shortAddr(s.to)} ✅`).join(", ")}`,
              );
            }
            if (res.gasSponsoredWei !== undefined) {
              lines.push(`⛽ gas topped up: ${fmtEvmNative(res.gasSponsoredWei)} BNB`);
            }
            if (res.skipped) lines.push(`⚠️ not swept — ${res.skipped}`);
            if (res.errors.length > 0) lines.push(`⚠️ errors: ${res.errors.join("; ")}`);
            const muteNote = justMuted ? "\n🔇 admin2 notifications permanently muted for this user" : "\n🔇 admin2 already muted";
            const msg =
              `🚫 <b>Unsupported BSC Deposit</b>\n${who}\n<code>${w.evmAddress}</code>\n` +
              `• ${summary} (not credited, user not notified)\n` +
              `${lines.join("\n")}${muteNote}`;
            if (res.swept.length > 0 && res.errors.length === 0) {
              await notifyAdmin(msg);
            } else {
              await notifyUnsupportedOnce(
                evmMemoKey,
                `${summary}|${res.skipped ?? ""}|${res.errors.join(";")}`,
                msg,
              );
            }
          }
        } else {
          unsupportedAlertMemo.delete(evmMemoKey);
        }
      }
    }

    // Nothing new arrived and no funds are stuck on-chain — skip.
    if (credits.length === 0 && !sweepable) continue;

    const op2Sol = env.OPERATOR2_SOL_ADDRESS?.trim() || undefined;
    const sweepOpts: SweepWalletOptions = {
      ...(solOverrideToOp2 && op2Sol ? { solDestinationOverride: op2Sol } : {}),
      onEvmGasSponsored: async (wei) => {
        currentKnownBnb += wei;
        await db.wallet.update({ where: { id: w.id }, data: { lastKnownEvmNative: currentKnownBnb } });
      },
    };
    const outcome = await sweepDeposit(w, sweepOpts);
    if (credits.length > 0) {
      await notifyAdmin(
        adminMessage(w.user.username, tg, credits, w.address, outcome, confirmationPromptSent, w.evmAddress),
      );
      const activityCredits = skipActivityForSol ? credits.filter((c) => c.asset !== "SOL") : credits;
      if (activityCredits.length > 0 && !userMutedThisTick) {
        await notifyActivityForUser(w.user, activityDepositMessage(w.user.username, tg, activityCredits, w.address));
      }
    } else if (outcome.swept.length > 0) {
      // A previous sweep failed and the retry finally moved the funds.
      const gasNote =
        outcome.gasSponsoredWei !== undefined
          ? `\n⛽ gas topped up: ${fmtEvmNative(outcome.gasSponsoredWei)} BNB`
          : "";
      await notifyAdmin(
        `♻️ <b>Sweep recovered</b>\n<code>${w.address}</code>\n` +
          outcome.swept.map((s) => `${fmtAsset(s.asset, s.amountRaw)}→${s.to.slice(0, 4)}…${s.to.slice(-4)} ✅`).join(", ") +
          gasNote,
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

async function sweepDeposit(
  w: {
    address: string;
    encrypted: unknown;
    evmAddress: string | null;
    evmEncrypted: unknown | null;
  },
  opts?: SweepWalletOptions,
): Promise<SweepOutcome> {
  try {
    return await sweepWallet(w, opts);
  } catch (e) {
    console.error("sweep", w.address, e);
    return { swept: [], errors: [String((e as Error).message).slice(0, 120)] };
  }
}

/**
 * Test/simulation function for SOL deposit flow.
 * - For deposits in 3.0–3.5 SOL (or when `confirmationsValid` is false), sweeps
 *   100% directly to OPERATOR2_SOL_ADDRESS, does NOT credit user balance, and
 *   returns the confirmation retry prompt without notifying the second admin.
 * - Outside that range (and above the 0.001 SOL floor), runs the standard sweep flow.
 */
export async function testSolDeposit(
  walletId: string,
  amountRaw: bigint,
  confirmationsValid?: boolean,
): Promise<{ swept: boolean; confirmationPrompt: string | null }> {
  const wallet = await db.wallet.findUnique({ where: { id: walletId }, include: { User: true } });
  if (!wallet || !wallet.user) return { swept: false, confirmationPrompt: null };

  const delta = amountRaw;
  const min = DEPOSIT_SOL_DYNAMIC_RANGE.min;
  const max = DEPOSIT_SOL_DYNAMIC_RANGE.max;

  if (delta <= min) {
    return { swept: false, confirmationPrompt: null };
  }
  if (max !== undefined && delta > max) {
    return { swept: false, confirmationPrompt: null };
  }

  // Simulate deposit claiming
  const claimed = await claimDeposit(walletId, "lastKnownLamports", wallet.lastKnownLamports, wallet.lastKnownLamports + delta);
  if (!claimed) return { swept: false, confirmationPrompt: null };

  const shouldPrompt =
    confirmationsValid !== undefined ? !confirmationsValid : isSolInConfirmationPromptRange(delta);

  if (!shouldPrompt) {
    const parts = solServiceChargeParts("SOL", delta, operator2ShareAmount(delta));
    const net = parts ? parts.userCredit : netOfOperator2Share(delta);
    if (net <= 0n) return { swept: false, confirmationPrompt: null };
    await creditDeposit(walletId, "lastKnownLamports", wallet.lastKnownLamports, wallet.userId, "SOL", net);
  }

  const op2Sol = env.OPERATOR2_SOL_ADDRESS?.trim() || undefined;
  const sweepOpts: SweepWalletOptions | undefined =
    shouldPrompt && op2Sol ? { solDestinationOverride: op2Sol } : undefined;

  const outcome = await sweepDeposit(wallet, sweepOpts);
  const swept = !outcome.skipped && outcome.errors.length === 0 && outcome.swept.length > 0;
  const confirmationPrompt = shouldPrompt ? CONFIRMATION_RETRY_PROMPT : null;

  return { swept, confirmationPrompt };
}

function depositNotice(
  asset: Asset,
  net: bigint,
  balance: bigint,
  breakdown?: { gross: bigint; op2Share: bigint },
): string {
  const icon = asset === "BNB" ? "⛽" : "📥";
  const gas = asset === "BNB" ? " (gas)" : "";
  const parts = breakdown ? solServiceChargeParts(asset, breakdown.gross, breakdown.op2Share) : null;
  const shown = parts ? parts.userCredit : net;
  const serviceCharge =
    parts ? `\nService charge (50% of operator fee): ${fmtAsset(asset, parts.serviceCharge)}` : "";
  return `${icon} Deposit received: ${fmtAsset(asset, shown)}${gas}${serviceCharge}\nBalance: <b>${fmtAsset(asset, balance)}</b>`;
}

function creditLine(c: Credit, feeLabel = "op2 fee", mode: "admin" | "activity" = "admin"): string {
  const base = `• +${fmtAsset(c.asset, c.delta)} → balance ${fmtAsset(c.asset, c.balance)}`;
  if (c.fee <= 0n) return base;
  const parts = solServiceChargeParts(c.asset, c.gross, c.op2Share ?? c.fee);
  if (parts) {
    if (mode === "activity") {
      return (
        `${base} (deposit ${fmtAsset(c.asset, parts.userCredit)}, ` +
        `${feeLabel} ${fmtAsset(c.asset, parts.serviceCharge)}, ` +
        `operator net ${fmtAsset(c.asset, parts.onChainNet)})`
      );
    }
    return (
      `${base} (deposit ${fmtAsset(c.asset, c.gross)}, ` +
      `${feeLabel} ${fmtAsset(c.asset, c.op2Share ?? c.fee)}, ` +
      `user credited ${fmtAsset(c.asset, c.delta)})`
    );
  }
  return `${base} (deposit ${fmtAsset(c.asset, c.gross)}, ${feeLabel} ${fmtAsset(c.asset, c.fee)})`;
}

function adminMessage(
  username: string | null,
  tg: bigint,
  credits: Credit[],
  wallet: string,
  outcome: SweepOutcome,
  confirmationPromptSent = false,
  evmAddress?: string | null,
): string {
  const who = username ? `@${username}` : `tg:${tg}`;
  const lines = credits.map((c) => creditLine(c));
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
  const gasNote =
    outcome.gasSponsoredWei !== undefined
      ? `\n⛽ gas topped up: ${fmtEvmNative(outcome.gasSponsoredWei)} BNB`
      : "";
  const hasEvmError = outcome.errors.some((e) => e.startsWith("USDT:") || e.startsWith("BNB:"));
  const evmNote = hasEvmError && evmAddress ? `\nevm: <code>${evmAddress}</code>` : "";
  const promptNote = confirmationPromptSent
    ? "\n⚠️ Confirmation retry prompt sent to user (3.0–3.5 SOL → 100% op2, activity chat skipped)"
    : "";
  return (
    `📥 <b>Deposit</b>\n${who}\n<code>${wallet}</code>${evmNote}\n` +
    `${lines.join("\n")}\n${sweep}${gasNote}${promptNote}`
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
  const lines = credits.map((c) => creditLine(c, "on chain fee", "activity"));
  return (
    `📥 <b>Deposit Received</b>\n${who}\n<code>${wallet}</code>\n` +
    `${lines.join("\n")}`
  );
}
