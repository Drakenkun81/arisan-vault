import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ArisanContract,
  type CircleDatum,
  circleDatumData,
  circleValue,
  decodeCircleDatum,
} from "./arisan.js";
import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import { settingsRefFor } from "./settings.js";

// Offline tests: datum encoding and script derivation are pure. The blueprint
// is bundled before tests run (the npm "pretest" hook), so the contract tests
// run only once the on-chain component has been built.
const bundled = hasBundledBlueprint();

const ORGANIZER = "aa".repeat(28);
const MEMBERS = ["11".repeat(28), "22".repeat(28), "33".repeat(28)];

const DATUM: CircleDatum = {
  organizer: ORGANIZER,
  members: MEMBERS,
  contribution: 10_000_000n,
  reserve: 2_000_000n,
  round: 1,
  paid: [MEMBERS[2]!, MEMBERS[0]!],
  deadline: 1_800_000_000_000n,
  roundLength: 604_800_000n,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: {
        txHash: "00".repeat(32),
        outputIndex,
      },
      authKeyHash: "00".repeat(28),
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): ArisanContract {
  return new ArisanContract({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    settings,
  });
}

describe("CircleDatum", () => {
  it("round-trips through Plutus data encoding", () => {
    const cbor = serializeData(circleDatumData(DATUM));
    expect(decodeCircleDatum(cbor)).toEqual(DATUM);
  });

  it("values the UTxO at reserve + paid × contribution", () => {
    expect(circleValue(DATUM)).toBe(22_000_000n);
    expect(circleValue({ ...DATUM, paid: [] })).toBe(2_000_000n);
  });

  it("rejects a datum that is not a CircleDatum", () => {
    expect(() => decodeCircleDatum(serializeData(42n))).toThrow(
      "not a CircleDatum",
    );
  });
});

describe.skipIf(!bundled)("ArisanContract derivation", () => {
  it("derives a preprod script address from the Settings instance", () => {
    const contract = offlineContract(settingsRef(0));
    expect(contract.scriptAddress()).toMatch(/^addr_test1/);
  });

  it("binds the script address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).scriptAddress();
    const b = offlineContract(settingsRef(1)).scriptAddress();
    expect(a).not.toBe(b);
  });
});
