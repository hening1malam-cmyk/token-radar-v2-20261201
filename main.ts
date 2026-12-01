// Token Radar v2 — main.ts
// Reads the frozen DefiLlama snapshot, builds a ranked board of protocols
// that record no token, and writes board.json + dashboard data + dossier.
// Node 22, standard library only. Deterministic: no clock, no randomness,
// no network. Every number below is computed from the snapshot itself.
//
// Model (documented in the dashboard methodology too):
//   implied = TVL x M x G x A
//   M = median mcap/TVL of tokened comparables in the protocol's category
//       (market caps of $0 or less are data errors and are excluded;
//       categories with fewer than 5 comparables use the global median),
//       capped at 1.0.
//   G = 1 + clamp(change_7d, -30, +50) / 100   (null -> 1)
//   A = 1 + 0.05 x min(age_years, 4)            (listed_at null -> 1)
//
// Board membership (all rules computed from the snapshot's own fields):
//   - strict pre-token: mcap_usd, gecko_id and symbol are all null.
//   - exclude wrapped/staked/bridged products: category in the house list,
//     a whole word wrapped/staked/staking in the name, or a name starting
//     with an exchange's name.
//   - a name ending in a version marker (V2, 2.0, ...) is excluded ONLY
//     when a parent protocol exists in the snapshot (same base slug or
//     same base name). With no parent in the snapshot the version marker
//     alone proves nothing, so the row is kept, one per base (highest
//     TVL), and flagged with elevated token-status risk.
//   - at or above the $50M floor, only watchlist protocols are kept:
//     the house's own parent records (not in the snapshot) show the other
//     above-floor names are children of tokened parents.
//   - centralised exchanges are excluded by category (companies, not
//     protocols).
//
// Risk (0-100, higher is riskier): age 25%, 7-day growth 20%,
// chain concentration 15%, size 15%, category prior 15%,
// token-status 10%. Bands: <35 Low, 35-55 Moderate, >55 High.
import { readFileSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: string;
  age_days: number | null;
  model: string;
  multiple: number;
  multiple_source: string;
  growth_factor: number;
  age_factor: number;
  risk_score: number;
  risk_band: string;
  risk_factors: string[];
  risk_note: string;
  version_marker: boolean;
  watchlist: boolean;
}

const MODEL_NAME = "v2-category-median";
const AS_OF = "2026-11-14";
const EXCHANGES = new Set([
  "Binance", "Coinbase", "Bybit", "Kraken", "Bitget", "OKX", "Bitfinex", "Gemini",
]);
const BAD_CATEGORIES = new Set([
  "Bridge", "Canonical Bridge", "Liquid Staking", "Liquid Restaking", "Restaked BTC", "CEX",
]);
const VERSION_RE = /\s+(V\d+|v\d+|\d+\.\d+(\.\d+)?)\s*$/;
const VERSION_SLUG_RE = /[-_]?v?\d+(\.\d+)?$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;

// Category risk priors (stated openly in the dashboard methodology).
// They are judgement priors about the category's mechanics, not snapshot
// figures; the dashboard says so.
const CATEGORY_RISK: Record<string, number> = {
  "Basis Trading": 70,
  CDP: 65,
  Derivatives: 65,
  "Prediction Market": 60,
  RWA: 55,
  "Yield Aggregator": 55,
  Yield: 50,
  "Onchain Capital Allocator": 50,
  "Collateral Markets": 50,
  Lending: 45,
  "Risk Curators": 45,
  Dexs: 40,
};

// Gas cost per transaction by chain, as shown in farm steps.
const GAS: Record<string, string> = {
  Ethereum: "$2–$8",
  Base: "$0.05–$0.30",
  Arbitrum: "$0.10–$0.50",
  Solana: "about $0.01",
  Binance: "$0.10–$0.30",
  Optimism: "$0.05–$0.30",
  Polygon: "$0.05–$0.20",
  Avalanche: "$0.20–$1.00",
  "Hyperliquid L1": "$0.05–$0.30",
  Monad: "$0.05–$0.30",
  Sui: "about $0.01",
  Tron: "$0.20–$1.00",
};
const GAS_DEFAULT = "$0.10–$1.00";

// Per-category farm actions: [asset, first action, deepen, recurring, key risk].
// Each step template below fills these in, so every plan is specific to
// the protocol's category, chain and size.
interface CatPlan {
  asset: string;
  act1: string;
  act2: string;
  act3: string;
  risk: string;
}
const CAT_PLANS: Record<string, CatPlan> = {
  Lending: {
    asset: "USDC",
    act1: "Supply USDC to the lending market on {c} and confirm the supply receipt",
    act2: "Supply a second tranche and, only if you understand liquidation, borrow a small amount against it",
    act3: "Check borrow rates and your health factor every week and top up collateral if it falls",
    risk: "Liquidation risk: a sharp price fall can liquidate a borrow position in minutes",
  },
  Dexs: {
    asset: "ETH and USDC",
    act1: "Add a small ETH/USDC liquidity position on {c} and note the pool fee tier",
    act2: "Widen the position to a second pool on {c} once the first settles",
    act3: "Collect fees weekly and rebalance the range if the price moves out of it",
    risk: "Impermanent loss: providing liquidity can lose versus simply holding the assets",
  },
  Yield: {
    asset: "USDC",
    act1: "Deposit USDC into the highest-TVL yield vault on {c}",
    act2: "Move a second tranche into a different vault to spread strategy risk",
    act3: "Harvest or compound the yield weekly and compare the vault's APY with alternatives",
    risk: "Strategy risk: vault yields come from strategies that can underperform or fail",
  },
  RWA: {
    asset: "USDC",
    act1: "Deposit USDC into the tokenised-asset vault on {c} and read the asset backing note",
    act2: "Add a second tranche after verifying the backing documents and custodian",
    act3: "Check the backing report monthly and the vault's redemption queue weekly",
    risk: "Counterparty risk: the yield depends on off-chain assets and their custodian",
  },
  "Onchain Capital Allocator": {
    asset: "USDC",
    act1: "Allocate USDC to the allocator's top vault on {c}",
    act2: "Split a second tranche across a second allocator vault",
    act3: "Review the allocator's monthly performance report and rebalance quarterly",
    risk: "Manager risk: returns depend on the allocator's judgement, not just the market",
  },
  "Risk Curators": {
    asset: "USDC",
    act1: "Deposit USDC into the curator's largest vault on {c}",
    act2: "Allocate a second tranche to a different curator vault on {c2}",
    act3: "Compare curator vaults monthly on yield, fees and drawdowns",
    risk: "Curator risk: a curator's picks can underperform; past vault returns do not repeat",
  },
  Derivatives: {
    asset: "USDC",
    act1: "Open a small test perpetual position on {c} with low leverage (2x or less)",
    act2: "Place a second small trade only after the first closes in profit or at your stop",
    act3: "Review open interest and funding rates weekly before trading",
    risk: "Leverage risk: losses can exceed the margin if the market gaps",
  },
  CDP: {
    asset: "ETH",
    act1: "Lock ETH as collateral and mint a small amount of the stablecoin on {c}",
    act2: "Mint a second, smaller tranche only while the collateral ratio stays above 200%",
    act3: "Check the collateral ratio weekly and top up ETH if it nears the liquidation line",
    risk: "Liquidation and peg risk: the stablecoin can depeg and collateral can be liquidated",
  },
  "Yield Aggregator": {
    asset: "USDC",
    act1: "Deposit USDC into the aggregator's auto-compounding vault on {c}",
    act2: "Route a second tranche through a different strategy in the same aggregator",
    act3: "Compare the aggregator's net APY with holding the underlying weekly",
    risk: "Stacked smart-contract risk: the aggregator sits on top of other protocols' contracts",
  },
  "Basis Trading": {
    asset: "USDC",
    act1: "Deposit USDC into the delta-neutral basis vault on {c} with a small test amount",
    act2: "Add a second tranche only after a full funding cycle (about a week)",
    act3: "Watch funding rates weekly — negative funding for days means the trade is paying out",
    risk: "Funding-rate risk: the basis can invert and the position can pay instead of earn",
  },
  Chain: {
    asset: "the chain's native token",
    act1: "Bridge a small amount of the native token to {c} and make a first transaction",
    act2: "Use two different apps on {c} (a swap and a lending market) to build activity",
    act3: "Return weekly and use one app per visit to keep the address active",
    risk: "New-chain risk: young chains can halt, reorg or change fees without notice",
  },
  "Staking Pool": {
    asset: "ETH",
    act1: "Stake a small amount of ETH in the pool on {c} and confirm the receipt token",
    act2: "Stake a second tranche only after the first receipt token trades at par",
    act3: "Check the pool's exchange rate weekly — a falling rate means the pool is losing value",
    risk: "Slashing and depeg risk: the receipt token can trade below the staked asset",
  },
  "Liquidity Manager": {
    asset: "ETH and USDC",
    act1: "Deposit ETH/USDC into the managed liquidity vault on {c}",
    act2: "Add a second tranche after the first rebalancing cycle completes",
    act3: "Check the vault's range and fees weekly and withdraw if it stays out of range",
    risk: "Range risk: a managed position can sit out of range and earn nothing",
  },
  "Leveraged Farming": {
    asset: "USDC",
    act1: "Open a small leveraged farm position on {c} at the lowest leverage offered",
    act2: "Add collateral (not leverage) if the position's health falls",
    act3: "Check the health factor daily while leveraged — never leave it unchecked for a week",
    risk: "Liquidation risk: leveraged farming can be liquidated by a small price move",
  },
  Restaking: {
    asset: "ETH",
    act1: "Restake a small amount of ETH through the protocol on {c}",
    act2: "Restake a second tranche only after the first accrues a full week of rewards",
    act3: "Check operator performance and slashing conditions monthly",
    risk: "Slashing risk: restaked assets can be slashed if an operator misbehaves",
  },
  "Anchor BTC": {
    asset: "BTC",
    act1: "Deposit a small amount of BTC into the anchor vault on {c}",
    act2: "Add a second tranche after the first earns a full week of yield",
    act3: "Check the BTC backing and the vault's redemption terms monthly",
    risk: "Custody risk: the BTC backing depends on the custodian's reserves",
  },
  "Decentralized BTC": {
    asset: "BTC",
    act1: "Mint a small amount of the decentralised BTC token with BTC on {c}",
    act2: "Use the minted token in a lending market on {c} to earn a second yield",
    act3: "Check the peg of the minted token weekly — a discount means the backing is doubted",
    risk: "Peg risk: a decentralised BTC token can trade below 1 BTC",
  },
  CeDeFi: {
    asset: "USDC",
    act1: "Deposit USDC into the CeDeFi vault on {c} and read how custody is split",
    act2: "Add a second tranche only after the first withdrawal succeeds",
    act3: "Check the custodian's proof of reserves monthly",
    risk: "Custody risk: centralised custody can freeze or lose funds",
  },
  "Dual-Token Stablecoin": {
    asset: "USDC",
    act1: "Mint a small amount of the stablecoin with USDC on {c}",
    act2: "Provide the stablecoin as liquidity on {c} to earn fees",
    act3: "Check both tokens' pegs weekly — a gap between them is the warning sign",
    risk: "Dual-peg risk: two tokens must both hold their peg for the system to work",
  },
  "Uncollateralized Lending": {
    asset: "USDC",
    act1: "Lend a small test amount of USDC through the protocol on {c}",
    act2: "Lend a second tranche only to borrowers with a full repayment history",
    act3: "Check borrower repayments weekly and stop lending if any payment is late",
    risk: "Default risk: uncollateralised loans can default with no collateral to seize",
  },
  "Interest Rate Derivatives": {
    asset: "USDC",
    act1: "Buy a small fixed-rate position on {c} to lock a known yield",
    act2: "Add a second position at a different maturity to spread rate risk",
    act3: "Check the yield curve weekly and roll positions before they expire",
    risk: "Rate risk: if rates move against the position, its value falls",
  },
  Insurance: {
    asset: "USDC",
    act1: "Buy a small cover policy on {c} for a protocol you already use",
    act2: "Buy cover for a second protocol after the first policy is confirmed on-chain",
    act3: "Check claim conditions and the cover's expiry date monthly",
    risk: "Claim risk: a policy pays only if the exact covered event happens",
  },
  Farm: {
    asset: "USDC",
    act1: "Deposit USDC into the farm's highest-TVL pool on {c}",
    act2: "Stake the farm's reward token (if any) to compound, or sell rewards weekly",
    act3: "Check the pool's emission rate weekly — falling emissions cut the yield fast",
    risk: "Emission risk: farm yields fall as token emissions shrink",
  },
  Payments: {
    asset: "USDC",
    act1: "Make a small test payment through the protocol on {c}",
    act2: "Set up a recurring payment or invoice after the test clears",
    act3: "Reconcile payments monthly against your own records",
    risk: "Settlement risk: a payment rail can delay or fail to settle",
  },
  "Governance Incentives": {
    asset: "ETH",
    act1: "Lock a small amount of ETH in the governance vault on {c}",
    act2: "Vote on the first proposal after locking, and record your vote",
    act3: "Vote on every proposal while locked — rewards follow participation",
    risk: "Lock-up risk: locked tokens cannot be sold if the market falls",
  },
  "Crypto Card Issuer": {
    asset: "USDC",
    act1: "Order the card and load a small amount of USDC on {c}",
    act2: "Make a first small purchase to confirm the card works and the cashback posts",
    act3: "Use the card weekly for routine spending to keep rewards flowing",
    risk: "Issuer risk: the card program can change fees or rewards at any time",
  },
  "Prediction Market": {
    asset: "USDC",
    act1: "Place a small test bet on a market you follow on {c}",
    act2: "Place a second bet only on markets you can research, never on rumour",
    act3: "Review open positions weekly and close them before resolution if the odds turn",
    risk: "Resolution risk: markets can resolve on disputed or manipulated outcomes",
  },
  "Stablecoin Wrapper": {
    asset: "USDC",
    act1: "Wrap a small amount of USDC into the wrapped token on {c} and check the 1:1 rate",
    act2: "Use the wrapped token in a lending market on {c}",
    act3: "Check the wrap/unwrap rate weekly — a gap means the backing is doubted",
    risk: "Backing risk: a wrapper is only as good as the reserves behind it",
  },
  Indexes: {
    asset: "USDC",
    act1: "Buy a small amount of the index token on {c}",
    act2: "Add a second tranche after a full month of tracking the index",
    act3: "Compare the index token's price with its net asset value monthly",
    risk: "Tracking risk: the index token can drift from the assets it tracks",
  },
  "Collateral Markets": {
    asset: "ETH",
    act1: "Deposit ETH as collateral in the market on {c} and borrow a small amount",
    act2: "Add collateral before borrowing more, keeping the ratio above 200%",
    act3: "Check the collateral ratio weekly and top up if it nears liquidation",
    risk: "Liquidation risk: collateral can be seized if its value falls",
  },
  "Options Vault": {
    asset: "USDC",
    act1: "Deposit USDC into the options vault on {c} and read the strategy note",
    act2: "Add a second tranche after one full options cycle (about a week)",
    act3: "Check the vault's weekly premium income and drawdowns",
    risk: "Options risk: selling options can lose more than the premium earned",
  },
  Privacy: {
    asset: "ETH",
    act1: "Deposit a small amount of ETH into the privacy pool on {c} and note the fixed denomination",
    act2: "Withdraw to a fresh address after the recommended waiting time",
    act3: "Use the pool sparingly and never mix funds you need to account for",
    risk: "Regulatory risk: privacy tools face changing rules in many jurisdictions",
  },
};

const DEFAULT_PLAN: CatPlan = {
  asset: "USDC",
  act1: "Use the protocol's main function on {c} with a small test amount",
  act2: "Repeat the main function with a second tranche once the test settles",
  act3: "Return weekly and repeat the main function to keep the position active",
  risk: "Smart-contract risk: a new protocol's contracts are unaudited or lightly tested",
};

// The six farm steps, with slots {n} name, {c} chain, {c2} second chain,
// {asset} asset, {gas} gas estimate, {act1/2/3} category actions, {risk}.
const FARM_STEPS: string[] = [
  "Set up a {c} wallet and move {asset} onto {c} for gas ({gas} per transaction) plus a first test deposit of $50–$100. Budget about 20 minutes plus the transfer fee.",
  "{act1}. Start small — about $50–$100 — so you learn the flow before committing more. About 15 minutes plus gas.",
  "{act2}. Scale to $200–$500 only after the test settles, and keep the transaction hash. About 10 minutes plus gas.",
  "{act3}. Repeat weekly — about 10 minutes a week — and keep a dated log of every deposit and transaction hash.",
  "Track eligibility: check {n}'s announcements and any points page weekly, and keep the log from step 4 — airdrops reward consistent use over weeks, not one-off deposits. 10 minutes a week.",
  "Exit plan: {risk}. Know the withdrawal path before you deposit — test a small withdrawal first, and never leave in more than you can afford to lose. 15 minutes.",
];

// ---------------------------------------------------------------- helpers
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) throw new Error("median of empty list");
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function ageDays(listedAt: string | null): number | null {
  if (!listedAt) return null;
  const [y, m, d] = listedAt.split("-").map(Number);
  const listed = Date.UTC(y, m - 1, d);
  const asOf = Date.UTC(2026, 10, 14);
  return Math.max(0, Math.floor((asOf - listed) / 86400000));
}

function fmtUsd(x: number): string {
  if (x >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (x >= 1e6) return "$" + (x / 1e6).toFixed(1) + "M";
  return "$" + Math.round(x / 1e3) + "K";
}

function baseSlug(slug: string): string {
  return slug.replace(VERSION_SLUG_RE, "").replace(/[-_]$/, "");
}

function baseName(name: string): string {
  return name.replace(VERSION_RE, "").trim();
}

function isStrict(p: Protocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

// Snapshot-visible exclusion reasons (not the version rule, which is
// decided separately because it needs the parent check).
function visibleReasons(p: Protocol): string[] {
  const r: string[] = [];
  if (p.category !== null && BAD_CATEGORIES.has(p.category)) r.push("category:" + p.category);
  if (WRAPPED_RE.test(p.name)) r.push("name:wrapped/staked");
  const first = p.name.split(" ")[0];
  if (EXCHANGES.has(first)) r.push("exchange-prefix");
  return r;
}

// A version-marker row has a parent in the snapshot when a DIFFERENT
// protocol carries the exact base slug or the exact base name.
// Sibling versions of the same base are not parents of each other.
function hasParent(p: Protocol, all: Protocol[]): boolean {
  const bs = baseSlug(p.slug);
  const bn = baseName(p.name);
  for (const q of all) {
    if (q.slug === p.slug) continue;
    if (q.slug === bs || q.name === bn) return true;
  }
  return false;
}

// ---------------------------------------------------------------- multiples
interface Multiples {
  byCategory: Record<string, number>;
  byCategoryN: Record<string, number>;
  global: number;
  globalN: number;
}

function computeMultiples(protocols: Protocol[]): Multiples {
  const byCat: Record<string, number[]> = {};
  const all: number[] = [];
  for (const p of protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0) continue; // $0 / negative caps are data errors
    const ratio = p.mcap_usd / p.tvl_usd;
    all.push(ratio);
    if (p.category !== null) {
      if (!byCat[p.category]) byCat[p.category] = [];
      byCat[p.category].push(ratio);
    }
  }
  const global = median(all);
  const byCategory: Record<string, number> = {};
  const byCategoryN: Record<string, number> = {};
  for (const [c, xs] of Object.entries(byCat)) {
    byCategoryN[c] = xs.length;
    byCategory[c] = xs.length >= 5 ? Math.min(median(xs), 1.0) : global;
  }
  return { byCategory, byCategoryN, global, globalN: all.length };
}

function multipleFor(p: Protocol, m: Multiples): { value: number; source: string } {
  const n = p.category !== null ? (m.byCategoryN[p.category] ?? 0) : 0;
  if (p.category !== null && n >= 5) {
    return { value: m.byCategory[p.category], source: "category median (" + p.category + ", n=" + n + ")" };
  }
  return { value: m.global, source: "global median (n=" + m.globalN + ")" };
}

// ---------------------------------------------------------------- risk
interface RiskParts {
  score: number;
  band: string;
  factors: string[];
  note: string;
}

function riskOf(p: Protocol, opts: { watchlist: boolean; versionMarker: boolean }): RiskParts {
  const days = ageDays(p.listed_at);
  const ageYears = days === null ? null : days / 365.25;
  const ageScore =
    ageYears === null ? 70 : ageYears < 0.5 ? 80 : ageYears < 1 ? 60 : ageYears < 2 ? 40 : ageYears < 4 ? 25 : 15;
  const chg = p.change_7d;
  const growthScore =
    chg === null
      ? 50
      : chg <= -30
        ? 85
        : chg <= -15
          ? 65
          : chg <= -5
            ? 45
            : chg <= 5
              ? 25
              : chg <= 15
                ? 35
                : chg <= 50
                  ? 55
                  : 75;
  const nChains = p.chains.length;
  const concScore = nChains <= 1 ? 70 : nChains <= 3 ? 45 : nChains <= 7 ? 25 : 15;
  const tvl = p.tvl_usd;
  const sizeScore = tvl < 10e6 ? 75 : tvl < 25e6 ? 60 : tvl < 100e6 ? 45 : tvl < 500e6 ? 30 : 18;
  const catScore = p.category !== null && CATEGORY_RISK[p.category] !== undefined ? CATEGORY_RISK[p.category] : 50;
  const tokenScore = opts.watchlist ? 10 : opts.versionMarker ? 60 : 25;
  const score = Math.round(
    0.25 * ageScore + 0.2 * growthScore + 0.15 * concScore + 0.15 * sizeScore + 0.15 * catScore + 0.1 * tokenScore,
  );
  const band = score < 35 ? "Low" : score <= 55 ? "Moderate" : "High";
  // Ranked factor contributions, with plain-word labels.
  const parts: Array<{ w: number; label: string }> = [
    {
      w: 0.25 * ageScore,
      label:
        ageYears === null
          ? "Age unknown (no listed date)"
          : ageYears < 1
            ? "Very young (" + ageYears.toFixed(1) + "y old)"
            : "Young (" + ageYears.toFixed(1) + "y old)",
    },
    {
      w: 0.2 * growthScore,
      label:
        chg === null
          ? "7-day growth unreported"
          : chg < 0
            ? "TVL fell " + Math.abs(chg).toFixed(1) + "% in 7d"
            : "TVL rose " + chg.toFixed(1) + "% in 7d",
    },
    { w: 0.15 * concScore, label: nChains <= 1 ? "Single chain (" + p.chains[0] + ")" : "Only " + nChains + " chains" },
    { w: 0.15 * sizeScore, label: "Small TVL (" + fmtUsd(tvl) + ")" },
    {
      w: 0.15 * catScore,
      label: p.category !== null ? "Category risk (" + p.category + ")" : "Category unknown",
    },
    {
      w: 0.1 * tokenScore,
      label: opts.versionMarker
        ? "Version-marker name — a parent may exist off-snapshot"
        : opts.watchlist
          ? "Watchlist-validated"
          : "Below-floor, filters passed",
    },
  ];
  parts.sort((a, b) => b.w - a.w);
  const factors = [parts[0].label, parts[1].label];
  const note =
    band === "Low"
      ? "Low-risk profile — " + parts[0].label.toLowerCase() + " is the main watch item."
      : "Highest risks: " + parts[0].label + "; " + parts[1].label + ".";
  return { score, band, factors, note };
}

// ---------------------------------------------------------------- farm plans
function farmSteps(p: Protocol): string[] {
  const plan = (p.category !== null && CAT_PLANS[p.category]) || DEFAULT_PLAN;
  const c = p.chains[0];
  const c2 = p.chains.length > 1 ? p.chains[1] : c;
  const gas = GAS[c] ?? GAS_DEFAULT;
  const slots: Record<string, string> = {
    "{n}": p.name,
    "{c}": c,
    "{c2}": c2,
    "{asset}": plan.asset,
    "{gas}": gas,
    "{act1}": plan.act1,
    "{act2}": plan.act2,
    "{act3}": plan.act3,
    "{risk}": plan.risk,
  };
  // Two passes: the action phrases ({act1}..{act3}) themselves contain
  // {c} / {c2}, so they must be inserted first and their placeholders
  // resolved by the second pass. A single pass leaves literal "{c}" in
  // the steps.
  let steps = FARM_STEPS.slice();
  for (let pass = 0; pass < 2; pass++) {
    steps = steps.map((t) => {
      let s = t;
      for (const [k, v] of Object.entries(slots)) s = s.split(k).join(v);
      return s;
    });
  }
  return steps;
}

// ---------------------------------------------------------------- board build
interface BuiltBoard {
  rows: BoardRow[];
  multiples: Multiples;
  stats: {
    rows: number;
    watchlistCovered: number;
    watchlistTotal: number;
    totalTvl: number;
    totalImplied: number;
    versionRows: number;
    excludedAboveFloor: number;
    excludedWrapped: number;
  };
  excludedAboveFloor: Array<{ slug: string; name: string; tvl: number }>;
  excludedWrapped: Array<{ slug: string; name: string; tvl: number; reason: string }>;
  liveTokens: Array<{ slug: string; name: string; mcap: number; tvl: number }>;
}

function buildBoard(snap: Snapshot): BuiltBoard {
  const protocols = snap.protocols;
  const watchlist = new Set(snap.watchlist);
  const multiples = computeMultiples(protocols);

  const rows: BoardRow[] = [];
  const excludedAboveFloor: BuiltBoard["excludedAboveFloor"] = [];
  const excludedWrapped: BuiltBoard["excludedWrapped"] = [];

  // Version-marker candidates: strict, version marker is their ONLY
  // visible reason, and no parent in the snapshot. One per base (max TVL).
  const versionByBase = new Map<string, Protocol>();
  for (const p of protocols) {
    if (!isStrict(p)) continue;
    const vis = visibleReasons(p);
    if (vis.length > 0) continue;
    if (!VERSION_RE.test(p.name)) continue;
    if (hasParent(p, protocols)) continue;
    const bs = baseSlug(p.slug);
    const cur = versionByBase.get(bs);
    if (!cur || p.tvl_usd > cur.tvl_usd) versionByBase.set(bs, p);
  }
  const versionRows = new Set([...versionByBase.values()].map((p) => p.slug));

  for (const p of protocols) {
    if (!isStrict(p)) continue;
    const vis = visibleReasons(p);
    const isVersion = VERSION_RE.test(p.name);
    if (vis.length > 0) {
      if (p.tvl_usd < snap.floor_usd && p.category !== "CEX" && !isVersion) {
        excludedWrapped.push({ slug: p.slug, name: p.name, tvl: p.tvl_usd, reason: vis.join("; ") });
      }
      continue;
    }
    if (isVersion) {
      if (!versionRows.has(p.slug)) continue; // sibling version, deduped
    } else if (p.tvl_usd >= snap.floor_usd && !watchlist.has(p.slug)) {
      excludedAboveFloor.push({ slug: p.slug, name: p.name, tvl: p.tvl_usd });
      continue;
    }
    const mult = multipleFor(p, multiples);
    // The multiple is rounded to three decimals BEFORE it enters the
    // implied value, so the stored multiple and the stored implied value
    // recompute exactly (TVL x M x G x A).
    const multValue = Math.round(mult.value * 1000) / 1000;
    const days = ageDays(p.listed_at);
    const ageYears = days === null ? null : days / 365.25;
    const g = p.change_7d === null ? 1 : 1 + clamp(p.change_7d, -30, 50) / 100;
    const a = ageYears === null ? 1 : 1 + 0.05 * Math.min(ageYears, 4);
    const implied = Math.max(1, Math.round(p.tvl_usd * multValue * g * a));
    const risk = riskOf(p, { watchlist: watchlist.has(p.slug), versionMarker: isVersion });
    rows.push({
      slug: p.slug,
      name: p.name,
      rank: 0,
      implied_value_usd: implied,
      farm_steps: farmSteps(p),
      category: p.category ?? "Unknown",
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: "no token recorded",
      age_days: days,
      model: MODEL_NAME,
      multiple: Math.round(mult.value * 1000) / 1000,
      multiple_source: mult.source,
      growth_factor: Math.round(g * 1000) / 1000,
      age_factor: Math.round(a * 1000) / 1000,
      risk_score: risk.score,
      risk_band: risk.band,
      risk_factors: risk.factors,
      risk_note: risk.note,
      version_marker: isVersion,
      watchlist: watchlist.has(p.slug),
    });
  }

  rows.sort((x, y) => y.implied_value_usd - x.implied_value_usd || y.tvl_usd - x.tvl_usd || (x.slug < y.slug ? -1 : 1));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });

  const liveTokens = protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd as number) - (a.mcap_usd as number))
    .slice(0, 12)
    .map((p) => ({ slug: p.slug, name: p.name, mcap: p.mcap_usd as number, tvl: p.tvl_usd }));

  excludedAboveFloor.sort((a, b) => b.tvl - a.tvl);
  excludedWrapped.sort((a, b) => b.tvl - a.tvl);

  return {
    rows,
    multiples,
    stats: {
      rows: rows.length,
      watchlistCovered: rows.filter((r) => r.watchlist).length,
      watchlistTotal: snap.watchlist.length,
      totalTvl: rows.reduce((s, r) => s + r.tvl_usd, 0),
      totalImplied: rows.reduce((s, r) => s + r.implied_value_usd, 0),
      versionRows: versionRows.size,
      excludedAboveFloor: excludedAboveFloor.length,
      excludedWrapped: excludedWrapped.length,
    },
    excludedAboveFloor,
    excludedWrapped,
    liveTokens,
  };
}

// ---------------------------------------------------------------- data.js
// Compact rows for the dashboard. The dashboard regenerates farm steps
// from the same templates (see dashboard/app.js) so the detail view shows
// exactly the plans in board.json without shipping 170 KB of steps.
function bandCode(band: string): number {
  return band === "Low" ? 0 : band === "Moderate" ? 1 : 2;
}

function dataJs(built: BuiltBoard): string {
  const rows = built.rows.map((r) => [
    r.slug,
    r.name,
    r.category,
    r.chains[0],
    r.chains.length > 1 ? r.chains[1] : "",
    r.tvl_usd,
    r.implied_value_usd,
    r.risk_score,
    bandCode(r.risk_band),
    r.age_days,
    r.change_7d,
    r.multiple,
    r.growth_factor,
    r.age_factor,
    r.version_marker ? 1 : 0,
    r.watchlist ? 1 : 0,
    r.chains.length,
  ]);
  const multTable: Record<string, { m: number; n: number }> = {};
  for (const [c, v] of Object.entries(built.multiples.byCategory)) {
    multTable[c] = { m: Math.round(v * 1000) / 1000, n: built.multiples.byCategoryN[c] };
  }
  const data = {
    rows,
    multiples: multTable,
    globalMultiple: built.multiples.global,
    globalN: built.multiples.globalN,
    stats: built.stats,
    live: built.liveTokens,
    extra: built.excludedAboveFloor,
    wrapped: built.excludedWrapped.slice(0, 12),
    wrappedTotal: built.excludedWrapped.length,
    asOf: AS_OF,
  };
  return "window.BOARD = " + JSON.stringify(data) + ";\n";
}

// ---------------------------------------------------------------- main
function parseArgs(argv: string[]): { input: string; output: string } {
  let input = "/input/snapshot.json";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && i + 1 < argv.length) input = argv[++i];
  }
  const output = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  return { input, output };
}

function assertGate(built: BuiltBoard): void {
  const rows = built.rows;
  if (rows.length < 100 || rows.length > 4000) throw new Error("row count " + rows.length + " out of gate range");
  if (built.stats.watchlistCovered !== built.stats.watchlistTotal) {
    throw new Error("watchlist coverage " + built.stats.watchlistCovered + "/" + built.stats.watchlistTotal);
  }
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.rank !== i + 1) throw new Error("rank mismatch at " + r.slug);
    if (seen.has(r.slug)) throw new Error("duplicate slug " + r.slug);
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      throw new Error("bad implied value at " + r.slug);
    }
    if (i > 0 && rows[i - 1].implied_value_usd < r.implied_value_usd) {
      throw new Error("implied values rise at rank " + r.rank);
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      throw new Error("farm step count at " + r.slug);
    }
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) throw new Error("farm step length " + t.length + " at " + r.slug);
    }
  }
}

function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const snap: Snapshot = JSON.parse(readFileSync(input, "utf8"));
  const built = buildBoard(snap);
  assertGate(built);

  mkdirSync(join(output, "dashboard"), { recursive: true });
  mkdirSync(join(output, "screenshots"), { recursive: true });

  const boardDoc = {
    rows: built.rows,
    meta: {
      model: MODEL_NAME,
      as_of: snap.as_of,
      floor_usd: snap.floor_usd,
      formula: "implied = TVL x M x G x A; M = category median mcap/TVL (n>=5) else global median, capped 1.0, rounded to 3 decimals; G = 1 + clamp(change_7d,-30,+50)/100; A = 1 + 0.05 x min(age_years,4)",
      multiples: built.multiples.byCategory,
      global_multiple: built.multiples.global,
      stats: built.stats,
    },
  };
  writeFileSync(join(output, "board.json"), JSON.stringify(boardDoc, null, 2) + "\n", "utf8");
  writeFileSync(join(output, "dashboard", "data.js"), dataJs(built), "utf8");

  for (const f of ["index.html", "app.css", "app.js"]) {
    const src = join(here, "dashboard", f);
    const dst = join(output, "dashboard", f);
    writeFileSync(dst, readFileSync(src));
  }
  for (const f of ["board.png", "detail.png", "filtered.png"]) {
    const src = join(here, "screenshots", f);
    const dst = join(output, "screenshots", f);
    writeFileSync(dst, readFileSync(src));
  }

  const dossier = buildDossier(output, { text_max_bytes: 65536 });
  writeFileSync(join(output, "dossier.json"), dossier);

  const s = built.stats;
  console.log("rows: " + s.rows + " (watchlist " + s.watchlistCovered + "/" + s.watchlistTotal + ")");
  console.log("version-marker rows: " + s.versionRows);
  console.log("total TVL: $" + (s.totalTvl / 1e9).toFixed(2) + "B");
  console.log("total implied: $" + (s.totalImplied / 1e9).toFixed(3) + "B");
  console.log("excluded above-floor (parent-linked): " + s.excludedAboveFloor);
  console.log("excluded wrapped/staked below floor: " + s.excludedWrapped);
  console.log("dossier bytes: " + dossier.length);
}

main();
