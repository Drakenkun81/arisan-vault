import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  type NetworkInput,
  output,
  referenceInput,
  spend,
  TxBuilder,
  type TxPart,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Core, framework-agnostic bindings for the ArisanVault validator
// (on-chain/validators/arisan.ak, spec/arisan.md). Like ./contract.ts this
// module has no Node-only dependencies, so a browser frontend can import it.
//
// The validator is parameterised by the contracts-library Settings instance
// (policy id + token name): Contribute reads the Settings UTxO as a reference
// input and refuses while `pause_protocol` is true. ClaimPot / ClosePartial /
// Cancel are deliberately not gated, so a pause can never trap the pot.

/** Circle state, mirroring `CircleDatum` in the Aiken validator. */
export type CircleDatum = {
  /** Payment key hash (hex) of the organizer. */
  organizer: string;
  /** Payment key hashes (hex) in payout order; `members[round]` claims. */
  members: string[];
  /** Fixed contribution per member per round, in lovelace. */
  contribution: bigint;
  /** Min-ADA reserve carried in the UTxO between rounds, in lovelace. */
  reserve: bigint;
  /** Current round, 0-indexed. */
  round: number;
  /** Members who have contributed this round (most recent first). */
  paid: string[];
  /** POSIX milliseconds: contributions for this round close at this time. */
  deadline: bigint;
  /** Milliseconds added to the deadline when a round closes. */
  roundLength: bigint;
};

/** Lovelace the circle UTxO must hold for `datum`: reserve + paid × contribution. */
export function circleValue(datum: CircleDatum): bigint {
  return datum.reserve + BigInt(datum.paid.length) * datum.contribution;
}

/** `CircleDatum` as Plutus data: one constructor, fields in declaration order. */
export function circleDatumData(datum: CircleDatum): Data {
  return mConStr0([
    datum.organizer,
    datum.members,
    datum.contribution,
    datum.reserve,
    BigInt(datum.round),
    datum.paid,
    datum.deadline,
    datum.roundLength,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
};

function bytesOf(value: PlutusJson | undefined, field: string): string {
  if (typeof value?.bytes !== "string")
    throw new Error(`CircleDatum.${field} is not a byte string`);
  return value.bytes;
}

function intOf(value: PlutusJson | undefined, field: string): bigint {
  if (value?.int === undefined)
    throw new Error(`CircleDatum.${field} is not an integer`);
  return BigInt(value.int);
}

function hashListOf(value: PlutusJson | undefined, field: string): string[] {
  if (!Array.isArray(value?.list))
    throw new Error(`CircleDatum.${field} is not a list`);
  return value.list.map((item) => bytesOf(item, field));
}

/** Decode a circle UTxO's inline datum CBOR. Throws if it is not a CircleDatum. */
export function decodeCircleDatum(datumCbor: string): CircleDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields ?? [];
  if (Number(json.constructor) !== 0 || fields.length !== 8)
    throw new Error("Datum is not a CircleDatum record");
  return {
    organizer: bytesOf(fields[0], "organizer"),
    members: hashListOf(fields[1], "members"),
    contribution: intOf(fields[2], "contribution"),
    reserve: intOf(fields[3], "reserve"),
    round: Number(intOf(fields[4], "round")),
    paid: hashListOf(fields[5], "paid"),
    deadline: intOf(fields[6], "deadline"),
    roundLength: intOf(fields[7], "round_length"),
  };
}

/** The compiled `arisan` spend validator bundled at build time. */
export function getArisanValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "arisan.spend");
}

export type ArisanContractInput = {
  /** Reads chain state and submits. Give the wallet the same provider object. */
  provider: GiftCardProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause contributions. */
  settings: SettingsRef;
};

export class ArisanContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly compiledCode: string;

  constructor(input: ArisanContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.compiledCode = getArisanValidator();
  }

  /** The validator with the Settings parameters applied. */
  scriptCbor(): string {
    return applyParamsToScript(this.compiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
  }

  /** Address every circle of this deployment lives at. Pure; no chain access. */
  scriptAddress(): string {
    return this.builder.scriptAddress({
      code: this.scriptCbor(),
      version: LANGUAGE_VERSION,
    });
  }

  /**
   * Create a circle: lock `datum.reserve` at the script address with the
   * round-0 datum. Returns the built, UNSIGNED transaction.
   */
  createCircle = async (datum: CircleDatum): Promise<BuiltTx> => {
    if (datum.round !== 0 || datum.paid.length !== 0)
      throw new Error("A new circle starts at round 0 with no contributions");
    return this.builder.build(
      [
        output({
          address: this.scriptAddress(),
          value: { lovelace: datum.reserve },
          datum: { type: "inline", data: circleDatumData(datum) },
          label: "circle",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** All circle UTxOs at the script address, with their decoded datums. */
  fetchCircles = async (): Promise<{ utxo: UTxO; datum: CircleDatum }[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.scriptAddress());
    const circles: { utxo: UTxO; datum: CircleDatum }[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      try {
        circles.push({ utxo, datum: decodeCircleDatum(utxo.output.plutusData) });
      } catch {
        // Not a circle datum (someone else's UTxO at the address); skip it.
      }
    }
    return circles;
  };

  /** The circle UTxO produced by transaction `txHash`, if it is still there. */
  getCircleUtxo = async (
    txHash: string,
  ): Promise<{ utxo: UTxO; datum: CircleDatum } | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    for (const utxo of utxos) {
      if (utxo.output.address !== this.scriptAddress()) continue;
      if (utxo.output.plutusData === undefined) continue;
      return { utxo, datum: decodeCircleDatum(utxo.output.plutusData) };
    }
    return undefined;
  };

  private spendCircle(
    utxo: UTxO,
    redeemer: Data,
    parts: TxPart[],
  ): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: { code: this.scriptCbor(), version: LANGUAGE_VERSION },
          redeemer: { data: redeemer },
          label: "circle",
        }),
        ...parts,
      ],
      { payer: this.wallet },
    );
  }

  private continuingOutput(datum: CircleDatum) {
    return output({
      address: this.scriptAddress(),
      value: { lovelace: circleValue(datum) },
      datum: { type: "inline", data: circleDatumData(datum) },
      label: "circle",
    });
  }

  /**
   * Contribute this round's fixed amount. The paying wallet must be a member
   * who has not paid yet; it is recorded as a required signer (the validator
   * identifies the contributor from the transaction's extra signatories) and
   * the Settings UTxO rides along as a reference input. Valid only before
   * the round deadline.
   */
  contribute = async (
    circle: { utxo: UTxO; datum: CircleDatum },
    payerKeyHash: string,
  ): Promise<BuiltTx> => {
    const { utxo, datum } = circle;
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    // The validator prepends the payer: paid' = [payer, ..paid].
    const next: CircleDatum = { ...datum, paid: [payerKeyHash, ...datum.paid] };
    return this.spendCircle(utxo, mConStr0([]), [
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
      guard.pubKey({ keyHash: payerKeyHash }),
      // Entirely before the deadline, with a second of slack for slot rounding.
      // Cap the upper bound ~12h out: a validity end a week ahead is past
      // the ledger's time-translation horizon and the tx is refused
      // (TimeTranslationPastHorizon) even though it is before the deadline.
      validity({
        until: Math.min(Number(datum.deadline) - 1000, Date.now() + 12 * 60 * 60 * 1000),
      }),
      this.continuingOutput(next),
    ]);
  };

  /**
   * Claim the full pot. The claiming wallet must be `members[round]`; in the
   * final round the circle closes and the recipient also recovers the reserve.
   */
  claimPot = async (circle: {
    utxo: UTxO;
    datum: CircleDatum;
  }): Promise<BuiltTx> => {
    const { utxo, datum } = circle;
    const recipient = datum.members[datum.round];
    if (recipient === undefined) throw new Error("Round out of range");
    const parts: TxPart[] = [guard.pubKey({ keyHash: recipient })];
    if (datum.round + 1 < datum.members.length) {
      parts.push(
        this.continuingOutput({
          ...datum,
          round: datum.round + 1,
          paid: [],
          deadline: datum.deadline + datum.roundLength,
        }),
      );
    }
    return this.spendCircle(utxo, mConStr1([]), parts);
  };

  /**
   * Close a round whose pot is not full, after the deadline. The recipient
   * and every contributor of the round must sign; the transaction is built
   * with all of them as required signers, so collect their signatures before
   * submitting.
   */
  closePartial = async (circle: {
    utxo: UTxO;
    datum: CircleDatum;
  }): Promise<BuiltTx> => {
    const { utxo, datum } = circle;
    const recipient = datum.members[datum.round];
    if (recipient === undefined) throw new Error("Round out of range");
    const signers = [...new Set([recipient, ...datum.paid])];
    const parts: TxPart[] = [
      // Entirely after the deadline.
      validity({ from: Number(datum.deadline) + 1 }),
      ...signers.map((keyHash) => guard.pubKey({ keyHash })),
    ];
    if (datum.round + 1 < datum.members.length) {
      parts.push(
        this.continuingOutput({
          ...datum,
          round: datum.round + 1,
          paid: [],
          deadline: datum.deadline + datum.roundLength,
        }),
      );
    }
    return this.spendCircle(utxo, mConStr2([]), parts);
  };

  /** Cancel a circle nobody has paid into yet; the organizer recovers the reserve. */
  cancel = async (circle: {
    utxo: UTxO;
    datum: CircleDatum;
  }): Promise<BuiltTx> => {
    return this.spendCircle(circle.utxo, mConStr3([]), [
      guard.pubKey({ keyHash: circle.datum.organizer }),
    ]);
  };
}
