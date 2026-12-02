# Validator earnings with collation

How the validator earnings with collation tool calculates its numbers. The page and the CLI
(`validator_collator_earnings.py`) use the same model and give the same numbers.

## What the tool answers

Every Polkadot validator validates on the relay chain. With `pallet-validator-collators`, validators
can also collate on system chains: Asset Hub (para 1000), People (para 1004) and Bulletin
(para 1010). The tool answers three questions.

- What does a validator earn per month if it validates only, or also collates on some or all of
  these chains?
- Does that cover the cost of a metanode, the machine that runs the whole stack for one validator?
- How many points per block would collation need to pay for the metanode?

The era payout is fixed by inflation. Collation points add no DOT. They move reward between
validators.

## Where the default values come from

The defaults are read from Polkadot with the `dot` CLI on 2026-11-26.

| Value | Source |
|---|---|
| Budget shares | Asset Hub `Dap.BudgetAllocation` |
| Issuance per era | The two pots of era 2365 (`Staking.ErasValidatorReward` and `ErasValidatorIncentiveBudget`) divided by their shares |
| Relay points per era | Asset Hub `Staking.ErasRewardPoints` total, era 2366, the first with 320 validators |
| Validators scored | Number of entries in `ErasRewardPoints`, 320 in era 2366 |
| Active validators | Asset Hub `Staking.ValidatorCount`, 320 |
| Self-stake share | Median of own / total in `Staking.ErasStakersOverview`, era 2366 |
| Block times | Configured values: Asset Hub 2 s, People 2 s, Bulletin 6 s. Measured averages are within 1% of these |
| Invulnerables and candidates | `CollatorSelection.Invulnerables` and `CandidateList` on each chain |

The DOT price is an input. The metanode cost is an input and defaults to 2000 USD per month.

## Where the reward pots come from

`pallet-dap` mints new DOT every minute along an issuance curve. Governance splits it between budget
recipients with `Dap.BudgetAllocation`. The shares must add up to 100%. On 2026-11-26 they were:

- `staker_rewards` 45.2%. This is the staker pot. It is paid to validators and nominators by era
  points and stake.
- `validator_incentive` 12.1%. This is the incentive budget. It is paid to validators by self-stake
  weight and era points.
- `buffer` 42.7%. It does not reach validators.

At the end of each era the two pots collected during that era are moved into era pots. So the staker
pot is the issuance per era times the `staker_rewards` share, and the incentive budget is the
issuance per era times the `validator_incentive` share. Era 2366 gives about 153,174 DOT per era for
both pots.

The `validator_incentive` share was lowered in steps by governance. It was 22.6% up to era 2348,
18.8% from era 2350, 15.1% from era 2358 and 12.1% from era 2365. Eras 2349, 2357 and 2364 had a
change in the middle. The `staker_rewards` share stayed at 45.2%. The buffer took the difference.

The tool lets the issuance and both shares be changed. Whatever the two shares leave goes to the
buffer and other recipients, which do not affect validator earnings.

## Operational costs

Operational costs are a planned DAP outflow, paid only to validators. They are meant to pay for a
metanode's fixed costs, such as network, hardware and electricity. They are paid in dotUSD, Polkadot's
stablecoin, where 1 dotUSD is 1 USD. DAP then pays out more than one asset. This dotUSD budget is
separate from the DOT shares. It does not change `staker_rewards`, `validator_incentive` or the DAP
buffer, and the 100% check covers the DOT shares only.

The input is the DAP total per era in dotUSD. It is not in DAP or in the SDK yet, so the default is 0.
The proposal is about 21,333 dotUSD per era, which is 2,000 dotUSD per validator per month for 320
validators and 30 eras.

The budget is paid by era points, like the other budgets, without self-stake weighting. Nominators
get none of it. A validator with average points receives the amount per era times the eras per month,
divided by the active validators. A validator with more points, for example one picked for collation
more often, receives more.

The tables show all earnings in DOT and USD. Operational costs are converted to DOT with the DOT
price, so their USD value does not move with the price.

### Collateral check

The metanode budget doc ("Polkadot Issuance Outlook & New Budget for Metanodes", v4) plans to mint the
dotUSD for operational costs against DOT from the DAP buffer. The DOT is locked as collateral at a
200% collateral ratio, with liquidation at 120%. It is not spent. The doc counts one year of
collateral as locked for the whole period, with no repayment. The tool follows that.

The check is optional and does not change validator earnings. It only tests whether the DAP can fund
the salaries. A year has 365 days, so a year has 365 eras of 24 hours. Per year:

- Salaries are the operational costs per era times the eras per year, in dotUSD.
- The buffer inflow is the issuance per year times the buffer share (100% minus the two DOT shares).
- DOT locked = salaries × collateral ratio ÷ DOT price.
- Share of the buffer inflow = locked ÷ inflow.
- Surplus or shortfall = inflow − locked. A shortfall comes out of the buffer balance.
- Break-even DOT price = salaries × collateral ratio ÷ inflow, the price at which locked equals inflow.
- Liquidation price = liquidation ratio × salaries ÷ (buffer balance + inflow). This assumes the whole
  buffer stands behind the debt, today's balance plus one year of inflow. The collateral is part of
  that inflow. On collateral alone the liquidation price is liquidation ratio ÷ collateral ratio ×
  DOT price.

Minting salaries is borrowing. The DAP may pay interest on its dotUSD debt, which is not so
different from paying nominators. The tool takes a yearly interest rate, 0 by default:

- Interest per year in DOT = outstanding dotUSD debt × rate ÷ DOT price, paid from the buffer.
- It is subtracted from what is left in the buffer, and the break-even price becomes
  salaries × (collateral ratio + rate) ÷ inflow.
- With the doc's numbers, each 1% on $7.68M of debt costs about 77k DOT per year at $1.00.

The year-by-year table follows the debt over a horizon of 1 to 6 years, 3 by default. Year 1 starts
on the read date, 2026-11-26. For each year:

- Debt is the salaries of all years so far. It is never repaid.
- Collateral locked = debt × collateral ratio ÷ DOT price.
- Interest = debt × rate ÷ DOT price.
- Free buffer at year end = buffer balance + all inflow so far − collateral locked − all interest so far.
- Liquidation price = liquidation ratio × debt ÷ (collateral locked + free buffer).
- Green means that year's inflow covers that year's new collateral and interest. Amber means the free
  buffer stays at or above 0 while savings are drawn down. Red means the free buffer is below 0, or
  the DOT price is below that year's liquidation price.

The buffer inflow follows the doc's issuance steps toward the 2.1B DOT cap. The current issuance holds
until about 15 Mar 2028. It is then 26.28% lower (41.23M DOT per year in the doc) until about 18 Mar
2030, and another 26.28% lower after that (30.40M DOT per year). Years that cross a step are
pro-rated by days. The buffer share stays as set.

The table assumes a constant DOT price, no debt repayment, salaries constant in dotUSD and a constant
number of active validators. If nominators move to dotUSD or Valar stability pools, governance can
lower `staker_rewards`. The freed share goes to the buffer and extends the runway.

The buffer balance is the free balance of the DAP buffer account on Asset Hub,
`13UVJyLkAxdQn6zM3GrLGvrFgN9jWneRX2NGvf3u92iunZq1` (`modl` + `dap/buff`). It held about 8.04M DOT on
2026-11-27.

With the doc's inputs (55.93M DOT issuance per year, shares 45.2% / 5.1% / 49.7%, 320 validators at
2,000 USD per month, DOT at $1.00, buffer balance 4.96M DOT) the tool gives 15.36M DOT locked per
year, 55% of the inflow, a break-even price of $0.55, a liquidation price of $0.28 with the buffer and
$0.60 on collateral alone, and a surplus of 12.4M DOT per year. These match the doc.

### Buying dotUSD with buffer DOT

The DAP can also buy the dotUSD by selling DOT from the buffer, instead of borrowing it. The page
offers both choices. The CLI takes `--dotusd-source borrow` (default) or `--dotusd-source buy`, which
also turns the check on. Selling needs no collateral, pays no interest and cannot be liquidated. The
DOT sold is gone. Per year:

- DOT sold = salaries ÷ DOT price.
- Share of the buffer inflow = DOT sold ÷ inflow.
- Surplus or shortfall = inflow − DOT sold. A shortfall comes out of the buffer balance.
- Break-even DOT price = salaries ÷ inflow, the price at which DOT sold equals inflow.

The year-by-year table uses the same horizon, issuance steps and constant DOT price as above. For each
year:

- Free buffer at year end = buffer balance + all inflow so far − all DOT sold so far.
- Green means that year's inflow covers that year's DOT sold. Amber means the free buffer stays at or
  above 0 while savings are drawn down. Red means the free buffer is below 0.

With the doc's inputs the DAP sells 7.68M DOT per year, half the DOT the doc locks as collateral, and
the break-even price is $0.28. At the defaults, with 21,333 dotUSD per era and DOT at $0.67, it sells
11.62M DOT per year, 49% of the buffer inflow.

## How validator earnings are computed

**Validator earnings** are the self-stake share of the staker pot plus the validator's share of
the incentive budget and of the operational costs. Nominators' rewards are not included. The tool also shows the **gross**
amount, the validator's whole share of the reward with nominators included.

Both pots are shared by era points. A validator with a larger share of the era's points gets a
larger share of the pot. The incentive budget is split by weight × points, and the other validators
are treated as average.

For one era:

- `P` is the total of all era points.
- `pot` is the staker pot, `budget` the incentive budget and `ops` the operational_costs budget, all
  in DOT per era.
- `own` is the validator's self-stake share of its exposure.
- `w` is the validator's incentive weight divided by the mean weight. In era 2371, 37% of
  validators were at 0.64 (~10k DOT self-stake), 14% at 1.10 (30k DOT, the optimum) and 35% at
  1.38 (100k DOT or more, the cap). The default is 1.

Then one era point is worth `(pot + w·budget + ops) / P` gross and `(pot·own + w·budget + ops) / P`
in validator earnings. A month is the era amount times the eras per month, 30 by default.

### Relay points

Relay era points have three sources in the runtime code (Westend at `polkadot-stable2611-rc2`, the
Polkadot runtime is assumed to match).

- 20 points per relay block authored (`staking-async` ah-client, `do_note_author`, `PointsPerBlock`).
- 20 points per backer of each included parachain candidate (`reward_points.rs`, `reward_backing`).
- 20 points per dispute statement.

Approvals and availability bitfields earn nothing. Block authoring gives about 288,000 points per
era, one block per 6 s slot. That is under 1% of the observed 41.6 million. Backing is almost all of
it.

A validator backs the candidates of the core its group is assigned to. With fewer validators the
groups shrink, but each validator still backs about as often. So the tool keeps relay points per
validator fixed. `R`, the relay points per validator per era, is the relay total read from chain
divided by the validators scored. With `N` active validators the relay total is `N·R`.

### Collation points and the draw

At each era start Asset Hub sends the active validator set to each chain. Each chain draws up to
`MaxCollators` validators from the metanodes collating on that chain. A metanode collates on a chain
when it has session keys and a running collator for it. The drawn validators collate next to the
chain's own invulnerables and candidates, and the blocks are split evenly between all of them.

Each chain reports the blocks authored by validators to Asset Hub. Asset Hub credits
`PointsPerService` era points per block. The invulnerables and candidates earn nothing. The tool
assumes no metanode is an invulnerable or candidate on any chain.

Per chain:

- `K` is the number of metanodes collating on the chain, all active validators by default. It counts
  the validator when it collates there. If it does not, `K` drops by one and it is not drawn.
- `n = min(MaxCollators, K)` is the number of drawn validators. `UpTo(n)` caps the draw at n, `All`
  draws all `K` and `None` draws nobody.
- `b = blocks per era / (n + invulnerables and candidates)` is the number of blocks per author.
- `x = PointsPerService · b` is the era points of one drawn validator.
- `q = n / K` is the validator's chance of being picked in an era. It is 0 where the validator does
  not collate.

The collation total is `C = Σ n·x` over the chains, and `P = N·R + C`. The validator earns
`R + Σ q·x` points per era on average over the draws.

## The three options

The tool compares three options for one validator. The other validators keep collating as the
chain settings say.

1. Validates and collates on every chain.
2. Validates only. It is not among the collating metanodes anywhere and earns relay points only.
3. Validates and collates on the selected chains (`--collate-on` in the CLI).

Each option has its own total `P`, because the validator's choice changes who can be drawn. A
validator that only validates earns less than if no validator collated, because the collation
points of the others dilute the fixed payout.

The detailed table also shows a reference row where no validator collates, `(pot + w·budget) / N`.
Averaged over all validators, the reward always equals this reference.

## Break-even

Break-even asks what `validator_incentive` share would let a validator that collates on every chain
cover its metanode cost. Everything else stays fixed. That includes the issuance, the `staker_rewards` share,
points per block, caps, collating metanodes, the self-stake share and the weight.

A validator's earnings grow in a straight line with the share, so the tool solves for it directly.
With `E` eras per month, `R + S` the validator's era points (relay plus its average collation
points), `P` the total era points, `I` the issuance per era and `M` the metanode cost in DOT:

```
E·(R + S) / P · (pot·own + ops + w·I·s) = M
s = (M·P / (E·(R + S)) − pot·own − ops) / (w·I)
```

If the current earnings already cover `M`, the tool says so. That includes the case where
operational costs alone cover it, so `s` would be below 0. If `s` is more than what
`staker_rewards` leaves (100% minus that share), the share alone can't cover the cost. At the
defaults `s` is about 20.3%, against 12.1% today.

### Why points per block don't help in the plain draw

Raising points per block on every chain by a multiple `k` makes collation a larger part of all era
points. A validator's earnings then approach its share of all collation points times the whole pot.
A validator that collates no more often than the average validator holds at most `1/N` of the
collation points. So its earnings can never exceed the amount it would get if no validator
collated. With every validator in the draw this is always the case.

Only a validator that collates more often than average gains from higher points per block. That
happens when fewer metanodes than active validators collate on a chain. For that case the tool also
shows the points per block at which the earnings reach `M`, with `S = Σ q·PointsPerService·b` and
`C1 = Σ n·PointsPerService·b`:

```
E·V·(R + k·S) / (N·R + k·C1) = M
k = R·(M·N − E·V) / (E·V·S − M·C1)
```

Here `V = pot·own + w·budget + ops`. Earnings rise with `k` towards `E·V·S / C1`. If that limit is not
above `M`, points per block alone can't cover the cost.

## Assumptions

- One metanode per validator runs all the time. It runs the whole service layer: relay validation,
  collation and full nodes for the system chains, Bulletin storage, RPC and other services. The tool
  counts only era points from relay validation and collation against its cost. The cost is the same
  in every option.
- Drawn validators author every turn.
- No metanode is an invulnerable or candidate on any chain.
- Relay points per validator stay fixed when the number of validators changes. This assumes the
  number of cores and their use stay the same. If the set shrank so far that backing groups hit
  their minimum size, points per validator could rise.
- The observed relay total fits about 143 backing votes per relay block, for example 29 candidates
  with 5 backers each. This is an inference, not a chain read.
- The incentive weights of the other validators are treated as average.
- Eras last 24 hours and a month has 30 eras.

## What isn't on Polkadot yet

`ValidatorCollators` and `StakingPointsConverter` are not on Polkadot yet. Their values are
proposals. The defaults are the Westend values.

- `MaxCollators`: `UpTo(20)` on each chain.
- `PointsPerService (para, Collation)`: 20 on Asset Hub, 10 on People, 20 on Bulletin.

The DAP operational_costs budget is not on Polkadot yet either. Its default is 0.
