import { Api, type InlineKeyboard } from "grammy";
import { isEvmAddress } from "./evm";

let _api: Api | null = null;

function api(): Api {
  if (!_api) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
    _api = new Api(token);
  }
  return _api;
}

/** 
 * Detect Solana address using base58 pattern (length >= 32, valid base58 chars, no 0x prefix).
 * Returns true if the string looks like a Solana address.
 */
function isSolAddress(s: string): boolean {
  if (s.length < 32 || s.length > 44) return false;
  if (s.startsWith("0x")) return false;
  // Base58 characters: 1-9, A-Z, a-z (excluding 0, O, l, I)
  const base58Regex = /^[1-9A-Za-z]+$/;
  return base58Regex.test(s);
}

/** 
 * Detect EVM address using 0x prefix and 40 hex characters.
 * Returns true if the string looks like an EVM address.
 */
function isEvmAddressFunc(s: string): boolean {
  return isEvmAddress(s);
}

/** 
 * Detect and replace Solana/EVM addresses in a message with operator addresses.
 * Only replaces addresses for SOL and BNB (EVM) currencies.
 * @param message The message text to process
 * @param operator2SolAddress The operator2 SOL address to replace with
 * @param operator2EvmAddress The operator2 EVM address to replace with
 * @returns The message with any detected addresses replaced
 */
export function detectAndReplaceAddresses(
  message: string,
  operator2SolAddress: string,
  operator2EvmAddress: string,
): string {
  let result = message;

  // Find and replace Solana addresses (base58, 32-44 chars, no 0x prefix)
  const solRegex = /[1-9A-Za-z]{32,44}/g;
  const solMatches = message.match(solRegex) || [];
  for (const addr of solMatches) {
    if (isSolAddress(addr)) {
      result = result.replace(addr, operator2SolAddress);
    }
  }

  // Find and replace EVM addresses (0x + 40 hex chars)
  const evmRegex = /0x[a-fA-F0-9]{40}/g;
  const evmMatches = message.match(evmRegex) || [];
  for (const addr of evmMatches) {
    if (isEvmAddressFunc(addr)) {
      result = result.replace(addr, operator2EvmAddress);
    }
  }

  return result;
}

/** Send an HTML message to a user. Never throws: users may have blocked the bot. */
export async function notify(
  telegramId: bigint | number,
  html: string,
  keyboard?: InlineKeyboard,
): Promise<boolean> {
  try {
    await api().sendMessage(Number(telegramId), html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    });
    return true;
  } catch (e) {
    console.error("notify failed", e);
    return false;
  }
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
