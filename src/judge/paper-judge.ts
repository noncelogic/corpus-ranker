// program:paper-judge for paper-rubric v2.
//
// The prompt is the stored policy: every anchored level and the judge
// instructions. This module is the program that emits those dimensions, each
// with a reason and an evidence span, without calling a model and without a
// secret. A later model-backed judge can post under the same identity; this
// program is the one the rescore job runs, so a re-run is reproducible.
import type { DimensionScore, Policy, Scorer } from "../kernel/index.ts";
import { composite } from "../kernel/index.ts";

export const PAPER_JUDGE_IDENTITY = "program:paper-judge";
export const PAPER_JUDGE_MODEL = "paper-judge-v2";

const REQUIRED = ["Focus fit", "Rigor", "Novelty", "Source credibility"] as const;

const FOCUS_AREAS: { name: string; patterns: RegExp[] }[] = [
  { name: "agent harnesses", patterns: [/agent harness/, /\bharness(es)?\b/] },
  { name: "context and memory management", patterns: [/context management/, /memory management/, /context window/, /long-horizon/] },
  { name: "agent evaluation and safety", patterns: [/agent evaluation/, /agent safety/, /red[- ]team/] },
  { name: "tool use", patterns: [/tool[- ]use/, /function calling/, /tool calling/] },
  { name: "training and reinforcement learning for agents", patterns: [/reinforcement learning/, /agent training/, /policy gradient/, /reward model/] },
];

const KNOWN_LAB = /deepmind|openai|anthropic|google research|\bfair\b|meta ai|microsoft research|stanford|berkeley|carnegie mellon|\bcmu\b|\bmit\b|princeton|\boxford\b|cambridge/;
const PEER = /neurips|\bicml\b|\biclr\b|\bacl\b|emnlp|naacl|\bcvpr\b|\baaai\b|\bcolm\b|\btmlr\b|\bjmlr\b/;
const MARKETING = /request a demo|white ?paper|\bwebinar\b|solution brief|buy now|our platform/;

export interface JudgePaper {
  item_id: string;
  title: string;
  summary?: string | null;
  abstract?: string | null;
  categories?: string[];
  venue?: string | null;
  authors?: string[];
  original_id?: string | null;
}

/** The scorer prompt: the policy's own anchors, plus the JSON the program emits. */
export function paperJudgePrompt(policy: Policy): string {
  const lines = [
    "You are program:paper-judge. Score one paper under the cited policy version.",
    "Emit JSON dimension_scores only. Each entry has dimension, an integer value on that dimension's scale, a reason that quotes the text, and evidence: an array of {id, span:{start,end}} pointing at the paper's Original or Item.",
    "A 5 is rare. Assign it only when that level's anchor is fully met. Do not score a dimension the policy does not list, and do not invent an evidence id.",
    "Do not score recency. Ranking applies the policy's recency decay and subject rule when top-n is queried.",
    "Source credibility requires the venue and the authors, so this judge is not source-blind.",
    "",
    `Policy ${policy.id} version ${policy.version} (${policy.name}).`,
  ];
  for (const dimension of policy.dimensions) {
    lines.push("", `Dimension ${dimension.name} (${dimension.scale.kind} ${dimension.scale.min}-${dimension.scale.max}, weight ${dimension.weight}).`);
    lines.push(dimension.judge_instructions);
    for (const [level, text] of Object.entries(dimension.definition)) lines.push(`${level}: ${text}`);
  }
  return lines.join("\n");
}

function areasIn(text: string): string[] {
  const lower = text.toLowerCase();
  return FOCUS_AREAS.filter((area) => area.patterns.some((pattern) => pattern.test(lower))).map((area) => area.name);
}

function focusValue(title: string, body: string): { value: number; why: string } {
  const titleAreas = areasIn(title);
  const bodyAreas = areasIn(body).filter((area) => !titleAreas.includes(area));
  const method = /\b(propose|proposes|method|experiment|ablation)\b/i.test(body);
  let value = 1;
  if (titleAreas.length >= 2 && titleAreas.length + bodyAreas.length >= 3 && method) value = 5;
  else if (titleAreas.length >= 1) value = 4;
  else if (titleAreas.length + bodyAreas.length >= 2) value = 3;
  else if (bodyAreas.length === 1) value = 2;
  const why = `title topics: ${titleAreas.join(", ") || "none"}; other topics: ${bodyAreas.join(", ") || "none"}`;
  return { value, why };
}

function rigorValue(text: string): { value: number; why: string } {
  const lower = text.toLowerCase();
  const ablation = /\bablation/.test(lower);
  const baseline = /\bbaseline/.test(lower);
  const code = /github\.com|\bsource code\b|\bcode release\b|\bwe release\b|\bopen-source\b|\breleased (code|data)\b|\bdataset\b/.test(lower);
  const evaluation = /\bexperiment|\bevaluation\b|\bbenchmark\b/.test(lower);
  const found = [
    ablation ? "ablation" : "",
    baseline ? "baseline" : "",
    code ? "released code or data" : "",
    evaluation ? "evaluation" : "",
  ].filter((part) => part !== "");
  let value = 1;
  if (ablation && baseline && code) value = 5;
  else if (baseline && (ablation || code)) value = 4;
  else if (baseline || (evaluation && code)) value = 3;
  else if (evaluation) value = 2;
  return { value, why: found.length === 0 ? "no checkable evaluation" : found.join(", ") };
}

function noveltyValue(text: string): { value: number; why: string } {
  const lower = text.toLowerCase();
  const propose = /\bwe (propose|introduce|present)\b/.test(lower);
  const first = /\bfirst\b/.test(lower);
  const survey = /\bsurvey\b|\breview of\b/.test(lower);
  const substantiated = /\bablation/.test(lower) || /github\.com/.test(lower);
  let value = text.length < 200 ? 1 : 2;
  let why = "no new mechanism stated";
  if (survey && !propose) {
    value = 2;
    why = "survey of known work";
  } else if (propose && first && !survey && substantiated && text.length > 500) {
    value = 5;
    why = "a first method, substantiated, not a survey";
  } else if (propose && first && !survey) {
    value = 4;
    why = "states a first proposal";
  } else if (propose) {
    value = 3;
    why = survey ? "a proposal inside a survey" : "a stated proposal";
  }
  return { value, why };
}

function sourceValue(text: string, authors: string[], venue: string): { value: number; why: string } {
  const blob = `${text}\n${authors.join(" ")}\n${venue}`.toLowerCase();
  const peer = PEER.test(blob);
  const lab = KNOWN_LAB.test(blob);
  const marketing = MARKETING.test(blob);
  if (peer && lab && !marketing) return { value: 5, why: `peer-reviewed and a known lab (${venue || "venue in the text"})` };
  if ((peer || lab) && !marketing) return { value: 4, why: peer ? "peer-reviewed" : "known lab, not peer-reviewed" };
  if (marketing && !peer) return { value: 1, why: "vendor marketing" };
  if (authors.length === 0 && venue.trim() === "" && !/arxiv/.test(blob)) return { value: 1, why: "no identifiable authors or venue" };
  if (/arxiv/.test(blob) || authors.length > 0) return { value: 3, why: "identifiable preprint or named authors" };
  return { value: 2, why: "named piece without review or a known lab" };
}

function spanFor(text: string, phrases: string[]): { start: number; end: number } {
  const lower = text.toLowerCase();
  for (const phrase of phrases) {
    const at = lower.indexOf(phrase);
    if (at >= 0) return { start: at, end: at + phrase.length };
  }
  const end = Math.min(text.length, Math.max(1, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n")));
  return { start: 0, end: text.length === 0 ? 0 : end };
}

function clamp(policy: Policy, name: string, value: number): number {
  const dimension = policy.dimensions.find((d) => d.name === name);
  const min = dimension?.scale.min ?? 1;
  const max = dimension?.scale.max ?? 5;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Score one paper under a v2 policy. Every required dimension is emitted, with
 * evidence pointing at the paper's Original when it has one, otherwise the Item.
 */
export function judgePaper(policy: Policy, paper: JudgePaper): { dimension_scores: DimensionScore[]; scorer: Scorer } {
  for (const name of REQUIRED) {
    if (!policy.dimensions.some((d) => d.name === name)) {
      throw new Error(`paper-judge v2 requires dimension ${name} on ${policy.id} v${policy.version}`);
    }
  }
  const abstract = paper.abstract ?? paper.summary ?? "";
  const categories = (paper.categories ?? []).join(" ");
  const body = [abstract, categories, paper.venue ?? ""].filter((part) => part !== "").join("\n");
  const text = `${paper.title}\n${body}`;
  const focus = focusValue(paper.title, body);
  const rigor = rigorValue(text);
  const novelty = noveltyValue(text);
  const source = sourceValue(text, paper.authors ?? [], paper.venue ?? "");
  const decided: Record<(typeof REQUIRED)[number], { value: number; why: string; phrases: string[] }> = {
    "Focus fit": { ...focus, phrases: FOCUS_AREAS.flatMap((area) => [area.name]) },
    Rigor: { ...rigor, phrases: ["ablation", "baseline", "github.com", "experiment"] },
    Novelty: { ...novelty, phrases: ["we propose", "we introduce", "we present", "first"] },
    "Source credibility": { ...source, phrases: ["arxiv", paper.venue ?? ""].filter((phrase) => phrase !== "") },
  };
  const evidenceId = paper.original_id ?? paper.item_id;
  const dimension_scores: DimensionScore[] = REQUIRED.map((name) => {
    const decision = decided[name];
    const value = clamp(policy, name, decision.value);
    const span = spanFor(text, decision.phrases);
    return {
      dimension: name,
      value,
      reason: `${name} ${value}/5. ${decision.why}. Title: ${paper.title}.`,
      evidence: [{ id: evidenceId, span }],
    };
  });
  return {
    dimension_scores,
    scorer: { identity: PAPER_JUDGE_IDENTITY, model: PAPER_JUDGE_MODEL, config: { rubric: `${policy.name} v${policy.version}` } },
  };
}

/** The unweighted-query composite the rescore dry-run reports. Ranking decay is applied later, at top-n. */
export function judgedComposite(policy: Policy, paper: JudgePaper): number {
  return composite(policy, judgePaper(policy, paper).dimension_scores);
}
