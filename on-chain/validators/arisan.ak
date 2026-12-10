use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address
use cardano/assets.{AssetName, PolicyId, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_output_reference, test_settings_policy, test_settings_token_name,
  with_settings,
}
use protocol_settings

// ArisanVault — a rotating savings circle ("arisan") escrow.
//
// A circle has N members in a fixed payout order locked in the datum. Every
// round each member contributes the same fixed amount of lovelace to this
// validator; when the pot is full the member whose turn it is claims it and
// the state advances to the next round. After N rounds the circle closes.
//
// The validator is parameterised by the contracts-library Settings instance
// (same parameters as the gift-card `redeem` validator). Contribute is gated
// on `pause_protocol == False`, so the organizer can stop new money entering
// a broken circle — but Claim / ClosePartial / Cancel are deliberately NOT
// gated, so a pause can never trap funds already in the pot.
//
// Invariants enforced on every spend:
//   * 2+ unique members, positive contribution, round in range,
//     `paid` is a duplicate-free subset of `members`;
//   * the UTxO holds exactly reserve + |paid| * contribution lovelace and
//     no other assets (reserve is the min-ADA carried between rounds);
//   * a continuing output (when the circle stays open) is the ONLY output
//     back to this script address, carries exactly the expected datum, and
//     exactly the expected lovelace — so state can only move as specified.

pub type CircleDatum {
  organizer: VerificationKeyHash,
  /// Payout order: members[round] receives the pot in that round.
  members: List<VerificationKeyHash>,
  /// Fixed contribution per member per round, in lovelace.
  contribution: Int,
  /// Min-ADA reserve carried in the UTxO between rounds.
  reserve: Int,
  /// Current round, 0-indexed.
  round: Int,
  /// Members who have contributed in the current round.
  paid: List<VerificationKeyHash>,
  /// POSIX milliseconds: contributions for this round close at this time.
  deadline: Int,
  /// Milliseconds added to the deadline when a round closes.
  round_length: Int,
}

pub type ArisanAction {
  /// A member contributes this round's fixed amount. The contributor is
  /// identified by the transaction's extra signatories: exactly the
  /// signatory who is a member and has not paid yet is recorded.
  Contribute
  /// The member whose turn it is claims the full pot.
  ClaimPot
  /// After the deadline, close a round whose pot is not full. Requires the
  /// recipient AND every contributor of this round to sign.
  ClosePartial
  /// Organizer cancels a circle nobody has paid into yet (round 0, no
  /// contributions), recovering the reserve.
  Cancel
}

fn signed(tx: Transaction, who: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, who)
}

fn valid_circle(datum: CircleDatum) -> Bool {
  let n = list.length(datum.members)
  and {
    n >= 2,
    list.length(list.unique(datum.members)) == n,
    datum.contribution > 0,
    datum.reserve > 0,
    datum.round >= 0,
    datum.round < n,
    datum.round_length > 0,
    list.length(list.unique(datum.paid)) == list.length(datum.paid),
    list.all(datum.paid, fn(p) { list.has(datum.members, p) }),
  }
}

/// The continuing output is the only output to the script address and it
/// carries exactly `expected_datum` and `expected_lovelace` (ADA only).
fn check_continuing(
  tx: Transaction,
  script_address: address.Address,
  expected_datum: CircleDatum,
  expected_lovelace: Int,
) -> Bool {
  let continuing = list.filter(
    tx.outputs,
    fn(o) { o.address == script_address },
  )
  when continuing is {
    [out] ->
      out.value == from_lovelace(expected_lovelace) && out.datum == InlineDatum(
        expected_datum,
      )
    _ -> False
  }
}

/// No output returns to the script address (circle closed).
fn check_closed(tx: Transaction, script_address: address.Address) -> Bool {
  list.all(tx.outputs, fn(o) { o.address != script_address })
}

validator arisan(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<CircleDatum>,
    redeemer: ArisanAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = list.find(
      tx.inputs,
      fn(i) { i.output_reference == own_ref },
    )
    let script_address = own_input.output.address
    let n = list.length(datum.members)
    expect Some(recipient) = list.at(datum.members, datum.round)
    let pot_complete = list.length(datum.paid) == n
    let expected_value = datum.reserve + list.length(datum.paid) * datum.contribution

    and {
      valid_circle(datum),
      // The pot can never silently gain or lose lovelace or other assets.
      own_input.output.value == from_lovelace(expected_value),
      when redeemer is {
        Contribute -> {
          // New money only enters while the protocol is not paused
          // (contracts-library Settings, read as a reference input).
          let settings = protocol_settings.read(
            tx,
            settings_policy,
            settings_token_name,
          )
          // Exactly one new contributor signs: a member who has not paid.
          let new_payers = list.filter(
            tx.extra_signatories,
            fn(s) { list.has(datum.members, s) && !list.has(datum.paid, s) },
          )
          when new_payers is {
            [payer] -> and {
                !settings.pause_protocol,
                !pot_complete,
                // Contributions close at the deadline.
                tx.validity_range |> interval.is_entirely_before(datum.deadline),
                check_continuing(
                  tx,
                  script_address,
                  CircleDatum { ..datum, paid: [payer, ..datum.paid] },
                  expected_value + datum.contribution,
                ),
              }
            _ -> False
          }
        }
        ClaimPot -> and {
            pot_complete,
            signed(tx, recipient),
            if datum.round + 1 == n {
              // Final round: circle closes, recipient takes pot + reserve.
              check_closed(tx, script_address)
            } else {
              check_continuing(
                tx,
                script_address,
                CircleDatum {
                  ..datum,
                  round: datum.round + 1,
                  paid: [],
                  deadline: datum.deadline + datum.round_length,
                },
                datum.reserve,
              )
            },
          }
        ClosePartial -> and {
            !pot_complete,
            // Only once the contribution window has fully passed.
            tx.validity_range |> interval.is_entirely_after(datum.deadline),
            signed(tx, recipient),
            list.all(datum.paid, fn(p) { signed(tx, p) }),
            if datum.round + 1 == n {
              check_closed(tx, script_address)
            } else {
              check_continuing(
                tx,
                script_address,
                CircleDatum {
                  ..datum,
                  round: datum.round + 1,
                  paid: [],
                  deadline: datum.deadline + datum.round_length,
                },
                datum.reserve,
              )
            },
          }
        Cancel -> and {
            datum.round == 0,
            datum.paid == [],
            signed(tx, datum.organizer),
            check_closed(tx, script_address),
          }
      },
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const organizer = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const member_a = #"11111111111111111111111111111111111111111111111111111111"

const member_b = #"22222222222222222222222222222222222222222222222222222222"

const member_c = #"33333333333333333333333333333333333333333333333333333333"

const outsider = #"99999999999999999999999999999999999999999999999999999999"

const script_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

fn base_datum() -> CircleDatum {
  CircleDatum {
    organizer,
    members: [member_a, member_b, member_c],
    contribution: 10_000_000,
    reserve: 2_000_000,
    round: 0,
    paid: [],
    deadline: 1_000_000,
    round_length: 100_000,
  }
}

fn script_output(datum: CircleDatum, lovelace: Int) -> Output {
  Output {
    address: address.from_script(script_hash),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn circle_tx(
  datum: CircleDatum,
  signatories: List<VerificationKeyHash>,
  outputs: List<Output>,
) -> Transaction {
  let own_ref = mock_output_reference(0)
  let value = datum.reserve + list.length(datum.paid) * datum.contribution
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: own_ref, output: script_output(datum, value) },
    ],
    outputs,
    extra_signatories: signatories,
    // Inside the contribution window of round 0 (deadline 1_000_000).
    validity_range: interval.before(900_000),
  }
}

fn run(datum: CircleDatum, action: ArisanAction, tx: Transaction) -> Bool {
  arisan.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    action,
    mock_output_reference(0),
    tx,
  )
}

test contribute_records_payer_and_grows_pot() {
  let datum = base_datum()
  let next = CircleDatum { ..datum, paid: [member_a] }
  let tx = circle_tx(datum, [member_a], [script_output(next, 12_000_000)])
    |> with_settings(False)
  run(datum, Contribute, tx)
}

test fail_contribute_twice() fail {
  let datum = CircleDatum { ..base_datum(), paid: [member_a] }
  let tx = circle_tx(datum, [member_a], [script_output(datum, 22_000_000)])
    |> with_settings(False)
  run(datum, Contribute, tx)
}

test fail_contribute_by_outsider() fail {
  let datum = base_datum()
  let next = CircleDatum { ..datum, paid: [outsider] }
  let tx = circle_tx(datum, [outsider], [script_output(next, 12_000_000)])
    |> with_settings(False)
  run(datum, Contribute, tx)
}

test fail_contribute_wrong_amount() fail {
  let datum = base_datum()
  let next = CircleDatum { ..datum, paid: [member_a] }
  // 1 lovelace short of reserve + contribution.
  let tx = circle_tx(datum, [member_a], [script_output(next, 11_999_999)])
    |> with_settings(False)
  run(datum, Contribute, tx)
}

test fail_contribute_when_paused() fail {
  let datum = base_datum()
  let next = CircleDatum { ..datum, paid: [member_a] }
  let tx = circle_tx(datum, [member_a], [script_output(next, 12_000_000)])
    |> with_settings(True)
  run(datum, Contribute, tx)
}

test fail_contribute_after_deadline() fail {
  let datum = base_datum()
  let next = CircleDatum { ..datum, paid: [member_a] }
  let tx = Transaction {
    ..circle_tx(datum, [member_a], [script_output(next, 12_000_000)]),
    validity_range: interval.after(1_100_000),
  }
    |> with_settings(False)
  run(datum, Contribute, tx)
}

test claim_full_pot_advances_round() {
  let datum = CircleDatum {
    ..base_datum(),
    paid: [member_a, member_b, member_c],
  }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  let tx = circle_tx(datum, [member_a], [script_output(next, 2_000_000)])
  run(datum, ClaimPot, tx)
}

test fail_claim_by_wrong_member() fail {
  let datum = CircleDatum {
    ..base_datum(),
    paid: [member_a, member_b, member_c],
  }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  // Round 0 belongs to member_a, not member_b.
  let tx = circle_tx(datum, [member_b], [script_output(next, 2_000_000)])
  run(datum, ClaimPot, tx)
}

test fail_claim_incomplete_pot() fail {
  let datum = CircleDatum { ..base_datum(), paid: [member_a, member_b] }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  let tx = circle_tx(datum, [member_a], [script_output(next, 2_000_000)])
  run(datum, ClaimPot, tx)
}

test claim_final_round_closes_circle() {
  let datum = CircleDatum {
    ..base_datum(),
    round: 2,
    paid: [member_a, member_b, member_c],
  }
  let payout = Output {
    address: address.from_verification_key(member_c),
    value: from_lovelace(32_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = circle_tx(datum, [member_c], [payout])
  run(datum, ClaimPot, tx)
}

test close_partial_after_deadline_with_all_signatures() {
  let datum = CircleDatum { ..base_datum(), paid: [member_b, member_c] }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  let tx = Transaction {
    ..circle_tx(
      datum,
      [member_a, member_b, member_c],
      [script_output(next, 2_000_000)],
    ),
    validity_range: interval.after(1_100_000),
  }
  run(datum, ClosePartial, tx)
}

test fail_close_partial_before_deadline() fail {
  let datum = CircleDatum { ..base_datum(), paid: [member_b, member_c] }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  let tx = circle_tx(
    datum,
    [member_a, member_b, member_c],
    [script_output(next, 2_000_000)],
  )
  run(datum, ClosePartial, tx)
}

test fail_close_partial_without_contributor_signature() fail {
  let datum = CircleDatum { ..base_datum(), paid: [member_b, member_c] }
  let next = CircleDatum { ..datum, round: 1, paid: [], deadline: 1_100_000 }
  let tx = Transaction {
    ..circle_tx(datum, [member_a, member_b], [script_output(next, 2_000_000)]),
    validity_range: interval.after(1_100_000),
  }
  run(datum, ClosePartial, tx)
}

test cancel_empty_circle_by_organizer() {
  let datum = base_datum()
  let tx = circle_tx(datum, [organizer], [])
  run(datum, Cancel, tx)
}

test fail_cancel_after_contribution() fail {
  let datum = CircleDatum { ..base_datum(), paid: [member_a] }
  let tx = circle_tx(datum, [organizer], [])
  run(datum, Cancel, tx)
}

test fail_tampered_continuing_datum() fail {
  let datum = base_datum()
  // Contributor tries to also move the round forward while contributing.
  let next = CircleDatum { ..datum, paid: [member_a], round: 1 }
  let tx = circle_tx(datum, [member_a], [script_output(next, 12_000_000)])
    |> with_settings(False)
  run(datum, Contribute, tx)
}
