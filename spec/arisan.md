# ArisanVault — specification

## What it is

An on-chain rotating savings circle ("arisan"): a group of N members each
contributes a fixed amount every round, and each round one member — in a
payout order agreed up front and locked in the datum — takes the whole pot.
After N rounds everyone has received the pot exactly once and the circle
closes. Arisan is how tens of millions of Indonesians already save together;
ArisanVault removes the trusted treasurer who normally holds the money.

## Actors

- **Organizer** — creates the circle, funds the min-ADA reserve, owns the
  contracts-library Settings instance that can pause new contributions.
- **Members** — fixed list in payout order; each contributes once per round
  and claims the pot in their own round.

## State (datum)

`CircleDatum { organizer, members, contribution, reserve, round, paid,
deadline, round_length }` — see `on-chain/validators/arisan.ak`. The UTxO
always holds exactly `reserve + |paid| * contribution` lovelace and no
other assets; the validator rejects any spend of a UTxO that does not.

## Transactions

1. **Create** — organizer locks `reserve` at the validator with round 0,
   `paid = []`, and the first deadline.
2. **Contribute** — a member who has not paid this round signs; the pot
   grows by exactly `contribution` and the member is recorded in `paid`.
   Only before the deadline, and only while the contracts-library Settings
   `pause_protocol` flag is false (reference input).
3. **ClaimPot** — when `paid` covers all members, `members[round]` signs
   and takes the pot; state advances (`round + 1`, `paid = []`,
   `deadline += round_length`) with only the reserve continuing. In the
   final round the circle closes and the recipient takes pot + reserve.
4. **ClosePartial** — after the deadline, a round with missing
   contributions can close with a partial pot only if the recipient AND
   every contributor of that round sign. Same state advance as ClaimPot.
5. **Cancel** — organizer only, round 0 with no contributions yet; the
   reserve returns and the circle closes.

ClaimPot / ClosePartial / Cancel are deliberately not gated by the Settings
pause flag: pausing stops new money entering, it can never trap money that
is already in the pot.

## Invariants

- 2+ unique members; contribution and reserve positive; round in range.
- `paid` is duplicate-free and a subset of `members` (no double payment).
- A continuing output is the only output back to the script address and
  carries exactly the expected next datum and lovelace (no state tampering,
  no skimming, no extra assets).
- Only the round's recipient can claim, and only a complete pot.
- A partial pot only moves after the deadline with recipient + all
  contributors signing.

## Out of scope for the MVP

Late fees, member replacement, yield on the pot, multi-asset contributions,
and organizer fees. The business model (small fee per pot) is documented in
the pitch, not taken on-chain in the MVP.
