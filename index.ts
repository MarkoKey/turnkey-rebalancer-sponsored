/**
 * Rebalancer — updated to use ethSendTransaction with sponsored transactions
 *
 * Replaces the original pattern:
 *   ethers TurnkeySigner → sign → broadcastTx (manual gas, two-step)
 *
 * With the current pattern:
 *   @turnkey/sdk-server → ethSendTransaction({ sponsor: true }) → pollTransactionStatus
 *   (no gas tokens required, single call, built-in broadcast)
 *
 * This example is flow-agnostic — no delegated access client.
 * Authenticate as whatever key has signing permission for the wallet.
 */

import * as path from "path";
import * as dotenv from "dotenv";
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

import { Turnkey } from "@turnkey/sdk-server";

// ── Config ───────────────────────────────────────────────────────────────────

const SWEEP_THRESHOLD_ETH = 0.0001; // rebalance when balance exceeds this
const CAIP2 = "eip155:8453";        // Base mainnet — change to eip155:1 for Ethereum

// ── Client ───────────────────────────────────────────────────────────────────

const client = new Turnkey({
  apiBaseUrl: process.env.TURNKEY_API_BASE_URL ?? "https://api.turnkey.com",
  apiPrivateKey: process.env.TURNKEY_API_PRIVATE_KEY!,
  apiPublicKey: process.env.TURNKEY_API_PUBLIC_KEY!,
  defaultOrganizationId: process.env.TURNKEY_ORGANIZATION_ID!,
}).apiClient();

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const fromAddress = process.env.FROM_ADDRESS!;    // wallet to sweep from
  const toAddress = process.env.TO_ADDRESS!;        // destination wallet
  const organizationId = process.env.TURNKEY_ORGANIZATION_ID!;

  // Optional: guard against exceeding gas sponsorship budget
  await checkGasUsage(organizationId);

  await sweep({ fromAddress, toAddress, organizationId });
}

// ── Sweep ────────────────────────────────────────────────────────────────────

async function sweep({
  fromAddress,
  toAddress,
  organizationId,
}: {
  fromAddress: string;
  toAddress: string;
  organizationId: string;
}) {
  // Step 1 — Fetch current balance
  //
  // Original used ethers: connectedSigner.provider?.getBalance(address)
  // Here we use Turnkey's balance API directly — no RPC provider needed.
  const balances = await client.getWalletAccountBalances({
    organizationId,
    walletAccountAddress: fromAddress,
    caip2: CAIP2,
  });

  const ethBalance = balances.balances.find(
    (b) => b.asset?.symbol === "ETH"
  );

  const currentEth = parseFloat(ethBalance?.balance ?? "0") / 1e18;

  console.log(`Balance: ${currentEth} ETH`);

  if (currentEth < SWEEP_THRESHOLD_ETH) {
    console.log(
      `Balance ${currentEth} ETH is below threshold ${SWEEP_THRESHOLD_ETH} ETH — skipping`
    );
    return;
  }

  // Step 2 — Submit sponsored transaction
  //
  // Original used:
  //   getTurnkeySigner(provider, privateKeyId)
  //   getFeeData() → manual gas calculation with GAS_MULTIPLIER
  //   sendEth(connectedSigner, destination, sweepAmount, feeData)
  //   broadcastTx(provider, signedTx, activity.id)  ← separate step
  //
  // Now: single call, sponsor: true eliminates all gas handling.
  // Turnkey auto-fills nonce, gas limit, and fee fields.

  const weiValue = BigInt(Math.round(currentEth * 1e18)).toString(16);

  console.log(`Sweeping ${currentEth} ETH → ${toAddress}`);

  const sendTransactionStatusId = await client.ethSendTransaction({
    organizationId,
    from: fromAddress,
    to: toAddress,
    value: `0x${weiValue}`,
    data: "0x",
    caip2: CAIP2,
    sponsor: true,  // Turnkey Gas Station pays — no native tokens required
  });

  console.log(`Submitted. Status ID: ${sendTransactionStatusId}`);

  // Step 3 — Poll for on-chain confirmation
  //
  // Original: separate pollAndBroadcast() command that scanned activity list
  // and called broadcastTx() when ACTIVITY_STATUS_COMPLETED was found.
  //
  // Now: pollTransactionStatus() handles this in one call.

  const result = await client.pollTransactionStatus({
    organizationId,
    sendTransactionStatusId,
    // pollingIntervalMs: 500  // optional, default 500ms
  });

  const txHash = result?.eth?.txHash;

  if (!txHash) {
    throw new Error(
      `Transaction did not confirm. Final status ID: ${sendTransactionStatusId}`
    );
  }

  console.log(`Confirmed on-chain: https://basescan.org/tx/${txHash}`);

  return txHash;
}

// ── Optional: check gas usage before sweeping ────────────────────────────────
//
// Useful if you want to guard against exceeding your sponsorship budget.
// Configure limits in the Turnkey dashboard.

async function checkGasUsage(organizationId: string) {
  const usage = await client.getGasUsage({ organizationId });

  const usageUsd = parseFloat(usage.usageUsd ?? "0");
  const limitUsd = parseFloat(usage.windowLimitUsd ?? "0");

  console.log(`Gas usage: $${usageUsd.toFixed(4)} / $${limitUsd.toFixed(2)}`);

  if (limitUsd > 0 && usageUsd >= limitUsd * 0.9) {
    throw new Error(
      `Approaching gas sponsorship limit ($${usageUsd} of $${limitUsd}) — aborting sweep`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
