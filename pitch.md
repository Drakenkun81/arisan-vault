# ArisanVault — Pitch

Team Ryugujiken (solo) · Cardano DevX Hackathon · Repo: github.com/Drakenkun81/arisan-vault

## The problem

Arisan — the rotating savings circle — is how tens of millions of Indonesians
already save together: N members contribute the same fixed amount each round,
and each round one member takes the whole pot, until everyone has received it
once. It runs on trust in one organizer who holds everyone's money. When the
organizer disappears, delays a payout, or keeps sloppy records, members have
no proof and no recourse. The social mechanism works; the custody does not.

## The product

ArisanVault moves the pot into a Cardano validator. The payout order is
locked in the datum at circle creation, every contribution is a transaction
anyone can verify, and the round's recipient claims the full pot directly
from the contract — no organizer ever holds the funds.

- Fixed contribution, fixed order, per-round deadline, all enforced on-chain.
- A round that misses its deadline can only close partially with the
  recipient and every contributor signing — nobody's contribution can be
  released by someone else's decision alone.
- Built with cardano-init (Aiken on-chain, MeshJS off-chain) and IOG's
  contracts-library Settings protocol: contributions are gated by
  `pause_protocol`, but claims are never gated, so an emergency pause can
  never trap funds already in the pot.

## Proof it works (live on preprod, 11 Dec 2026)

- Full round executed on Cardano preprod: Settings launch → demo circle
  created → 3 member contributions → round-0 pot claimed; the circle is
  live and advancing. Every transaction hash is recorded in
  `deployment-preprod.json` and linked from the README.
- Script address: `addr_test1wqstwxrydshf2s4gztky3zesumrdca8pdxlk97axlq9r07g3ksp7n`
- Settings policy ID: `8eb866008390c433a73f50f333a4bf2eb266f52cb9c95b30379d0aed`
- Tests: 23 on-chain validator checks + 14 off-chain tests passing.
- One-command frontend against live preprod state: `just frontend`
  (Koios public API, no key needed).

## How it makes money

A small protocol fee taken from each pot at claim time — the one moment
value visibly moves, and the moment members already accept a cost for
organization in offline arisan. The MVP deliberately takes no fee yet;
the fee is a Settings parameter, so it can be introduced and tuned without
redeploying the validator.

Illustration only (not a forecast): a 10-member circle contributing
100 ADA per round moves a 1,000 ADA pot each round; a 0.5% fee is 5 ADA
per round, 50 ADA over the circle's life — paid by the group, once per
payout, with zero custody risk in exchange. Revenue scales linearly with
circles × pot size, and the marginal cost per circle is one validator
UTxO.

## Why Cardano, why now

Arisan needs exactly what Cardano is good at: predictable fees, a UTxO
model that maps naturally onto one pot per round, and native assets for a
future stablecoin-denominated circle (members who save in rupiah terms
will want a stable unit). The mechanism is already understood by its
users — no education needed, only a safer pot.

## Roadmap after the hackathon

1. Mainnet pilot with small circles; fee parameter switched on.
2. Stablecoin-denominated contributions via native assets.
3. Member reputation from on-chain contribution history — the record
   arisan groups already keep informally, made portable.
4. Organizer tooling: invites, reminders, and deadline alerts off-chain,
   custody always on-chain.

## Ask

ArisanVault is a working, deployed answer to a real savings habit, built
solo in the hackathon window on cardano-init and the contracts-library.
We want to take it to a mainnet pilot and prove that the oldest savings
circle in Indonesia belongs on Cardano.
