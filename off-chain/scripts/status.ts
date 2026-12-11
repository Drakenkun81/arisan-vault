// Read-only preprod status: deployment record + live circle state from Koios.
// No wallet or API key needed.
//
//   npx tsx scripts/status.ts
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { KoiosProvider } from "@meshsdk/core";

import { ArisanContract } from "../src/arisan.js";
import { ProtocolSettings } from "../src/settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const deploymentPath = resolve(here, "..", "..", "deployment-preprod.json");

async function main(): Promise<void> {
  if (!existsSync(deploymentPath)) {
    console.log("No preprod deployment yet. Fund the organizer and run:");
    console.log("  just deploy-preprod");
    return;
  }
  const record = JSON.parse(readFileSync(deploymentPath, "utf-8"));
  const provider = new KoiosProvider("preprod", process.env.KOIOS_TOKEN || undefined);
  const settings = new ProtocolSettings({
    provider,
    wallet: undefined as never, // read-only: fetch() never signs
    network: "preprod",
    deployment: record.settingsDeployment,
  });
  const arisan = new ArisanContract({
    provider,
    network: "preprod",
    wallet: undefined as never,
    settings: settings.ref,
  });

  console.log(`Arisan script:   ${arisan.scriptAddress()}`);
  console.log(`Settings policy: ${settings.ref.policyId}`);
  try {
    const state = await settings.read();
    console.log(`pause_protocol:  ${state.paused}`);
  } catch (err) {
    console.log(`Settings read failed: ${err instanceof Error ? err.message : err}`);
  }
  const circles = await arisan.fetchCircles();
  console.log(`Live circles:    ${circles.length}`);
  for (const { utxo, datum } of circles) {
    console.log(
      `  round ${datum.round + 1}/${datum.members.length}, ` +
        `paid ${datum.paid.length}/${datum.members.length}, ` +
        `contribution ${Number(datum.contribution) / 1e6} tADA, ` +
        `deadline ${new Date(Number(datum.deadline)).toISOString()}, ` +
        `utxo ${utxo.input.txHash}#${utxo.input.outputIndex}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
