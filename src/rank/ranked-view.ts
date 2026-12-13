// The `rank` operation (SPEC A2.8, A3): a saved, reproducible Ranked View over
// one corpus under one Policy version, citing the exact Score events used.
//
// Each active Item with a live Score under the version contributes its latest
// Score (greatest `scored_at`; a tie goes to the one recorded later). Entries
// are ordered by the query-time composite (the policy's weighted composite,
// plus a subject bonus when the policy asks for one, then recency decay when
// the policy sets a half-life), then by the policy's tie-breaks (`recency` is
// the item's published, created, or scored time, newer first), then by item id.
import { composite, KernelError, type Policy, type RankerKernel, type ScoreEvent } from "../kernel/index.ts";
import type { CorpusStore, Item } from "../import/jsonl-importer.ts";

export interface RankedViewEntry {
  item_id: string;
  rank: number;
  composite: number;
  score_event_ids: string[];
}

export interface RankedViewActionEvent {
  item_id: string;
  action_type: "picked" | "promoted" | "pursued" | "rejected";
  actor: string;
  at: string;
}

/** SPEC A2.8 Ranked View, as defined by contracts/schemas/v1/ranked-view.schema.json. */
export interface RankedView {
  id: string;
  name: string;
  corpus_id: string;
  policy_id: string;
  policy_version: number;
  query: { subject: string };
  entries: RankedViewEntry[];
  computed_at: string;
  stale: boolean;
  stale_reason: string | null;
  action_events: RankedViewActionEvent[];
}

export interface RankInput {
  id: string;
  name: string;
  corpus_id: string;
  policy_id: string;
  policy_version: number;
  /** Subject only for now: filters and vector queries are not applied yet, so they are not accepted. */
  query: { subject: string };
  /** Keep the top N entries; all by default. */
  n?: number;
  computed_at: string;
}

const byScoredAt = (a: ScoreEvent, b: ScoreEvent) => Date.parse(a.scored_at) - Date.parse(b.scored_at);
const DAY_MS = 86_400_000;
const SUBJECT_STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "over", "under", "about", "all", "any"]);

/** Facts a query-time rule reads. Missing facts fall through to the Score's own time. */
export interface RankItemFacts {
  created_at?: string;
  /** canonical published time, when it is a date rather than a boolean flag. */
  published?: string | null;
  /** Title, summary, abstract, categories, venue, and committed labels, for the subject rule. */
  subject_text?: string;
}

export function factsFromItem(item: Item): RankItemFacts {
  const fields = item.canonical_fields;
  const published = typeof fields.published === "string" ? fields.published : null;
  const categories = Array.isArray(fields.categories)
    ? fields.categories.filter((c): c is string => typeof c === "string").join(" ")
    : typeof fields.categories === "string"
      ? fields.categories
      : "";
  const abstract = typeof fields.abstract === "string" ? fields.abstract : "";
  const venue = typeof fields.venue === "string" ? fields.venue : "";
  return {
    created_at: item.created_at,
    published,
    subject_text: [item.title, item.summary ?? "", abstract, categories, venue].filter((part) => part !== "").join(" "),
  };
}

function parseTime(value: string | null | undefined): number | null {
  if (value === undefined || value === null || value === "") return null;
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Half-life decay. A future or unknown age does not amplify the composite. */
export function recencyFactor(ageMs: number, halfLifeDays: number): number {
  if (!(halfLifeDays > 0) || ageMs <= 0) return 1;
  return Math.pow(0.5, ageMs / DAY_MS / halfLifeDays);
}

/** True when every significant subject token, or the whole phrase, appears in `text`. */
export function subjectMatches(subject: string, text: string): boolean {
  const hay = text.toLowerCase();
  const phrase = subject.trim().toLowerCase();
  if (phrase.length === 0 || hay.length === 0) return false;
  if (hay.includes(phrase)) return true;
  const tokens = phrase.split(/[^a-z0-9]+/).filter((token) => token.length >= 3 && !SUBJECT_STOP.has(token));
  return tokens.length > 0 && tokens.every((token) => hay.includes(token));
}

function recencyMillis(score: ScoreEvent, facts: RankItemFacts | undefined, basis: string | undefined): number {
  const published = parseTime(facts?.published);
  const created = parseTime(facts?.created_at);
  const scored = parseTime(score.scored_at);
  const chosen = basis === "created_at" ? (created ?? scored) : basis === "scored_at" ? scored : (published ?? created ?? scored);
  return chosen ?? Number.NEGATIVE_INFINITY;
}

function roundComposite(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function rank(kernel: RankerKernel, store: CorpusStore, input: RankInput): RankedView {
  const policy = kernel.getPolicy(input.policy_id, input.policy_version);
  if (!policy) throw new KernelError("policy_version_not_found", `policy ${input.policy_id} has no version ${input.policy_version}`);
  const live = kernel.liveScores({ policy_id: input.policy_id, policy_version: input.policy_version });
  const ranked = rankScores(
    policy,
    live,
    (itemId) => {
      const item = store.item(itemId);
      return item !== undefined && item.corpus_id === input.corpus_id && item.status === "active";
    },
    {
      ...input,
      now: input.computed_at,
      itemFacts: (itemId) => {
        const item = store.item(itemId);
        return item === undefined ? undefined : factsFromItem(item);
      },
    },
  );
  return {
    id: input.id,
    name: input.name,
    corpus_id: input.corpus_id,
    policy_id: input.policy_id,
    policy_version: input.policy_version,
    query: { subject: input.query.subject },
    entries: ranked.map(({ score: _, ...entry }) => entry),
    computed_at: input.computed_at,
    stale: false,
    stale_reason: null,
    action_events: [],
  };
}

/** A ranked entry with the Score event it rests on. */
export interface RankedScore extends RankedViewEntry {
  score: ScoreEvent;
}

/**
 * The ordering core of `rank`, independent of where scores and items are kept:
 * `liveScores` are the version's non-retracted Score events in recording order;
 * `rankable` says whether an item is an active member of the ranked corpus.
 */
export function rankScores(
  policy: Policy,
  liveScores: readonly ScoreEvent[],
  rankable: (itemId: string) => boolean,
  input: Pick<RankInput, "corpus_id" | "n"> & {
    query?: { subject?: string };
    /** When the ranking is computed. Recency decay is measured from this instant. */
    now?: string;
    itemFacts?: (itemId: string) => RankItemFacts | undefined;
  },
): RankedScore[] {
  if (policy.corpus_id !== input.corpus_id) {
    throw new KernelError("corpus_mismatch", `policy ${policy.id} belongs to corpus ${policy.corpus_id}, not ${input.corpus_id}`);
  }

  // liveScores is in recording order, so `>= 0` lets a later-recorded tie win.
  const latest = new Map<string, ScoreEvent>();
  for (const s of liveScores) {
    if (s.policy_id !== policy.id || s.policy_version !== policy.version) continue;
    const prev = latest.get(s.item_id);
    if (prev === undefined || byScoredAt(s, prev) >= 0) latest.set(s.item_id, s);
  }

  const value = (s: ScoreEvent, dim: string) => s.dimension_scores.find((d) => d.dimension === dim)?.value ?? -Infinity;
  const nowMs = input.now === undefined ? null : parseTime(input.now);
  const subjectRule = policy.composite_rule.subject;
  const subject = input.query?.subject;
  const candidates: { score: ScoreEvent; composite: number }[] = [];
  for (const score of latest.values()) {
    if (!rankable(score.item_id)) continue;
    const facts = input.itemFacts?.(score.item_id);
    const matched = subject !== undefined && subjectRule !== undefined && subjectMatches(subject, facts?.subject_text ?? "");
    // filter drops non-matches. A policy with no subject rule leaves the query recorded and unapplied (v1).
    if (subjectRule?.mode === "filter" && subject !== undefined && !matched) continue;
    let adjusted = composite(policy, score.dimension_scores);
    if (subjectRule?.mode === "boost" && matched) adjusted += subjectRule.bonus ?? 0;
    const decay = policy.composite_rule.recency;
    if (decay !== undefined && nowMs !== null) {
      const at = recencyMillis(score, facts, decay.basis);
      if (at !== Number.NEGATIVE_INFINITY) adjusted *= recencyFactor(nowMs - at, decay.half_life_days);
    }
    candidates.push({ score, composite: roundComposite(adjusted) });
  }
  candidates.sort((a, b) => {
    if (a.composite !== b.composite) return b.composite - a.composite;
    for (const dim of policy.composite_rule.tie_breaks) {
      const delta = dim === "recency"
        ? recencyMillis(b.score, input.itemFacts?.(b.score.item_id), policy.composite_rule.recency?.basis) -
          recencyMillis(a.score, input.itemFacts?.(a.score.item_id), policy.composite_rule.recency?.basis)
        : value(b.score, dim) - value(a.score, dim);
      if (delta !== 0) return delta;
    }
    return a.score.item_id < b.score.item_id ? -1 : a.score.item_id > b.score.item_id ? 1 : 0;
  });

  const kept = input.n === undefined ? candidates : candidates.slice(0, input.n);
  return kept.map((c, i) => ({ item_id: c.score.item_id, rank: i + 1, composite: c.composite, score_event_ids: [c.score.id], score: c.score }));
}
