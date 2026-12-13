// The existing paper rubric (Relevance + Technical Merit, each 1–5) encoded as
// Policy `paper-rubric` v1 (SPEC §A7 Phase 0, A2.6). Historical scores in the
// weekly JSONL corpus are imported under this version.
import type { Policy } from "../kernel/index.ts";

export const PAPER_RUBRIC_ID = "cr_pol_paper";
export const PAPER_RUBRIC_NAME = "paper-rubric";

export interface PaperRubricOptions {
  corpusId: string;
  createdBy: string;
  createdAt: string;
  /** Who may score under v1; defaults to the scorers of the existing corpus (Joe and the paper judge). */
  allowedScorers?: Policy["judge_config"]["allowed_scorers"];
}

export function paperRubricV1(opts: PaperRubricOptions): Policy {
  return {
    id: PAPER_RUBRIC_ID,
    name: PAPER_RUBRIC_NAME,
    corpus_id: opts.corpusId,
    version: 1,
    dimensions: [
      {
        name: "Relevance",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Not relevant to Joe's work or interests.",
          "2": "Tangential: shares a field but not a question Joe is working on.",
          "3": "Somewhat relevant: useful background for current work.",
          "4": "Relevant: bears on a problem Joe is actively working on.",
          "5": "Directly on Joe's current work.",
        },
        weight: 1,
        judge_instructions: "Score Relevance from the abstract and full text: how directly the paper bears on Joe's current work.",
      },
      {
        name: "Technical Merit",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Unsound: claims unsupported or method broken.",
          "2": "Weak: thin evaluation or major gaps.",
          "3": "Adequate: sound method, ordinary evaluation.",
          "4": "Strong: careful method and evaluation.",
          "5": "Excellent: rigorous, well-evaluated and reproducible.",
        },
        weight: 1,
        judge_instructions: "Score Technical Merit from the abstract and full text: soundness of method, evaluation and reproducibility.",
      },
    ],
    judge_config: {
      allowed_scorers: opts.allowedScorers ?? [
        { kind: "human", identity: "joe" },
        { kind: "llm_judge", identity: "program:paper-judge" },
      ],
      source_blind: false,
    },
    composite_rule: { method: "weighted_sum", tie_breaks: ["Relevance", "Technical Merit"] },
    created_by: opts.createdBy,
    created_at: opts.createdAt,
    supersedes_version: null,
  };
}

// paper-rubric v2. v1 is not edited: a new version is a new row (SPEC A2.6).
// The v1 composite (Relevance + Technical Merit, each 1–5) saturates: in the
// top 500 papers, Relevance is 5 for every one of them, so 9 and 10 are the
// only ranks. v2 spreads that set with anchored levels (a 5 is rare), unequal
// weights, a query-time recency decay, and a subject rule.
//
// Focus is Joe's paper agenda as stated for this corpus: agent harnesses
// (DEFINITIONS.md: experiment backlog / harness traces; the harness is the
// replaceable reader), context and memory management, agent evaluation and
// safety, tool use, and training or reinforcement learning for agents.
export const PAPER_FOCUS =
  "agent harnesses, context and memory management, agent evaluation and safety, tool use, and training or reinforcement learning for agents";

const LEVELS = ["1", "2", "3", "4", "5"] as const;

function anchored(definition: Record<(typeof LEVELS)[number], string>, instructions: string) {
  for (const level of LEVELS) {
    if (definition[level] === undefined || definition[level].trim() === "") {
      throw new Error(`paper-rubric v2 anchor ${level} is empty`);
    }
  }
  return { definition, judge_instructions: instructions };
}

export function paperRubricV2(opts: PaperRubricOptions): Policy {
  const focus = anchored(
    {
      "1": `No bearing on Joe's agenda (${PAPER_FOCUS}). General ML, vision, theory, or an unrelated domain.`,
      "2": "Mentions agents, language models, or one agenda topic only in passing. The contribution is about something else.",
      "3": "One agenda topic appears, but it is not the paper's main claim, or the treatment is a survey mention without a method.",
      "4": "The main claim is a method or result on one agenda topic, stated in the title or the first claim of the abstract.",
      "5": "Rare. The primary contribution is a method or result Joe would use directly, and it advances at least two agenda topics together. A single keyword is not a 5.",
    },
    `Score Focus fit only against Joe's paper agenda: ${PAPER_FOCUS}. A 5 is rare and requires two of those topics as the paper's own contribution. Cite the title or abstract span that decided the level.`,
  );
  const rigor = anchored(
    {
      "1": "No evaluation a reader can check: no experiment, baseline, ablation, or released artifact.",
      "2": "A demo, anecdote, or single run. No baseline and no ablation.",
      "3": "An evaluation exists, but baselines are missing or weak, ablations are absent, and code or data is not released.",
      "4": "Reports a baseline and either an ablation or a controlled comparison. Code or data is released, or a concrete location is given.",
      "5": "Rare. Strong baselines, ablations that isolate the claim, and released code and data a reader can rerun. A leaderboard number alone is not a 5.",
    },
    "Score Rigor from the evaluation the paper actually reports. A 5 requires baselines, ablations, and released code or data together. Cite the span that shows each.",
  );
  const novelty = anchored(
    {
      "1": "Restates a known result. No new mechanism, setting, or finding.",
      "2": "A small variant or a routine combination. The delta is incremental.",
      "3": "A genuine variant that changes a result, but the idea is a predictable next step, or a survey that organises known work.",
      "4": "A new mechanism, task, or finding that is not a routine combination of known parts.",
      "5": "Rare. A new problem framing or method that changes what can be built. Not a re-packaging and not a survey.",
    },
    "Score Novelty by what is new in the claim, not by the prestige of the venue. A 5 is rare. Cite the sentence that states the new piece.",
  );
  const source = anchored(
    {
      "1": "Unvetted vendor marketing, an anonymous post, or a piece with no identifiable authors.",
      "2": "A vendor whitepaper or blog with named authors and no review, or a preprint whose authors and lab are unclear.",
      "3": "An identifiable preprint (for example arXiv) from a named group. Not peer-reviewed and not from a known research lab.",
      "4": "Peer-reviewed (a conference or journal) or from a known research lab, but not both.",
      "5": "Rare. Peer-reviewed and from a known research lab. Vendor marketing is never a 5.",
    },
    "Score Source credibility from the venue and the authors. Known labs: DeepMind, OpenAI, Anthropic, Google Research, FAIR, Meta AI, Microsoft Research, Stanford, Berkeley, CMU, MIT, Princeton, Oxford, Cambridge. Peer-reviewed venues include NeurIPS, ICML, ICLR, ACL, EMNLP, NAACL, CVPR, AAAI, COLM, TMLR, and JMLR. A 5 needs both a known lab and a peer-reviewed venue. Cite the venue or author span.",
  );
  return {
    id: PAPER_RUBRIC_ID,
    name: PAPER_RUBRIC_NAME,
    corpus_id: opts.corpusId,
    version: 2,
    dimensions: [
      { name: "Focus fit", scale: { kind: "integer", min: 1, max: 5 }, weight: 5, ...focus },
      { name: "Rigor", scale: { kind: "integer", min: 1, max: 5 }, weight: 4, ...rigor },
      { name: "Novelty", scale: { kind: "integer", min: 1, max: 5 }, weight: 3, ...novelty },
      { name: "Source credibility", scale: { kind: "integer", min: 1, max: 5 }, weight: 2, ...source },
    ],
    judge_config: {
      allowed_scorers: opts.allowedScorers ?? [
        { kind: "human", identity: "joe" },
        {
          kind: "llm_judge",
          identity: "program:paper-judge",
          config: { model: "paper-judge-v2", rubric: "paper-rubric v2" },
        },
      ],
      source_blind: false,
    },
    // Weights 5, 4, 3, 2 on a 1–5 scale give composites from 14 to 70, so a
    // one-point rigor gap (4 points) outranks the old 9-vs-10 tie. Recency
    // decays that composite at query time; Rigor, then recency, breaks whatever
    // remains. Subject boosts a match before the decay.
    composite_rule: {
      method: "weighted_sum",
      tie_breaks: ["Rigor", "recency"],
      recency: { half_life_days: 180, basis: "published" },
      subject: { mode: "boost", bonus: 8 },
    },
    created_by: opts.createdBy,
    created_at: opts.createdAt,
    supersedes_version: 1,
  };
}
