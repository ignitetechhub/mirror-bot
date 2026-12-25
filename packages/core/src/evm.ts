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

export async function getUsdtBalanceRaw(address: string): Promise<bigint> {
  return publicClient().readContract({
    address: evmUsdtAddress(),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(address)],
  }) as Promise<bigint>;
}

/* -------------------------------- transfers ------------------------------- */

/**
 * Estimate the buffered native gas cost (in wei) required for a BEP-20 USDT
 * transfer from `from` to `to`. Falls back to a conservative gas limit if the
 * RPC refuses to estimate for a zero-balance account.
 */
export async function estimateUsdtTransferCost(
  from: string,
  to: string,
  amountRaw: bigint,
): Promise<{ gas: bigint; gasPrice: bigint; costWei: bigint }> {
  const client = publicClient();
  const gasPrice = await client.getGasPrice();
  let gas: bigint;
  try {
    gas = await client.estimateContractGas({
      account: getAddress(from),
      address: evmUsdtAddress(),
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
  const account = loadEvmAccount(enc);
  const chain = evmChain();
  return signingClient(account).writeContract({
    account,
    chain,
    address: evmUsdtAddress(),
    abi: erc20Abi,
    functionName: "transfer",
    args: [getAddress(to), amountRaw],
    ...(nonce !== undefined ? { nonce } : {}),
  });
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
