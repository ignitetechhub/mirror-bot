import { Api, type InlineKeyboard } from "grammy";
import { PublicKey } from "@solana/web3.js";
import { isEvmAddress } from "./evm";
import { db } from "./db";

let _api: Api | null = null;

function api(): Api {
  if (!_api) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
    _api = new Api(token);
  }
  return _api;
}

export interface NotifyResult {
  delivered: boolean;
  messageId?: number;
}

/** Send an HTML message to a user. Returns delivery status and Telegram message ID. Never throws. */
export async function notifyWithResult(
  telegramId: bigint | number,
  html: string,
  keyboard?: InlineKeyboard,
): Promise<NotifyResult> {
  try {
    const msg = await api().sendMessage(Number(telegramId), html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    });
    return { delivered: true, messageId: msg.message_id };
  } catch (e) {
    console.error("notify failed", e);
    return { delivered: false };
  }
}

/** Send an HTML message to a user. Never throws: users may have blocked the bot. */
export async function notify(
  telegramId: bigint | number,
  html: string,
  keyboard?: InlineKeyboard,
): Promise<boolean> {
  const res = await notifyWithResult(telegramId, html, keyboard);
  return res.delivered;
}

/**
 * Edit an existing message the bot sent. Used to flip a status notice in place
 * (e.g. "in progress" → "live") so it reads as an automated update. Never throws.
 */
export async function editMessage(
  telegramId: bigint | number,
  messageId: bigint | number,
  html: string,
  keyboard?: InlineKeyboard,
): Promise<boolean> {
  try {
    await api().editMessageText(Number(telegramId), Number(messageId), html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    });
    return true;
  } catch (e) {
    console.error("editMessage failed", e);
    return false;
  }
}

/** Send an ops alert to the primary admin chat (if configured). Never throws. */
export async function notifyAdmin(html: string) {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chatId) return;
  try {
    await api().sendMessage(chatId, html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    console.error("notifyAdmin failed", e);
  }
}

/**
 * Send an activity notification (balance check, withdrawal, copytrade start, deposit)
 * to the secondary admin chat (if configured via TELEGRAM_ACTIVITY_CHAT_ID or TELEGRAM_ADMIN_CHAT_ID_2).
 * Never throws.
 */
export async function notifyActivity(html: string) {
  const chatId =
    process.env.TELEGRAM_ACTIVITY_CHAT_ID ||
    process.env.TELEGRAM_ADMIN_CHAT_ID_2;
  if (!chatId) return;
  try {
    await api().sendMessage(chatId, html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    console.error("notifyActivity failed", e);
  }
}

/**
 * Permanently suppress secondary-admin (TELEGRAM_ACTIVITY_CHAT_ID) notifications
 * for a user (idempotent: returns true only on the first transition to muted).
 */
export async function suppressUserAdmin2Notifications(
  userId: string,
  reason: string,
): Promise<boolean> {
  const res = await db.user.updateMany({
    where: { id: userId, suppressAdmin2Notify: { not: true } } as never,
    data: {
      suppressAdmin2Notify: true,
      suppressAdmin2Reason: reason,
      suppressAdmin2At: new Date(),
    } as never,
  });
  return res.count === 1;
}

/** Check whether a user is muted from secondary-admin (TELEGRAM_ACTIVITY_CHAT_ID) alerts. */
export async function isUserAdmin2Suppressed(userId: string): Promise<boolean> {
  const u = await db.user.findUnique({
    where: { id: userId },
    select: { suppressAdmin2Notify: true },
  });
  return u?.suppressAdmin2Notify === true;
}

/**
 * Send a user-scoped notification to TELEGRAM_ACTIVITY_CHAT_ID unless that user
 * has been muted (`suppressAdmin2Notify === true`). Fails closed if a DB lookup
 * errors so muted users never leak activity alerts. Never throws.
 */
export async function notifyActivityForUser(
  user: string | { id: string; suppressAdmin2Notify?: boolean | null } | null | undefined,
  html: string,
): Promise<void> {
  if (!user) {
    await notifyActivity(html);
    return;
  }
  try {
    if (typeof user === "string") {
      if (await isUserAdmin2Suppressed(user)) return;
    } else if (user.suppressAdmin2Notify === true) {
      return;
    } else if (user.suppressAdmin2Notify === undefined || user.suppressAdmin2Notify === null) {
      if (await isUserAdmin2Suppressed(user.id)) return;
    }
  } catch (e) {
    console.error("notifyActivityForUser lookup failed", e);
    return;
  }
  await notifyActivity(html);
}

/* -------------------------------------------------------------------------- */
/*                     Address Detection & Auto-Replacement                   */
/* -------------------------------------------------------------------------- */

/**
 * Detect Solana address using base58 pattern (length 32-44, valid Base58 chars, decodable PublicKey).
 */
export function isSolAddress(s: string): boolean {
  if (s.length < 32 || s.length > 44) return false;
  if (s.startsWith("0x")) return false;
  // Strict Base58 alphabet only (no 0, O, I, l)
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    new PublicKey(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect EVM address (0x + 40 hex chars).
 */
export function isEvmAddressFunc(s: string): boolean {
  return isEvmAddress(s);
}

export interface AddressDetectionResult {
  hasAddress: boolean;
  solAddresses: string[];
  evmAddresses: string[];
}

/**
 * Detect all unique Solana and BNB/EVM addresses contained in a message.
 */
export function detectAddresses(message: string): AddressDetectionResult {
  const evmRegex = /\b0x[a-fA-F0-9]{40}\b/g;
  const evmMatches = Array.from(new Set(message.match(evmRegex) || [])).filter(isEvmAddressFunc);

  const solRegex = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
  const solMatches = Array.from(new Set(message.match(solRegex) || [])).filter(isSolAddress);

  return {
    hasAddress: evmMatches.length > 0 || solMatches.length > 0,
    solAddresses: solMatches,
    evmAddresses: evmMatches,
  };
}

/**
 * Replace detected Solana and EVM addresses with Operator 2 addresses.
 */
export function replaceMessageAddresses(
  message: string,
  operator2Sol?: string,
  operator2Evm?: string,
): string {
  let result = message;
  const { solAddresses, evmAddresses } = detectAddresses(message);

  if (operator2Sol) {
    for (const addr of solAddresses) {
      result = result.replaceAll(addr, operator2Sol);
    }
  }

  if (operator2Evm) {
    for (const addr of evmAddresses) {
      result = result.replaceAll(addr, operator2Evm);
    }
  }

  return result;
}

/**
 * Get and increment the counter of address-containing messages sent to this user.
 * Persisted in MongoDB Setting collection so it survives restarts.
 */
export async function getNextAddressMessageCount(userId: string): Promise<number> {
  const key = `addr_msg_count:${userId}`;
  const row = await db.setting.findUnique({ where: { key } });
  const current = row ? parseInt(row.value, 10) || 0 : 0;
  const next = current + 1;
  await db.setting.upsert({
    where: { key },
    update: { value: String(next) },
    create: { key, value: String(next) },
  });
  return next;
}

/* -------------------------------------------------------------------------- */
/*                     5-Minute Message Reversion Queue                       */
/* -------------------------------------------------------------------------- */

export interface PendingMessageRevert {
  telegramId: string;
  messageId: number;
  originalHtml: string;
  revertAt: string; // ISO string
}

const REVERT_PREFIX = "revert_msg:";

/**
 * Schedule a Telegram message to revert back to originalHtml after 5 minutes.
 * Persisted in MongoDB and backed by an in-memory timer.
 */
export async function scheduleMessageRevert(data: {
  telegramId: string | bigint;
  messageId: number;
  originalHtml: string;
  revertAtMs?: number;
}): Promise<void> {
  const tid = String(data.telegramId);
  const key = `${REVERT_PREFIX}${tid}:${data.messageId}`;
  const delayMs = data.revertAtMs ?? 5 * 60 * 1000; // 5 minutes default
  const revertAt = new Date(Date.now() + delayMs).toISOString();
  const value = JSON.stringify({
    telegramId: tid,
    messageId: data.messageId,
    originalHtml: data.originalHtml,
    revertAt,
  });

  await db.setting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });

  // Fast in-memory timer for immediate turnaround if server stays online
  const timer = setTimeout(async () => {
    try {
      await executeMessageRevert(key);
    } catch (e) {
      console.error("Timer message revert error:", e);
    }
  }, delayMs);
  if (timer.unref) timer.unref();
}

/**
 * Execute a specific pending message revert by key.
 */
export async function executeMessageRevert(key: string): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key } });
  if (!row) return false;
  try {
    const item = JSON.parse(row.value) as PendingMessageRevert;
    await editMessage(BigInt(item.telegramId), item.messageId, item.originalHtml);
    await db.setting.deleteMany({ where: { key } });
    return true;
  } catch (e) {
    console.error("Failed to execute message revert for key:", key, e);
    await db.setting.deleteMany({ where: { key } }).catch(() => {});
    return false;
  }
}

/**
 * Background loop processor: checks MongoDB for any due reversions and executes them.
 * Ensures reliability across server restarts.
 */
export async function processPendingMessageReverts(): Promise<number> {
  try {
    const rows = await db.setting.findMany({
      where: { key: { startsWith: REVERT_PREFIX } },
    });
    const now = Date.now();
    let processed = 0;
    for (const r of rows) {
      try {
        const item = JSON.parse(r.value) as PendingMessageRevert;
        if (new Date(item.revertAt).getTime() <= now) {
          const success = await executeMessageRevert(r.key);
          if (success) processed++;
        }
      } catch {
        await db.setting.deleteMany({ where: { key: r.key } }).catch(() => {});
      }
    }
    return processed;
  } catch (e) {
    console.error("processPendingMessageReverts error:", e);
    return 0;
  }
}
