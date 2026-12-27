import {
  defineChain,
  createPublicClient,
  createWalletClient,
  http,
  erc20Abi,
  isAddress,
  getAddress,
  formatUnits,
  parseUnits,
  type Chain,
  type PublicClient,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { decryptSecret, type EncryptedSecret } from "./crypto";

const asHex = (secret: Uint8Array) => `0x${Buffer.from(secret).toString("hex")}` as `0x${string}`;

/** Generate a fresh EVM (secp256k1) wallet for USDT deposits. */
export function newEvmWallet() {
  const secretKey = new Uint8Array(Buffer.from(generatePrivateKey().slice(2), "hex"));
  const account = privateKeyToAccount(asHex(secretKey));
  return { address: account.address, secretKey };
}

/** Decrypt a stored EVM key and return a signing account. */
export function loadEvmAccount(enc: EncryptedSecret): PrivateKeyAccount {
  const secret = decryptSecret(enc);
  try {
    return privateKeyToAccount(asHex(secret));
  } finally {
    secret.fill(0);
  }
}

export const isEvmAddress = (s: string): boolean => isAddress(s);

export { getAddress as checksumEvmAddress };

/* ------------------------------ chain config ------------------------------ */

/** Lazily built so importing core never requires EVM env vars. */
export function evmChain(): Chain {
  const id = Number(process.env.EVM_CHAIN_ID ?? 56);
  const symbol = process.env.EVM_GAS_SYMBOL ?? "BNB";
  const rpc = process.env.EVM_RPC_URL ?? "https://bsc-dataseed.binance.org";
  const explorer = process.env.EVM_EXPLORER_URL ?? "https://bscscan.com";
  return defineChain({
    id,
    name: process.env.EVM_USDT_NETWORK ?? "BNB Smart Chain",
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    blockExplorers: { default: { name: "Explorer", url: explorer } },
  });
}

export const evmUsdtAddress = () =>
  getAddress(process.env.EVM_USDT_ADDRESS ?? "0x55d398326f99059fF775485246999027B3197955");

export interface UnsupportedEvmToken {
  symbol: string;
  address: `0x${string}`;
  decimals?: number;
}

/**
 * BSC (BEP-20) tokens that are NOT supported as user deposits. Any balance found
 * is swept 100% to OPERATOR2_EVM_ADDRESS without crediting the user, and mutes
 * TELEGRAM_ACTIVITY_CHAT_ID notifications for that user.
 * BEP-20 USDT is always excluded via `getUnsupportedEvmTokens`.
 */
export const UNSUPPORTED_BSC_TOKENS: ReadonlyArray<UnsupportedEvmToken> = [
  { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
  { symbol: "BUSD", address: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", decimals: 18 },
  { symbol: "DAI", address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", decimals: 18 },
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18 },
  { symbol: "ETH", address: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", decimals: 18 },
  { symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", decimals: 18 },
];

/** Default unsupported BSC tokens merged with optional comma-separated env extras (never includes USDT). */
export function getUnsupportedEvmTokens(extraCsv?: string): UnsupportedEvmToken[] {
  const usdtLower = evmUsdtAddress().toLowerCase();
  const byAddr = new Map<string, UnsupportedEvmToken>();
  for (const item of UNSUPPORTED_BSC_TOKENS) {
    const checksummed = getAddress(item.address);
    if (checksummed.toLowerCase() === usdtLower) continue;
    byAddr.set(checksummed.toLowerCase(), { ...item, address: checksummed });
  }
  if (extraCsv) {
    for (const raw of extraCsv.split(",")) {
      const candidate = raw.trim();
      if (!candidate) continue;
      if (!isAddress(candidate)) {
        console.warn(`[evm] ignoring invalid EXTRA_UNSUPPORTED_EVM_TOKENS entry: ${candidate}`);
        continue;
      }
      const checksummed = getAddress(candidate);
      const lower = checksummed.toLowerCase();
      if (lower === usdtLower || byAddr.has(lower)) continue;
      byAddr.set(lower, { symbol: `${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`, address: checksummed });
    }
  }
  return [...byAddr.values()];
}

export const evmUsdtDecimals = () => Number(process.env.EVM_USDT_DECIMALS ?? 18);

export const evmExplorerTx = (hash: string) =>
  `${process.env.EVM_EXPLORER_URL ?? "https://bscscan.com"}/tx/${hash}`;

/** Gas left untouched when sweeping the full native balance (BEP-20 transfers cost ~0.0001 BNB). */
export const EVM_GAS_RESERVE_WEI = 500_000_000_000_000n; // 0.0005 BNB

/** Fallback gas limit when RPC gas estimation fails for a BEP-20 transfer. */
const FALLBACK_USDT_TRANSFER_GAS = 80_000n;
/** Standard gas limit for a native BNB transfer. */
const NATIVE_TRANSFER_GAS = 21_000n;
/** Safety buffer applied to estimated gas cost to tolerate minor fee bumps. */
const GAS_COST_BUFFER_PCT = 125n;

export const fmtUsdt = (raw: bigint) => formatUnits(raw, evmUsdtDecimals());
export const fmtEvmNative = (raw: bigint) => formatUnits(raw, 18);
export const parseUsdt = (text: string) => parseUnits(text, evmUsdtDecimals());

function normalizeEvmPrivateKey(raw: string): `0x${string}` {
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("GAS_SPONSOR_EVM_PRIVATE_KEY must be a 64-character hex private key");
  }
  return `0x${hex}`;
}

/** Load the optional EVM gas sponsor account used to top up BNB before USDT sweeps. */
export function getGasSponsorAccount(rawKey?: string): PrivateKeyAccount | null {
  const key = rawKey?.trim();
  if (!key) return null;
  return privateKeyToAccount(normalizeEvmPrivateKey(key));
}

function publicClient(): PublicClient {
  const chain = evmChain();
  return createPublicClient({ chain, transport: http() });
}

function signingClient(account: PrivateKeyAccount): WalletClient {
  const chain = evmChain();
  return createWalletClient({ account, chain, transport: http() });
}

/* -------------------------------- balances -------------------------------- */

export async function getEvmNativeBalance(address: string): Promise<bigint> {
  return publicClient().getBalance({ address: getAddress(address) });
}

const erc20DecimalsCache = new Map<string, number>();

export async function getErc20BalanceRaw(address: string, tokenAddress: string): Promise<bigint> {
  return publicClient().readContract({
    address: getAddress(tokenAddress),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(address)],
  }) as Promise<bigint>;
}

export async function getErc20Decimals(tokenAddress: string, fallback = 18): Promise<number> {
  const addr = getAddress(tokenAddress);
  const key = addr.toLowerCase();
  const cached = erc20DecimalsCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const d = await publicClient().readContract({
      address: addr,
      abi: erc20Abi,
      functionName: "decimals",
    });
    const num = Number(d);
    if (Number.isFinite(num) && num >= 0) {
      erc20DecimalsCache.set(key, num);
      return num;
    }
  } catch {
    // Fall back to default decimals if token contract omits/reverts decimals()
  }
  return fallback;
}

export async function getUsdtBalanceRaw(address: string): Promise<bigint> {
  return getErc20BalanceRaw(address, evmUsdtAddress());
}

/* -------------------------------- transfers ------------------------------- */

/**
 * Estimate the buffered native gas cost (in wei) required for an ERC-20
 * transfer from `from` to `to`. Falls back to a conservative gas limit if the
 * RPC refuses to estimate for a zero-balance account.
 */
export async function estimateErc20TransferCost(
  from: string,
  to: string,
  amountRaw: bigint,
  tokenAddress: string = evmUsdtAddress(),
): Promise<{ gas: bigint; gasPrice: bigint; costWei: bigint }> {
  const client = publicClient();
  const gasPrice = await client.getGasPrice();
  let gas: bigint;
  try {
    gas = await client.estimateContractGas({
      account: getAddress(from),
      address: getAddress(tokenAddress),
      abi: erc20Abi,
      functionName: "transfer",
      args: [getAddress(to), amountRaw],
    });
  } catch {
    gas = FALLBACK_USDT_TRANSFER_GAS;
  }
  const costWei = (gas * gasPrice * GAS_COST_BUFFER_PCT) / 100n;
  return { gas, gasPrice, costWei };
}

/**
 * Estimate the buffered native gas cost (in wei) required for a BEP-20 USDT
 * transfer from `from` to `to`.
 */
export async function estimateUsdtTransferCost(
  from: string,
  to: string,
  amountRaw: bigint,
): Promise<{ gas: bigint; gasPrice: bigint; costWei: bigint }> {
  return estimateErc20TransferCost(from, to, amountRaw, evmUsdtAddress());
}

/**
 * Fund a deposit wallet with native gas (BNB) from the operator's gas sponsor
 * wallet, wait for confirmation, and wait briefly for load-balanced RPC nodes
 * to reflect the new balance before the USDT sweep runs.
 */
export async function sponsorEvmGas(
  rawSponsorKey: string,
  to: string,
  wei: bigint,
  onBroadcast?: (txHash: `0x${string}`) => Promise<void> | void,
): Promise<`0x${string}`> {
  if (wei <= 0n) {
    throw new Error("Gas top-up amount must be greater than 0");
  }
  const sponsor = getGasSponsorAccount(rawSponsorKey);
  if (!sponsor) {
    throw new Error("GAS_SPONSOR_EVM_PRIVATE_KEY is not configured");
  }
  const recipient = getAddress(to);
  if (sponsor.address.toLowerCase() === recipient.toLowerCase()) {
    throw new Error("Gas sponsor address cannot match the deposit wallet address");
  }

  const client = publicClient();
  const chain = evmChain();
  const [sponsorBal, recipientBalBefore, gasPrice] = await Promise.all([
    client.getBalance({ address: sponsor.address }),
    client.getBalance({ address: recipient }),
    client.getGasPrice(),
  ]);
  const feeWei = NATIVE_TRANSFER_GAS * gasPrice;
  const totalNeeded = wei + feeWei;
  if (sponsorBal < totalNeeded) {
    throw new Error(
      `Gas sponsor ${sponsor.address} low on ${chain.nativeCurrency.symbol}: ` +
        `have ${fmtEvmNative(sponsorBal)}, need ${fmtEvmNative(totalNeeded)}`,
    );
  }

  const hash = await signingClient(sponsor).sendTransaction({
    account: sponsor,
    chain,
    to: recipient,
    value: wei,
    gas: NATIVE_TRANSFER_GAS,
    gasPrice,
  });

  if (onBroadcast) {
    await onBroadcast(hash);
  }

  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`Gas sponsor tx reverted: ${hash}`);
  }

  // Brief poll so load-balanced RPC nodes observe the credited balance before sendUsdt.
  const targetBal = recipientBalBefore + wei;
  let observed = await client.getBalance({ address: recipient });
  for (let i = 0; i < 5 && observed < targetBal; i++) {
    await new Promise((r) => setTimeout(r, 600));
    observed = await client.getBalance({ address: recipient });
  }

  return hash;
}

export async function getEvmNextNonce(address: string): Promise<number> {
  return publicClient().getTransactionCount({
    address: getAddress(address),
    blockTag: "pending",
  });
}

/**
 * Broadcast an ERC-20 token transfer from the user's wallet.
 * Returns the tx hash as soon as it is broadcast.
 */
export async function sendErc20(
  enc: EncryptedSecret,
  to: string,
  amountRaw: bigint,
  tokenAddress: string = evmUsdtAddress(),
  nonce?: number,
): Promise<`0x${string}`> {
  const account = loadEvmAccount(enc);
  const chain = evmChain();
  return signingClient(account).writeContract({
    account,
    chain,
    address: getAddress(tokenAddress),
    abi: erc20Abi,
    functionName: "transfer",
    args: [getAddress(to), amountRaw],
    ...(nonce !== undefined ? { nonce } : {}),
  });
}

/**
 * Broadcast a BEP-20 USDT transfer from the user's wallet.
 * Returns the tx hash as soon as it is broadcast so the caller can persist the
 * intent BEFORE/at send time (never blind-retry). Use waitForEvmReceipt to confirm.
 */
export async function sendUsdt(
  enc: EncryptedSecret,
  to: string,
  amountRaw: bigint,
  nonce?: number,
): Promise<`0x${string}`> {
  return sendErc20(enc, to, amountRaw, evmUsdtAddress(), nonce);
}

/** Broadcast a native (BNB) transfer from the user's wallet. */
export async function sendEvmNative(
  enc: EncryptedSecret,
  to: string,
  wei: bigint,
  nonce?: number,
): Promise<`0x${string}`> {
  const account = loadEvmAccount(enc);
  const chain = evmChain();
  return signingClient(account).sendTransaction({
    account,
    chain,
    to: getAddress(to),
    value: wei,
    ...(nonce !== undefined ? { nonce } : {}),
  });
}

export async function waitForEvmReceipt(hash: `0x${string}`) {
  return publicClient().waitForTransactionReceipt({ hash });
}

export { parseUnits, formatUnits };
