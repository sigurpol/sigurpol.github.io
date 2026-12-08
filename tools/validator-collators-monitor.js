// Chain reads and health checks for validator-collators-monitor.html. No DOM code, so Node can run
// it for cross-checks. Mirrors polkadot-sdk my_scripts/validator_collators_reports.py.
import { AccountId, createClient, getSs58AddressInfo } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";

export const NETWORKS = {
  westend: {
    label: "Westend",
    ss58: 42,
    subscan: "https://assethub-westend.subscan.io",
    relay: { key: "relay", name: "Relay chain", url: "wss://westend-rpc.polkadot.io" },
    chains: [
      { key: "asset-hub", name: "Asset Hub", para: 1000, blockMs: 2000, url: "wss://westend-asset-hub-rpc.polkadot.io" },
      { key: "people", name: "People", para: 1004, blockMs: 2000, url: "wss://westend-people-rpc.polkadot.io" },
      { key: "bulletin", name: "Bulletin", para: 1010, blockMs: 6000, url: "wss://westend-bulletin-rpc.polkadot.io" },
    ],
  },
  polkadot: {
    label: "Polkadot",
    ss58: 0,
    subscan: "https://assethub-polkadot.subscan.io",
    relay: { key: "relay", name: "Relay chain", url: "wss://rpc.polkadot.io" },
    chains: [
      { key: "asset-hub", name: "Asset Hub", para: 1000, blockMs: 2000, url: "wss://polkadot-asset-hub-rpc.polkadot.io" },
      { key: "people", name: "People", para: 1004, blockMs: 2000, url: "wss://polkadot-people-rpc.polkadot.io" },
      { key: "bulletin", name: "Bulletin", para: 1010, blockMs: 6000, url: "wss://bulletin-rpc.polkadot.io" },
    ],
  },
};

// Asset Hub blocks after the report's timestamp scanned for the credit, as in the script.
const CREDIT_SCAN = 40;
const CREDIT_EVENTS = new Set(["BlocksCredited", "BlocksIgnored"]);
const ERA_PALLETS = new Set(["ValidatorCollators", "ValidatorSetAnnouncer"]);
const COLLATION = { type: "Collation" };
// Extra Asset Hub blocks read when an announcement to some chain is not in the set-arrival window.
const ANNOUNCE_EXTRA = 30;
// Time around the expected early report that is scanned for it.
const EARLY_BEFORE = 30_000;
const EARLY_AFTER = 120_000;
// Most report windows read to cover one Aura round of authors.
const MAX_WINDOWS = 24;
const RPC_TIMEOUT = 30_000;
// Most block reads in flight per chain when reading the turns of a whole era.
const READ_BATCH = 20;
// Percentage points a drawn validator's blocks per turn may sit below the other collators' before it is flagged.
const TURNS_MARGIN = 0.05;
// Fewer expected blocks than this many slots' worth are too few to judge a rate.
const TURNS_MIN_SLOTS = 4;
// Measured block time this far off the configured one makes the expected blocks unreliable.
const BLOCK_MS_TOLERANCE = 0.1;

const withTimeout = (p, what) =>
  Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${what}`)), RPC_TIMEOUT)),
  ]);

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const accountKey = (ss58) => toHex(getSs58AddressInfo(ss58).publicKey);
export const toSs58 = (address, prefix) => AccountId(prefix).dec(getSs58AddressInfo(address).publicKey);

class Chain {
  constructor(def) {
    this.def = def;
    this.client = createClient(getWsProvider(def.url));
    this.api = this.client.getUnsafeApi();
    this.hashes = new Map();
    this.stamps = new Map();
    this.eventsByNumber = new Map();
    this.atBlock = new Map();
    this.setsBySession = new Map();
    this.inFlight = 0;
    this.queued = [];
    this.items = null;
    this.msPerBlock = null;
  }

  async head() {
    const [best] = await withTimeout(this.client.getBestBlocks(), `${this.def.name} best block`);
    this.best = best;
    // Rebuilt after a runtime upgrade, so pallets added by the upgrade are seen without a reload.
    const { specVersion } = await withTimeout(this.client._request("state_getRuntimeVersion", [best.hash]), "runtime version");
    if (specVersion !== this.specVersion) {
      this.specVersion = specVersion;
      this.items = null;
    }
    if (!this.items) {
      const md = unifyMetadata(decAnyMetadata(await withTimeout(this.client.getMetadata(best.hash), "metadata")));
      this.items = new Set(
        md.pallets.flatMap((p) => [
          p.name,
          ...(p.storage?.items ?? []).map((i) => `${p.name}.${i.name}`),
          ...p.constants.map((c) => `${p.name}.${c.name}`),
        ]),
      );
      // Variants of the `Parameters` key, i.e. the parameter groups this runtime has.
      const params = md.pallets.find((p) => p.name === "Parameters")?.storage?.items.find((i) => i.name === "Parameters");
      const keyDef = params?.type?.tag === "map" ? md.lookup[params.type.value.key]?.def : undefined;
      this.paramGroups = new Set(keyDef?.tag === "variant" ? keyDef.value.map((v) => v.name) : []);
    }
    return best;
  }

  has(path) {
    return this.items.has(path);
  }

  // Storage at the best block, or `undefined` when the item is not in this runtime.
  async q(path, ...args) {
    if (!this.has(path)) return undefined;
    const [pallet, item] = path.split(".");
    return withTimeout(this.api.query[pallet][item].getValue(...args, { at: this.best.hash }), path);
  }

  async entries(path) {
    if (!this.has(path)) return undefined;
    const [pallet, item] = path.split(".");
    return withTimeout(this.api.query[pallet][item].getEntries({ at: this.best.hash }), path);
  }

  async constant(path) {
    if (!this.has(path)) return undefined;
    const [pallet, item] = path.split(".");
    return this.api.constants[pallet][item]({ at: this.best.hash });
  }

  async hash(n) {
    if (!this.hashes.has(n)) {
      const p = withTimeout(this.client._request("chain_getBlockHash", [n]), `hash #${n}`).then((h) => {
        if (!h) throw new Error(`no block #${n}`);
        return h;
      });
      p.catch(() => this.hashes.delete(n));
      this.hashes.set(n, p);
    }
    return this.hashes.get(n);
  }

  async timestamp(n) {
    if (!this.stamps.has(n)) {
      const p = this.hash(n)
        .then((at) => withTimeout(this.api.query.Timestamp.Now.getValue({ at }), `timestamp #${n}`))
        .then(Number);
      p.catch(() => this.stamps.delete(n));
      this.stamps.set(n, p);
    }
    return this.stamps.get(n);
  }

  async events(n) {
    if (!this.eventsByNumber.has(n)) {
      const p = this.hash(n)
        .then((at) => withTimeout(this.api.query.System.Events.getValue({ at }), `events #${n}`))
        .then((evs) => evs.map(({ event }) => ({ pallet: event.type, name: event.value.type, value: event.value.value })));
      p.catch(() => this.eventsByNumber.delete(n));
      this.eventsByNumber.set(n, p);
    }
    return this.eventsByNumber.get(n);
  }

  // `fn()` once fewer than READ_BATCH limited reads are in flight on this chain.
  async limited(fn) {
    while (this.inFlight >= READ_BATCH) await new Promise((resolve) => this.queued.push(resolve));
    this.inFlight++;
    try {
      return await fn();
    } finally {
      this.inFlight--;
      this.queued.shift()?.();
    }
  }

  // Storage item `path` at block `n`.
  read(path, n) {
    const [pallet, item] = path.split(".");
    const query = this.api.query[pallet][item];
    return this.limited(async () => {
      const at = await this.hash(n);
      return withTimeout(item === "AuthoredBlocks" ? query.getEntries({ at }) : query.getValue({ at }), `${path} #${n}`);
    });
  }

  // Storage item `path` at block `n`, cached until the next draw. Failed reads are dropped from the cache and retried.
  at(path, n, map = (v) => v) {
    const cacheKey = `${path}@${n}`;
    if (!this.atBlock.has(cacheKey)) {
      const p = this.read(path, n).then(map);
      p.catch(() => this.atBlock.delete(cacheKey));
      this.atBlock.set(cacheKey, p);
    }
    return this.atBlock.get(cacheKey);
  }

  slotAt(n) {
    return this.at("Aura.CurrentSlot", n, Number);
  }

  sessionAt(n) {
    return this.at("Session.CurrentIndex", n, Number);
  }

  receivedAtAt(n) {
    return this.at("ValidatorCollators.ExternalSetReceivedAt", n, (v) => (v === undefined ? undefined : Number(v)));
  }

  // Session.Validators only changes with Session.CurrentIndex, so it is cached per session.
  async validatorsAt(n) {
    const session = await this.sessionAt(n);
    if (!this.setsBySession.has(session)) {
      const p = this.read("Session.Validators", n).then((list) => list.map(accountKey));
      p.catch(() => this.setsBySession.delete(session));
      this.setsBySession.set(session, p);
    }
    return this.setsBySession.get(session);
  }

  // Drops the per-block reads of the previous draw's span, and the cached blocks before `drawAt`.
  forgetSpan(drawAt) {
    this.atBlock.clear();
    this.setsBySession.clear();
    this.spanEarly = undefined;
    for (const cache of [this.hashes, this.stamps, this.eventsByNumber]) {
      for (const n of cache.keys()) if (n < drawAt) cache.delete(n);
    }
  }

  // AuthoredBlocks at block `n` as account key to count.
  authoredAt(n) {
    return this.at("ValidatorCollators.AuthoredBlocks", n, (entries) => new Map(entries.map((e) => [accountKey(e.keyArgs[0]), e.value])));
  }

  // First block in `lo..=hi` where `test` holds, for a test that stays true once true. `undefined` if none.
  async firstWhere(lo, hi, test) {
    if (lo > hi || !(await test(hi))) return undefined;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await test(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  async blockMs() {
    if (this.msPerBlock === null) {
      const best = this.best.number;
      const from = Math.max(best - 1000, 1);
      this.msPerBlock = best > from ? ((await this.timestamp(best)) - (await this.timestamp(from))) / (best - from) : 6000;
    }
    return this.msPerBlock;
  }

  // First block whose timestamp is at least `ts`, or best + 1 when none is yet.
  async firstBlockAtOrAfter(ts) {
    const best = this.best.number;
    if ((await this.timestamp(best)) < ts) return best + 1;
    const guess = best - Math.round(((await this.timestamp(best)) - ts) / (await this.blockMs()));
    let lo = Math.max(guess - 20, 1);
    let hi = Math.min(Math.max(guess + 20, lo), best);
    while (lo > 1 && (await this.timestamp(lo)) > ts) lo = Math.max(lo - 500, 1);
    while (hi < best && (await this.timestamp(hi)) < ts) hi = Math.min(hi + 500, best);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await this.timestamp(mid)) < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  destroy() {
    this.client.destroy();
  }
}

// Slots t' <= t with t' % len === i.
const slotsUpTo = (t, i, len) => (t < i ? 0 : Math.floor((t - i) / len) + 1);

// The converter events of `para` in a block. Staking emits ServicePointsCredited just before each
// BlocksCredited, so the one before it gives the era credited and the entries dropped.
const creditEvents = (events, para) =>
  events.flatMap((e, i) => {
    if (e.pallet !== "StakingPointsConverter" || !CREDIT_EVENTS.has(e.name) || e.value?.source !== para) return [];
    const prev = events[i - 1];
    const staking = prev?.pallet === "Staking" && prev.name === "ServicePointsCredited" ? prev.value : undefined;
    return [{ ...e, era: staking?.era, dropped: staking?.dropped }];
  });

export class Monitor {
  constructor(networkKey) {
    this.network = NETWORKS[networkKey];
    this.chains = this.network.chains.map((def) => new Chain(def));
    this.ah = this.chains[0];
    this.relay = new Chain(this.network.relay);
    // Resolved report-to-credit matches and era-start scans, by chain key.
    this.matches = new Map();
    this.eraScans = new Map();
    this.windows = new Map();
  }

  destroy() {
    [...this.chains, this.relay].forEach((c) => c.destroy());
  }

  async refresh({ reports = 3 } = {}) {
    const relayHead = this.relay.head();
    relayHead.catch(() => {});
    const heads = await Promise.allSettled(this.chains.map((c) => c.head()));
    const ah = heads[0].status === "fulfilled" ? await this.readAssetHub() : { error: String(heads[0].reason?.message ?? heads[0].reason) };
    const chains = await Promise.all(
      this.chains.map(async (chain, i) => {
        if (heads[i].status === "rejected") return { def: chain.def, error: String(heads[i].reason?.message ?? heads[i].reason) };
        try {
          return await this.readChain(chain, ah, reports);
        } catch (e) {
          return { def: chain.def, error: String(e?.message ?? e) };
        }
      }),
    );
    if (!ah.error) ah.points = await this.readPoints(ah, chains).catch((e) => ({ error: String(e?.message ?? e) }));
    const paraNames = Object.fromEntries(this.network.chains.map((d) => [d.para, d.name]));
    for (const c of chains) c.checks = c.error ? [] : chainChecks(c, ah, paraNames);
    const relay = await relayHead.then(() => this.readRelay(chains)).catch((e) => ({ error: String(e?.message ?? e) }));
    return { network: this.network.label, at: Date.now(), ah, chains, relay };
  }

  // Relay session set against the set Asset Hub announced, and against the validators collating
  // on any system chain.
  async readRelay(chains) {
    const relay = this.relay;
    const validators = (await relay.q("Session.Validators")) ?? [];
    const relayKeys = new Set(validators.map(accountKey));
    const source = chains.find((c) => c.live?.externalSet);
    const announced = source?.live.externalSet ?? [];
    const announcedKeys = new Set(announced.map(accountKey));
    const collating = [...new Map(chains.flatMap((c) => c.live?.drawn ?? []).map((a) => [accountKey(a), a])).values()];
    return {
      best: relay.best.number,
      session: await relay.q("Session.CurrentIndex"),
      validators: validators.length,
      announced: source ? { chain: source.def.name, era: source.live.externalEra, count: announced.length } : undefined,
      matching: validators.filter((a) => announcedKeys.has(accountKey(a))).length,
      notAnnounced: source ? validators.filter((a) => !announcedKeys.has(accountKey(a))) : [],
      notInRelay: announced.filter((a) => !relayKeys.has(accountKey(a))),
      collating: collating.length,
      collatingInRelay: collating.filter((a) => relayKeys.has(accountKey(a))).length,
      collatingNotInRelay: collating.filter((a) => !relayKeys.has(accountKey(a))),
    };
  }

  async readAssetHub() {
    const ah = this.ah;
    const active = await ah.q("Staking.ActiveEra");
    return {
      collationEnabled: await this.readCollationEnabled(),
      converter: ah.has("StakingPointsConverter"),
      byService: ah.has("Staking.ErasRewardPointsByService"),
      era: active?.index,
      eraStart: active?.start !== undefined ? Number(active.start) : undefined,
      maxPointsPerService: await ah.constant("StakingPointsConverter.MaxPointsPerService"),
    };
  }

  // `ValidatorCollation::Enabled` in the Asset Hub parameters, false when not stored. `undefined`
  // when the runtime has no such parameter, so collation is not switched by it.
  async readCollationEnabled() {
    const ah = this.ah;
    if (!ah.paramGroups.has("ValidatorCollation")) return undefined;
    const v = await ah.q("Parameters.Parameters", { type: "ValidatorCollation", value: { type: "Enabled", value: undefined } });
    return v?.value?.value === true;
  }

  async readChain(chain, ah, reports) {
    const best = chain.best.number;
    const bestTs = await chain.timestamp(best);
    const para = await chain.q("ParachainInfo.ParachainId");
    const base = { def: chain.def, best, bestTs, para };
    const invulnerables = (await chain.q("CollatorSelection.Invulnerables")) ?? [];
    const candidates = ((await chain.q("CollatorSelection.CandidateList")) ?? []).map((c) => c.who);
    const collatorSelection = {
      invulnerables: invulnerables.length,
      candidates: candidates.length,
      desiredCandidates: await chain.q("CollatorSelection.DesiredCandidates"),
    };
    const conv = this.ah;
    const pointsConfig = ah.error
      ? { error: true }
      : !ah.converter
      ? { converter: false }
      : {
          converter: true,
          pointsPerService: await conv.q("StakingPointsConverter.PointsPerService", chain.def.para, COLLATION),
          maxPointsPerService: ah.maxPointsPerService,
        };
    const session = await chain.q("Session.Validators");
    if (!chain.has("ValidatorCollators")) {
      return { ...base, deployed: false, collatorSelection, pointsConfig, sessionCount: session?.length };
    }

    const [maxCollators, period, eraDuration, margin, pending, receivedAt, maxValidators, maxEntries] = await Promise.all([
      chain.q("ValidatorCollators.MaxCollators"),
      chain.q("ValidatorCollators.ReportPeriod"),
      chain.q("ValidatorCollators.ExpectedEraDuration"),
      chain.q("ValidatorCollators.ReportMargin"),
      chain.q("ValidatorCollators.PendingRotation"),
      chain.q("ValidatorCollators.ExternalSetReceivedAt"),
      chain.constant("ValidatorCollators.MaxValidators"),
      chain.constant("ValidatorCollators.MaxEntriesPerReport"),
    ]);
    const drawnEntry = await chain.q("ValidatorCollators.DrawnCollators");
    const external = await chain.q("ValidatorCollators.ExternalValidatorSet");
    const drawn = drawnEntry?.collators ?? [];
    const drawnKeys = new Set(drawn.map(accountKey));
    const sessionKeys = new Set((session ?? []).map(accountKey));
    const drawnInSession = drawn.filter((a) => sessionKeys.has(accountKey(a)));
    // Session members by origin, each counted once: drawn first, then invulnerables, then candidates.
    const inList = (list) => new Set(list.map(accountKey));
    const [invKeys, candKeys] = [inList(invulnerables), inList(candidates)];
    const notDrawn = (session ?? []).filter((a) => !drawnKeys.has(accountKey(a)));
    const sessionSplit = {
      drawn: drawnInSession,
      invulnerables: notDrawn.filter((a) => invKeys.has(accountKey(a))),
      candidates: notDrawn.filter((a) => !invKeys.has(accountKey(a)) && candKeys.has(accountKey(a))),
      other: notDrawn.filter((a) => !invKeys.has(accountKey(a)) && !candKeys.has(accountKey(a))),
    };

    const lastReport = Math.floor(best / period) * period;
    const authored = (await chain.entries("ValidatorCollators.AuthoredBlocks")) ?? [];
    // Reports credit every author in the stored set, drawn or not. Others get nothing.
    const setKeys = new Set((external?.validators ?? []).map(accountKey));
    const authorKey = (e) => accountKey(e.keyArgs[0]);
    const byDrawn = authored.filter((e) => drawnKeys.has(authorKey(e)));
    const bySetNotDrawn = authored.filter((e) => !drawnKeys.has(authorKey(e)) && setKeys.has(authorKey(e)));
    const others = authored.filter((e) => !drawnKeys.has(authorKey(e)) && !setKeys.has(authorKey(e)));
    // A report window is often shorter than an Aura round, so the counts of earlier windows, read
    // just before each report, are added until they cover one round.
    const slot = chain.has("Aura.SlotDuration") ? Number(await chain.constant("Aura.SlotDuration")) : undefined;
    const roundMs = slot && session ? slot * (session.length + 1) : undefined;
    const windowMs = period * (await chain.blockMs());
    const windows = Math.min(Math.max(roundMs ? Math.ceil(roundMs / windowMs) : 1, 1), MAX_WINDOWS);
    const reportBlocks = Array.from({ length: windows }, (_, i) => lastReport - i * period).filter((r) => r > 1);
    const previous = (await Promise.all(reportBlocks.map((r) => this.windowBefore(chain, r)))).flat();
    const recentKeys = new Set([...authored, ...previous].map(authorKey));
    const coveredMs = bestTs - (await chain.timestamp(Math.max(lastReport - windows * period, 1)));

    const reportRows = await this.readReports(chain, period, lastReport, reports, ah);
    const early = await this.readEarlyReport(chain, ah, {
      period, eraDuration: Number(eraDuration), margin: Number(margin), receivedAt, setEra: external?.era,
    });
    if (early && !reportRows.some((r) => r.n === early.n)) {
      reportRows.push(early);
      reportRows.sort((a, b) => b.n - a.n);
    }
    const eraEvents = await this.readEraEvents(chain, ah, receivedAt !== undefined ? Number(receivedAt) : undefined, external?.era);
    // The forced rotations after a set arrives each emit CollatorsDrawn. The first draws the set,
    // the second is the session change that enacts it.
    const draws = eraEvents.events.filter((e) => e.name === "CollatorsDrawn" && e.value.era === drawnEntry?.era);
    const drawAt = draws.find((e) => e.value.new_external)?.n;
    const enactedAt = draws.find((e) => e.n > drawAt && !e.value.new_external)?.n;
    if (drawAt !== undefined && drawAt !== chain.drawAt) {
      chain.forgetSpan(drawAt);
      chain.drawAt = drawAt;
    }
    const turns = !drawn.length
      ? { reason: "none drawn" }
      : drawAt !== undefined
      ? await this.readTurns(chain, { period, drawAt, enactedAt, to: best, drawn, early }).catch((e) => ({ reason: String(e?.message ?? e) }))
      : external?.era !== ah.era
      ? { reason: `no set received in era ${ah.era ?? "?"}, set of era ${drawnEntry?.era} still drawn` }
      : { reason: "draw not seen in the blocks read around the set arrival" };

    return {
      ...base,
      deployed: true,
      collatorSelection,
      pointsConfig,
      config: {
        maxCollators,
        period,
        eraDuration: Number(eraDuration),
        margin: Number(margin),
        pending: pending?.type,
        maxValidators,
        maxEntries,
        receivedAt: receivedAt !== undefined ? Number(receivedAt) : undefined,
      },
      live: {
        drawnEra: drawnEntry?.era,
        drawn,
        externalEra: external?.era,
        externalCount: external?.validators?.length,
        externalSet: external?.validators,
        sessionCount: session?.length,
        drawnInSession: drawnInSession.length,
        sessionSplit,
        lastReport,
        blocksSince: best - lastReport,
        drawnAuthors: byDrawn.length,
        drawnBlocks: byDrawn.reduce((s, e) => s + e.value, 0),
        setNotDrawnBlocks: bySetNotDrawn.reduce((s, e) => s + e.value, 0),
        otherBlocks: others.reduce((s, e) => s + e.value, 0),
        // Session members in the stored set but not drawn: they collate as invulnerables or
        // candidates, and their blocks are credited.
        setNotDrawn: notDrawn.filter((a) => setKeys.has(accountKey(a))),
        waiting: drawnInSession.filter((a) => !recentKeys.has(accountKey(a))),
        coveredMs,
        roundMs,
      },
      reports: reportRows,
      eraEvents,
      turns,
    };
  }

  // Blocks each drawn collator authored since its set took over, against the blocks its Aura turns
  // allow. Block n is authored by Session.Validators at n - 1, entry slot(n) % length, and a slot
  // allows slot duration / block time blocks. AuthoredBlocks at report - 1 holds the blocks since the
  // previous report, and the report block itself goes to its slot's author. The slots where the
  // session changes, and the last slot so far, expect what was authored in them. AuthoredBlocks
  // counts only enacted drawn collators where EnactedCollators exists, so other collators then get
  // the rest of the span. Block reads go through the chain's READ_BATCH limit.
  // `drawAt` is the block that drew the set, `enactedAt` the session change that enacted it when
  // known, `to` the last block read. A ReportPeriod change within the span is not seen.
  async readTurns(chain, { period, drawAt, enactedAt, to, drawn, early }) {
    if (!chain.has("Aura.SlotDuration") || !chain.def.blockMs) return { reason: "Aura slot duration unknown" };
    const perSlot = Math.round(Number(await chain.constant("Aura.SlotDuration")) / chain.def.blockMs);
    const after = (s) => async (n) => (await chain.sessionAt(n)) > s;
    const enacted = enactedAt ?? (await chain.firstWhere(drawAt + 1, to, after(await chain.sessionAt(drawAt))));
    if (enacted === undefined || enacted >= to) return { reason: `set drawn at #${drawAt}, takes over at the next session` };
    const from = enacted + 1;
    const blocks = to - from + 1;

    const reports = [];
    for (let r = Math.ceil(from / period) * period; r <= to; r += period) reports.push(r);
    const points = [...new Set([enacted, ...reports, to])];
    const eventsAt = (n) => chain.limited(() => chain.events(n));
    const sessions = await Promise.all(points.map((n) => chain.sessionAt(n)));
    const gapChanges = await Promise.all(
      points.slice(1).map(async (hi, i) => {
        const found = [];
        for (let at = points[i], s = sessions[i]; s !== sessions[i + 1]; s = await chain.sessionAt(at)) {
          at = await chain.firstWhere(at + 1, hi, after(s));
          found.push(at);
        }
        return found;
      }),
    );
    const changes = [enacted, ...gapChanges.flat()];

    const reportEvents = await Promise.all(reports.map(eventsAt));
    const hasEvent = (evs, name) => evs.some((e) => e.pallet === "ValidatorCollators" && e.name === name);
    const failed = new Set(reports.filter((_, i) => hasEvent(reportEvents[i], "BlocksReportFailed")));
    const resets = new Set(reports.filter((_, i) => hasEvent(reportEvents[i], "BlocksReported")));
    // The early report clears ExternalSetReceivedAt. The block found by the scan around its expected
    // time is taken when it is the one that cleared it. Once found, it is kept for this draw.
    const setAt = await chain.receivedAtAt(enacted);
    const cleared = async (n) => (await chain.receivedAtAt(n)) !== setAt;
    const known = chain.spanEarly?.drawAt === drawAt ? chain.spanEarly.n : undefined;
    const fast = early && early.n >= from && early.n <= to && (await cleared(early.n)) && !(await cleared(early.n - 1));
    const earlyAt =
      known >= from && known <= to ? known : setAt === undefined ? undefined : fast ? early.n : await chain.firstWhere(from, to, cleared);
    if (earlyAt !== undefined) {
      chain.spanEarly = { drawAt, n: earlyAt };
      const evs = await eventsAt(earlyAt);
      if (hasEvent(evs, "BlocksReported")) resets.add(earlyAt);
      if (hasEvent(evs, "BlocksReportFailed")) failed.add(earlyAt);
    }
    const resetBlocks = [...resets].sort((a, b) => a - b);

    const owner = async (n) => {
      const [set, slot] = await Promise.all([chain.validatorsAt(n - 1), chain.slotAt(n)]);
      return set[slot % set.length];
    };
    const tally = () => {
      const m = new Map();
      return { m, add: (k, v) => m.set(k, (m.get(k) ?? 0) + v) };
    };

    const authored = tally();
    const [snapshots, resetOwners] = await Promise.all([
      Promise.all([from - 1, ...resetBlocks.map((r) => r - 1), to].map((n) => chain.authoredAt(n))),
      Promise.all(resetBlocks.map(owner)),
    ]);
    const addMap = (map, sign) => map.forEach((v, k) => authored.add(k, sign * v));
    // The counts at from - 1 are of blocks before the span, since the last report before it. They
    // are still in the counts at the first report - 1, or at `to` if there is no report yet.
    addMap(snapshots[0], -1);
    resetBlocks.forEach((_, i) => {
      addMap(snapshots[i + 1], 1);
      authored.add(resetOwners[i], 1);
    });
    addMap(snapshots.at(-1), 1);

    const expected = tally();
    const edges = new Map(await Promise.all([...changes, to].map(async (b) => [await chain.slotAt(b), b])));
    await Promise.all(
      [...edges].map(async ([slot, near]) => {
        const around = Array.from({ length: 2 * perSlot + 3 }, (_, i) => near - perSlot - 1 + i).filter((n) => n >= from && n <= to);
        const slots = await Promise.all(around.map((n) => chain.slotAt(n)));
        const owners = await Promise.all(around.filter((_, i) => slots[i] === slot).map(owner));
        owners.forEach((k) => expected.add(k, 1));
      }),
    );
    const rounds = await Promise.all(
      changes.map((c, j) => Promise.all([chain.validatorsAt(c), chain.slotAt(c), chain.slotAt(changes[j + 1] ?? to)])),
    );
    for (const [set, start, end] of rounds) {
      const [first, last] = [start + 1, end - 1];
      if (last < first) continue;
      set.forEach((k, i) => expected.add(k, perSlot * (slotsUpTo(last, i, set.length) - slotsUpTo(first - 1, i, set.length))));
    }

    const drawnKeys = new Set(drawn.map(accountKey));
    const sum = (m, keep = () => true) => [...m].filter(([k]) => keep(k)).reduce((a, [, v]) => a + v, 0);
    const minExpected = TURNS_MIN_SLOTS * perSlot;
    const allAuthors = !chain.has("ValidatorCollators.EnactedCollators");
    let rows = drawn.map((who) => ({ who, expected: expected.m.get(accountKey(who)) ?? 0, authored: authored.m.get(accountKey(who)) ?? 0 }));
    const drawnAuthored = rows.reduce((a, r) => a + r.authored, 0);
    const others = {
      expected: sum(expected.m, (k) => !drawnKeys.has(k)),
      authored: allAuthors ? sum(authored.m, (k) => !drawnKeys.has(k)) : blocks - drawnAuthored,
    };
    // Partial slots cost every author alike, so drawn collators are judged against the better of the
    // other collators and the median drawn one. With few other collators, one down would drag theirs.
    const rates = rows.filter((r) => r.expected >= minExpected).map((r) => r.authored / r.expected).sort((a, b) => a - b);
    const mid = rates.length / 2;
    const candidates = [
      ...(others.expected >= minExpected ? [{ rate: others.authored / others.expected, of: "other collators" }] : []),
      ...(rates.length ? [{ rate: rates.length % 2 ? rates[Math.floor(mid)] : (rates[mid - 1] + rates[mid]) / 2, of: "median drawn" }] : []),
    ];
    const reference = candidates.reduce((best, c) => (c.rate > best.rate ? c : best), candidates[0] ?? { rate: blocks / sum(expected.m), of: "all collators" });
    reference.flagBelow = Math.max(reference.rate - TURNS_MARGIN, 0);
    rows = rows
      .map((r) => ({ ...r, low: r.expected >= minExpected && r.authored / r.expected < reference.flagBelow }))
      .sort((a, b) => a.authored / (a.expected || 1) - b.authored / (b.expected || 1));
    const measuredMs = await chain.blockMs();
    return {
      from,
      to,
      fromTs: await chain.timestamp(from),
      perSlot,
      sessions: changes.length,
      consistent:
        !failed.size &&
        rows.every((r) => r.authored >= 0 && r.authored <= r.expected) &&
        (allAuthors ? sum(authored.m) === blocks : drawnAuthored <= blocks),
      failed: [...failed],
      earlyAt,
      rows,
      others,
      reference,
      minExpected,
      blockMs: {
        configured: chain.def.blockMs,
        measured: measuredMs,
        off: Math.abs(measuredMs / chain.def.blockMs - 1) > BLOCK_MS_TOLERANCE,
      },
    };
  }

  // AuthoredBlocks just before report block `report`, i.e. the counts of the window it reports.
  async windowBefore(chain, report) {
    const cacheKey = `${chain.def.key}:${report}`;
    if (!this.windows.has(cacheKey)) {
      const p = chain
        .hash(report - 1)
        .then((at) => withTimeout(chain.api.query.ValidatorCollators.AuthoredBlocks.getEntries({ at }), "AuthoredBlocks before the report"));
      p.catch(() => this.windows.delete(cacheKey));
      this.windows.set(cacheKey, p);
    }
    return this.windows.get(cacheKey);
  }

  // The report made once per set when ReportMargin remains of ExpectedEraDuration. It removes
  // ExternalSetReceivedAt, which is then no longer there to say when the set arrived, so it is
  // looked for around the Asset Hub era start plus the era duration minus the margin. Only the
  // one of the active era: the previous one is not at a known time.
  async readEarlyReport(chain, ah, { period, eraDuration, margin, receivedAt, setEra }) {
    if (receivedAt !== undefined || setEra === undefined || setEra !== ah.era || ah.eraStart === undefined) return undefined;
    const cacheKey = `${chain.def.key}:early:${setEra}`;
    if (this.eraScans.has(cacheKey)) return this.eraScans.get(cacheKey);
    const due = ah.eraStart + eraDuration - Math.min(margin, eraDuration / 2);
    const from = await chain.firstBlockAtOrAfter(due - EARLY_BEFORE);
    const to = Math.min(await chain.firstBlockAtOrAfter(due + EARLY_AFTER), chain.best.number);
    const numbers = Array.from({ length: Math.max(to - from + 1, 0) }, (_, i) => from + i).filter((n) => n % period !== 0);
    const perBlock = await Promise.all(numbers.map((n) => chain.events(n)));
    const hit = perBlock.findIndex((evs) =>
      evs.some((e) => e.pallet === "ValidatorCollators" && (e.name === "BlocksReported" || e.name === "BlocksReportFailed")),
    );
    const row = hit >= 0 ? { ...(await this.readReport(chain, numbers[hit], ah)), early: true } : undefined;
    const scanned = (await chain.timestamp(to)) >= due + EARLY_AFTER;
    if (row?.credit?.status !== "pending" && (row || scanned)) this.eraScans.set(cacheKey, row);
    return row;
  }

  async readReports(chain, period, lastReport, count, ahInfo) {
    const numbers = Array.from({ length: count }, (_, i) => lastReport - i * period).filter((n) => n > 0);
    return Promise.all(numbers.map((n) => this.readReport(chain, n, ahInfo)));
  }

  async readReport(chain, n, ahInfo) {
    const cacheKey = `${chain.def.key}:${n}`;
    if (this.matches.has(cacheKey)) return this.matches.get(cacheKey);
    const events = (await chain.events(n)).filter((e) => e.pallet === "ValidatorCollators");
    const report = events.find((e) => e.name === "BlocksReported" || e.name === "BlocksReportFailed");
    const ts = await chain.timestamp(n);
    const row = { n, ts };
    if (!report) {
      row.kind = events.some((e) => e.name === "CollatorsDrawn" || e.name === "NothingToDraw") ? "rotation" : "none";
      this.matches.set(cacheKey, row);
      return row;
    }
    row.kind = report.name;
    row.value = report.value;
    if (ahInfo.error) {
      row.credit = { status: "unknown" };
      return row;
    }
    const sent = report.name === "BlocksReported" ? report.value.reported : 0;
    if (sent === 0 || !ahInfo.converter) {
      row.credit = { status: report.name === "BlocksReportFailed" ? "failed" : "nothing" };
      this.matches.set(cacheKey, row);
      return row;
    }
    const para = chain.def.para;
    const ah = this.ah;
    if (chain === ah) {
      const found = creditEvents(await ah.events(n), para);
      row.credit = found.length ? { status: statusOf(found), block: n, events: found, ts } : { status: "missing" };
      this.matches.set(cacheKey, row);
      return row;
    }
    const start = await ah.firstBlockAtOrAfter(ts);
    const end = Math.min(start + CREDIT_SCAN - 1, ah.best.number);
    for (let m = start; m <= end; m += 5) {
      const batch = Array.from({ length: Math.min(5, end - m + 1) }, (_, i) => m + i);
      const evs = await Promise.all(batch.map((b) => ah.events(b)));
      const hit = evs.findIndex((e) => creditEvents(e, para).length);
      if (hit >= 0) {
        const found = creditEvents(evs[hit], para);
        row.credit = { status: statusOf(found), block: batch[hit], events: found, ts: await ah.timestamp(batch[hit]) };
        this.matches.set(cacheKey, row);
        return row;
      }
    }
    const windowOpen = end < start + CREDIT_SCAN - 1;
    row.credit = { status: windowOpen ? "pending" : "missing", from: start, to: start + CREDIT_SCAN - 1 };
    if (!windowOpen) this.matches.set(cacheKey, row);
    return row;
  }

  // Events of the blocks around the arrival of the latest set: ValidatorSetReceived, the forced
  // rotations with CollatorsDrawn, and the announcer events on Asset Hub. Anchored at
  // ExternalSetReceivedAt, or at the Asset Hub era start once the early report removed it.
  async readEraEvents(chain, ah, receivedAt, era) {
    const anchor = receivedAt ?? ah.eraStart;
    if (anchor === undefined) return { blocks: [], events: [] };
    const cacheKey = `${chain.def.key}:${era}:${anchor}`;
    if (this.eraScans.has(cacheKey)) return this.eraScans.get(cacheKey);
    // Several blocks share a timestamp, and the set lands in one of those stamped with `receivedAt`.
    // The two forced rotations follow in the next blocks.
    const [from, to] =
      receivedAt !== undefined
        ? [await chain.firstBlockAtOrAfter(receivedAt), (await chain.firstBlockAtOrAfter(receivedAt + 1)) + 3]
        : [await chain.firstBlockAtOrAfter(anchor - 30_000), await chain.firstBlockAtOrAfter(anchor + 40_000)];
    const read = async (a, b) => {
      const numbers = Array.from({ length: Math.max(b - a + 1, 0) }, (_, i) => a + i);
      const perBlock = await Promise.all(numbers.map((n) => chain.events(n)));
      return perBlock.flatMap((evs, i) => evs.filter((e) => ERA_PALLETS.has(e.pallet)).map((e) => ({ n: numbers[i], ...e })));
    };
    let last = Math.min(to, chain.best.number);
    const events = await read(from, last);
    // On Asset Hub, keep reading until every other chain of the network has an announcer event.
    const missing = () => {
      const seen = new Set(events.filter((e) => e.pallet === "ValidatorSetAnnouncer").map((e) => e.value.destination));
      return chain === this.ah && this.network.chains.some((d) => d.para !== 1000 && !seen.has(d.para));
    };
    while (missing() && last < Math.min(to + ANNOUNCE_EXTRA, chain.best.number)) {
      const next = Math.min(last + 5, to + ANNOUNCE_EXTRA, chain.best.number);
      events.push(...(await read(last + 1, next)));
      last = next;
    }
    const result = { blocks: [from, last], anchor: receivedAt !== undefined ? "ExternalSetReceivedAt" : "ActiveEra.start", events };
    if (last >= to && (!missing() || last >= to + ANNOUNCE_EXTRA)) this.eraScans.set(cacheKey, result);
    return result;
  }

  async readPoints(ah, chains) {
    const conv = this.ah;
    if (ah.era === undefined) return { era: undefined };
    const all = await conv.q("Staking.ErasRewardPoints", ah.era);
    const byService = ah.byService ? await conv.q("Staking.ErasRewardPointsByService", ah.era, COLLATION) : undefined;
    // Relay points come with each relay session report and collation points every ReportPeriod,
    // so the active era's share is only final once the era is over.
    const prev = ah.era > 0 ? ah.era - 1 : undefined;
    const prevAll = prev !== undefined ? await conv.q("Staking.ErasRewardPoints", prev) : undefined;
    const prevByService = prev !== undefined && ah.byService ? await conv.q("Staking.ErasRewardPointsByService", prev, COLLATION) : undefined;
    const allByKey = new Map((all?.individual ?? []).map(([who, p]) => [accountKey(who), p]));
    const drawnOn = new Map();
    for (const c of chains) {
      for (const who of c.live?.drawn ?? []) {
        const k = accountKey(who);
        drawnOn.set(k, [...(drawnOn.get(k) ?? []), c.def.name]);
      }
    }
    const top = (byService?.individual ?? [])
      .map(([who, p]) => ({ who, collation: p, total: allByKey.get(accountKey(who)) ?? 0, drawnOn: drawnOn.get(accountKey(who)) ?? [] }))
      .sort((a, b) => b.collation - a.collation);
    // Credits of the reports read, by the era staking credited them to.
    const perChain = chains.map((c) => {
      if (c.error || !c.reports) return { name: c.def.name, error: true };
      const pps = c.pointsConfig?.pointsPerService ?? 0;
      const credited = c.reports.flatMap((r) => r.credit?.events ?? []).filter((e) => e.name === "BlocksCredited" && e.era === ah.era);
      const blocks = credited.reduce((s, e) => s + e.value.blocks, 0);
      return {
        name: c.def.name,
        reports: credited.length,
        noCredit: c.reports.filter((r) => ["pending", "missing", "unknown"].includes(r.credit?.status)).length,
        blocks,
        points: blocks * Math.min(pps, ah.maxPointsPerService ?? pps),
        dropped: credited.reduce((s, e) => s + (e.dropped ?? 0), 0),
      };
    });
    return {
      era: ah.era,
      total: all?.total,
      collationTotal: byService?.total,
      prevEra: prev,
      prevTotal: prevAll?.total,
      prevCollationTotal: prevByService?.total,
      byServicePresent: ah.byService,
      top,
      perChain,
    };
  }
}

const statusOf = (events) => (events.some((e) => e.name === "BlocksCredited") ? "credited" : "ignored");

// Health checks as "label: value" rows. Status: ok, warn, bad, na (not applicable).
export function chainChecks(c, ah, paraNames) {
  const checks = [];
  const add = (label, status, value, extra = {}) => checks.push({ label, status, value, ...extra });
  const n = (v) => Number(v).toLocaleString("en-US");
  const age = (Date.now() - c.bestTs) / 1000;
  add("Best block", age < 90 ? "ok" : age < 300 ? "warn" : "bad", `#${n(c.best)}, ${fmtAge(age)} ago`);
  if (!c.deployed) {
    add("ValidatorCollators", "na", "not deployed yet");
    return checks;
  }
  const { config, live } = c;
  // Disabled on Asset Hub: no set is stored or sent, so the set, draw and report checks don't apply.
  const disabled = ah.collationEnabled === false;
  if (disabled) add("ValidatorCollation::Enabled", "na", "false");
  const capOff = disabled || config.maxCollators?.type === "None";

  if (disabled) add("Set received", "na", "collation disabled");
  else if (ah.era === undefined) add("Set received", "na", "active era unknown");
  else if (live.externalEra === undefined) add("Set received", "warn", "none");
  else if (live.externalEra === ah.era) add("Set received", "ok", `era ${live.externalEra}`);
  else add("Set received", "warn", `era ${live.externalEra}, active era ${ah.era}`);

  const drawn = live.drawn.length;
  const rotation = config.pending === "Idle" ? "" : `rotation ${config.pending}`;
  if (capOff) add("Drawn in session", "na", disabled ? "collation disabled" : "MaxCollators is None");
  else if (!drawn) add("Drawn in session", rotation ? "warn" : "bad", "0 / 0", { detail: rotation });
  else {
    const status = live.drawnInSession === drawn ? (rotation ? "warn" : "ok") : live.drawnInSession || rotation ? "warn" : "bad";
    add("Drawn in session", status, `${live.drawnInSession} / ${drawn}`, { detail: rotation });
  }

  const window = fmtAge(live.coveredMs / 1000);
  const authored = live.drawnInSession - live.waiting.length;
  if (capOff || !live.drawnInSession) add("Drawn authoring", "na", "none in session");
  else if (!live.roundMs) add("Drawn authoring", "na", "Aura slot duration unknown");
  else if (live.coveredMs < live.roundMs) add("Drawn authoring", "na", `${authored} / ${live.drawnInSession} so far`, { detail: `round in progress, ${window}` });
  else add("Drawn authoring", live.waiting.length ? "warn" : "ok", `${authored} / ${live.drawnInSession}`, { detail: `last ${window}`, who: live.waiting });

  const t = c.turns;
  const pct = (v) => `${(100 * v).toFixed(1)}%`;
  if (capOff) add("Blocks vs turns", "na", disabled ? "collation disabled" : "MaxCollators is None");
  else if (!t || t.reason) add("Blocks vs turns", "na", t?.reason ?? "not read");
  else if (!t.rows.some((r) => r.expected)) add("Blocks vs turns", "na", "none expected yet");
  else {
    const low = t.rows.filter((r) => r.low);
    const drawnRate = t.rows.reduce((s, r) => s + r.authored, 0) / t.rows.reduce((s, r) => s + r.expected, 0);
    const ref = `${t.reference.of} ${pct(t.reference.rate)}`;
    const value = low.length ? `${low.length} drawn over ${100 * TURNS_MARGIN} percentage points below ${ref}` : `drawn ${pct(drawnRate)}, ${ref}`;
    const detail = [`since #${n(t.from)}`, ...(t.consistent ? [] : ["approximate"])].join(", ");
    add("Blocks vs turns", low.length ? "warn" : "ok", value, { detail, who: low.map((r) => r.who) });
  }

  if (live.setNotDrawn.length) {
    add("In set, not drawn, credited", "warn", String(live.setNotDrawn.length), { who: live.setNotDrawn });
  }

  const sent = c.reports.filter((r) => r.kind === "BlocksReported" || r.kind === "BlocksReportFailed");
  // A credit lands some blocks after a remote report, so a fresh pending one is judged by the previous report.
  const fresh = sent[0]?.credit?.status === "pending" && Date.now() - sent[0].ts < 120_000;
  const [status, value] = reportCheck(fresh && sent[1] ? sent[1] : sent[0], capOff, n, c.def.para === 1000);
  add("Last report", fresh && !sent[1] ? "na" : status, value, { detail: fresh ? `#${n(sent[0].n)} credit due shortly` : "" });

  const failed = c.reports.filter((r) => r.kind === "BlocksReportFailed").map((r) => `#${n(r.n)}`);
  if (failed.length) add("BlocksReportFailed", "bad", `at ${failed.join(", ")}`);
  const dropped = c.reports.flatMap((r) => r.credit?.events ?? []).filter((e) => e.dropped);
  if (dropped.length) {
    add("ServicePointsCredited dropped", "warn", String(dropped.reduce((s, e) => s + e.dropped, 0)), { detail: "entries not exposed in the era" });
  }
  const unexpected = c.eraEvents.events.filter((e) => e.name === "Unexpected").map((e) => `#${n(e.n)}`);
  if (unexpected.length) add("Unexpected", "bad", `at ${unexpected.join(", ")}`);

  const pps = c.pointsConfig.pointsPerService;
  const lastCredit = c.reports.find((r) => r.credit?.events)?.credit;
  if (c.pointsConfig.error) add("PointsPerService", "na", "Asset Hub unreachable");
  else if (!c.pointsConfig.converter) add("PointsPerService", "na", "converter not deployed yet");
  else if (!pps) add("PointsPerService", capOff ? "na" : "warn", "0");
  else if (lastCredit && lastCredit.status !== "credited") add("PointsPerService", "warn", String(pps), { detail: `last credit ${lastCredit.status}` });
  else add("PointsPerService", "ok", String(pps));

  if (c.def.para === 1000) {
    const announcer = c.eraEvents.events.filter((e) => e.pallet === "ValidatorSetAnnouncer");
    const name = (para) => paraNames[para] ?? `para ${para}`;
    const sentTo = announcer.filter((e) => e.name === "AnnouncementSent").map((e) => e.value.destination);
    const eras = [...new Set(announcer.map((e) => e.value.era))].join(", ");
    if (sentTo.length) add("Set announced", "ok", `${sentTo.map(name).join(", ")} (era ${eras})`);
    const notSent = Object.keys(paraNames).map(Number).filter((p) => p !== 1000 && !sentTo.includes(p));
    if (notSent.length && disabled) add("Set announced", "na", "collation disabled");
    else if (notSent.length) {
      const reasons = announcer.filter((e) => e.name !== "AnnouncementSent").map((e) => e.name);
      add("Set not announced", "bad", notSent.map(name).join(", "), { detail: reasons.join(", ") });
    }
    const p = ah.points;
    if (!p || p.error || !p.byServicePresent) add("Points current era", "na", "not available");
    else if (disabled && !p.collationTotal) add("Points current era", "na", `0, era ${p.era}`);
    else if (p.collationTotal) add("Points current era", "ok", `${n(p.collationTotal)}, era ${p.era}`);
    else add("Points current era", Date.now() - ah.eraStart > 900_000 ? "warn" : "na", `0, era ${p.era}`);
  }
  return checks;
}

function reportCheck(r, capOff, n, self) {
  if (!r) return [capOff ? "na" : "warn", "none in the blocks read"];
  if (r.kind === "BlocksReportFailed") return ["bad", `#${n(r.n)} failed`];
  switch (r.credit.status) {
    case "nothing": return ["na", `#${n(r.n)} sent nothing`];
    case "credited": return ["ok", `#${n(r.n)} credited ${self ? "in the same block" : `at AH #${n(r.credit.block)}`}`];
    case "pending": return ["warn", `#${n(r.n)} credit pending`];
    case "missing": return ["bad", `#${n(r.n)} no credit found`];
    case "unknown": return ["na", `#${n(r.n)}, Asset Hub unreachable`];
    default: return ["warn", `#${n(r.n)} ${r.credit.status}`];
  }
}

const RANK = { bad: 3, warn: 2, ok: 1, na: 0 };
export function overall(c) {
  if (c.error) return "bad";
  const worst = c.checks.reduce((w, k) => (RANK[k.status] > RANK[w] ? k.status : w), "ok");
  return !c.deployed && worst === "ok" ? "na" : worst;
}

export function fmtAge(s) {
  if (s < 90) return `${Math.max(0, Math.round(s))} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}
