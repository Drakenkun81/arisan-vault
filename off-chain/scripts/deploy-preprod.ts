// Deploy ArisanVault to Cardano PREPROD and run one full demo round:
//   1. launch the contracts-library Settings instance (pause_protocol=false)
//   2. create a 3-member circle (organizer = the MNEMONIC wallet)
//   3. every member contributes; the round-0 recipient claims the pot
// The circle is left live at round 1 so the frontend has real state to show.
//
//   CARDANO_NETWORK=preprod npx tsx scripts/deploy-preprod.ts
//
// Needs MNEMONIC in off-chain/.env.local (see .env.example) funded with tADA
// from https://docs.cardano.org/cardano-testnets/tools/faucet — the script
// prints the address to fund and stops if the balance is zero. Chain access
// is Koios' public preprod API unless DEMETER_API_KEY is set. Demo member
// wallets are throwaway: generated on first run into
// ~/.config/arisan-vault/preprod-members.json (never committed).
//
// Safe to re-run: completed steps are detected on chain / in
// ../deployment-preprod.json and skipped. PREPROD ONLY — refuses mainnet.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  deserializeAddress,
  MeshWallet,
  output,
  TxBuilder,
} from "@meshsdk/core";

import { ArisanContract, type CircleDatum } from "../src/arisan.js";
import {
  createProvider,
  loadEnv,
  resolveNetwork,
  waitForTx,
} from "../src/node.js";
import {
  launchSettings,
  ProtocolSettings,
  type SettingsDeployment,
} from "../src/settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const DEPLOYMENT_PATH = resolve(here, "..", "..", "deployment-preprod.json");
const MEMBERS_PATH = join(homedir(), ".config", "arisan-vault", "preprod-members.json");

const CONTRIBUTION = 5_000_000n; // 5 tADA per member per round
const RESERVE = 2_000_000n; // min-ADA reserve carried between rounds
const MEMBER_FUNDING = 25_000_000n; // covers contribution + fees + collateral
const ROUND_LENGTH_MS = 7n * 24n * 60n * 60n * 1000n;

type DeploymentRecord = {
  network: "preprod";
  settingsDeployment: SettingsDeployment;
  settingsPolicyId: string;
  settingsTokenName: string;
  settingsAddress: string;
  arisanScriptAddress: string;
  organizer: string;
  members: string[];
  contributionLovelace: string;
  reserveLovelace: string;
  txs: Record<string, string>;
  complete?: boolean;
};

function loadRecord(): DeploymentRecord | null {
  if (!existsSync(DEPLOYMENT_PATH)) return null;
  return JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf-8")) as DeploymentRecord;
}

function saveRecord(record: DeploymentRecord): void {
  writeFileSync(DEPLOYMENT_PATH, `${JSON.stringify(record, null, 2)}\n`);
}

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`No payment key hash in ${address}`);
  return pubKeyHash;
}

async function lovelaceBalance(
  provider: ReturnType<typeof createProvider>,
  address: string,
): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

async function memberWallets(
  provider: ReturnType<typeof createProvider>,
): Promise<MeshWallet[]> {
  let mnemonics: string[];
  if (existsSync(MEMBERS_PATH)) {
    mnemonics = JSON.parse(readFileSync(MEMBERS_PATH, "utf-8")).mnemonics;
  } else {
    mnemonics = [0, 1, 2].map(() => MeshWallet.brew().join(" "));
    mkdirSync(dirname(MEMBERS_PATH), { recursive: true });
    writeFileSync(MEMBERS_PATH, `${JSON.stringify({ mnemonics }, null, 2)}\n`, {
      mode: 0o600,
    });
    console.log(`Generated throwaway demo member wallets → ${MEMBERS_PATH}`);
  }
  const wallets: MeshWallet[] = [];
  for (const mnemonic of mnemonics) {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: mnemonic.split(/\s+/) },
    });
    await wallet.init();
    wallets.push(wallet);
  }
  return wallets;
}

async function main(): Promise<void> {
  process.env.CARDANO_NETWORK = "preprod"; // this script is preprod-only
  const loaded = loadEnv();
  if (!loaded.ok) {
    throw new Error(
      `Missing configuration: ${loaded.missing.join(", ")}. See .env.example.`,
    );
  }
  const env = loaded.env;
  if (env.network !== "preprod") throw new Error("Refusing to deploy: not preprod");

  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const organizer = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await organizer.init();
  const organizerAddress = await organizer.getChangeAddress();
  const balance = await lovelaceBalance(provider, organizerAddress);
  console.log(`Organizer: ${organizerAddress}`);
  console.log(`Balance:   ${Number(balance) / 1e6} tADA (preprod)`);
  if (balance < 100_000_000n) {
    console.log(
      "\nFund the organizer with tADA first (100+ tADA covers Settings, member\n" +
        "funding and fees): https://docs.cardano.org/cardano-testnets/tools/faucet\n" +
        `  environment: Preprod, action: Receive test ADA, address: ${organizerAddress}\n` +
        "Then re-run this script.",
    );
    process.exit(2);
  }

  const members = await memberWallets(provider);
  const memberAddresses = await Promise.all(members.map((w) => w.getChangeAddress()));
  const memberKeyHashes = memberAddresses.map(keyHashOf);
  console.log(`Members:   ${memberAddresses.join("\n           ")}`);

  let record = loadRecord();
  if (record?.complete) {
    console.log(`\nAlready deployed (see ${DEPLOYMENT_PATH}). Nothing to do.`);
    return;
  }

  // 1. Settings instance.
  let settingsDeployment = record?.settingsDeployment;
  const txs: Record<string, string> = { ...(record?.txs ?? {}) };
  if (!settingsDeployment) {
    const { built, deployment } = await launchSettings({
      provider,
      wallet: organizer,
      network,
      applyDelay: 0,
    });
    await built.sign();
    await built.submit();
    txs.settingsInit = built.txHash;
    settingsDeployment = deployment;
    console.log(`Settings launched: ${built.txHash}`);
    await waitForTx(provider, built.txHash, organizerAddress, 300_000);
  } else {
    console.log("Settings instance already recorded; reusing it.");
  }
  const settings = new ProtocolSettings({
    provider,
    wallet: organizer,
    network,
    deployment: settingsDeployment,
  });
  const arisanFor = (wallet: MeshWallet) =>
    new ArisanContract({ provider, network, wallet, settings: settings.ref });
  const organizerArisan = arisanFor(organizer);
  const scriptAddress = organizerArisan.scriptAddress();
  console.log(`Settings policy: ${settings.ref.policyId}`);
  console.log(`Arisan script:   ${scriptAddress}`);

  record = {
    network: "preprod",
    settingsDeployment,
    settingsPolicyId: settings.ref.policyId,
    settingsTokenName: settings.ref.tokenName,
    settingsAddress: settings.ref.address,
    arisanScriptAddress: scriptAddress,
    organizer: organizerAddress,
    members: memberAddresses,
    contributionLovelace: CONTRIBUTION.toString(),
    reserveLovelace: RESERVE.toString(),
    txs,
  };
  saveRecord(record);

  // 2. Fund demo members (and split out organizer collateral) if needed.
  const memberBalances = await Promise.all(
    memberAddresses.map((a) => lovelaceBalance(provider, a)),
  );
  const needFunding = memberAddresses.filter((_, i) => memberBalances[i]! < 10_000_000n);
  if (needFunding.length > 0) {
    const builder = new TxBuilder({ network, provider });
    const built = await builder.build(
      [
        ...needFunding.map((address) =>
          output({ address, value: { lovelace: MEMBER_FUNDING }, label: "member" }),
        ),
        // A clean collateral UTxO for the organizer's script transactions.
        output({
          address: organizerAddress,
          value: { lovelace: 5_000_000n },
          label: "collateral",
        }),
      ],
      { payer: organizer },
    );
    await built.sign();
    await built.submit();
    txs.fundMembers = built.txHash;
    saveRecord(record);
    console.log(`Funded ${needFunding.length} member(s): ${built.txHash}`);
    await waitForTx(provider, built.txHash, needFunding[0], 300_000);
  }

  // 3. Create the demo circle (or find the existing one).
  let circles = await organizerArisan.fetchCircles();
  let circle = circles.find((c) => c.datum.organizer === keyHashOf(organizerAddress));
  if (!circle) {
    const datum: CircleDatum = {
      organizer: keyHashOf(organizerAddress),
      members: memberKeyHashes,
      contribution: CONTRIBUTION,
      reserve: RESERVE,
      round: 0,
      paid: [],
      deadline: BigInt(Date.now()) + ROUND_LENGTH_MS,
      roundLength: ROUND_LENGTH_MS,
    };
    const built = await organizerArisan.createCircle(datum);
    await built.sign();
    await built.submit();
    txs.createCircle = built.txHash;
    saveRecord(record);
    console.log(`Circle created: ${built.txHash}`);
    await waitForTx(provider, built.txHash, scriptAddress, 300_000);
    circles = await organizerArisan.fetchCircles();
    circle = circles.find((c) => c.datum.organizer === keyHashOf(organizerAddress));
    if (!circle) throw new Error("Circle UTxO not found after creation");
  } else {
    console.log(`Circle already live: round ${circle.datum.round}, paid ${circle.datum.paid.length}/${circle.datum.members.length}`);
  }

  // 4. Contribute (members who have not paid this round), then claim round 0.
  if (circle.datum.round === 0) {
    for (const [i, member] of members.entries()) {
      if (circle.datum.paid.includes(memberKeyHashes[i]!)) continue;
      const built = await arisanFor(member).contribute(circle, memberKeyHashes[i]!);
      await built.sign();
      await built.submit();
      txs[`contribute${i}`] = built.txHash;
      saveRecord(record);
      console.log(`Member ${i} contributed: ${built.txHash}`);
      await waitForTx(provider, built.txHash, scriptAddress, 300_000);
      const refreshed = await organizerArisan.fetchCircles();
      circle = refreshed.find(
        (c) => c.datum.organizer === keyHashOf(organizerAddress),
      )!;
    }
    if (circle.datum.paid.length === circle.datum.members.length) {
      const recipient = members[circle.datum.round]!;
      const built = await arisanFor(recipient).claimPot(circle);
      await built.sign();
      await built.submit();
      txs.claimRound0 = built.txHash;
      console.log(`Round 0 pot claimed: ${built.txHash}`);
      await waitForTx(provider, built.txHash, scriptAddress, 300_000);
    }
  }

  record.complete = true;
  saveRecord(record);
  console.log(`\nDeployment recorded in ${DEPLOYMENT_PATH}`);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  if (err instanceof Error && err.cause) console.error("cause:", err.cause);
  process.exit(1);
});
