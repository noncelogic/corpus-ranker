// CRANK-382 acceptance: migration 0004 seeds the skills (cr_corpus_skills) and
// gtm-explainers (cr_corpus_gtm) corpora and Policy skills-fit v1 /
// gtm-relevance v1 exactly as src/import/skills-policy.ts defines them, so a
// skill or explainer item can be scored and ranked under them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContracts, schemaUri } from "../../src/contracts/index.ts";
import { composite, type Policy } from "../../src/kernel/index.ts";
import {
  GTM_CORPUS_ID,
  GTM_POLICY_ID,
  gtmRelevanceV1,
  SKILLS_CORPUS_ID,
  SKILLS_POLICY_ID,
  skillsFitV1,
} from "../../src/import/skills-policy.ts";
import { freshDatabase } from "./fresh-db.ts";

const contracts = loadContracts();
const opts = { createdBy: "joe", createdAt: "2026-12-11T00:00:00Z" };

const policyRow = (q: (sql: string) => string, id: string) =>
  JSON.parse(
    q(`select json_build_object(
         'id', id, 'name', name, 'corpus_id', corpus_id, 'version', version,
         'dimensions', dimensions, 'judge_config', judge_config, 'composite_rule', composite_rule,
         'created_by', created_by, 'created_at', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
         'supersedes_version', supersedes_version)
       from policies where id = '${id}'`),
  ) as Policy;

test("migration 0004 seeds the skills and gtm-explainers corpora and their v1 policies", { timeout: 600_000 }, async (t) => {
  const db = await freshDatabase(t);
  const q = db.psql;

  assert.equal(q(`select name || '|' || status from corpora where id = '${SKILLS_CORPUS_ID}'`), "skills|active");
  assert.equal(q(`select name || '|' || status from corpora where id = '${GTM_CORPUS_ID}'`), "gtm-explainers|active");

  const skills = policyRow(q, SKILLS_POLICY_ID);
  const gtm = policyRow(q, GTM_POLICY_ID);
  // The stored rows equal the code's definitions, bit for bit.
  assert.deepEqual(skills, skillsFitV1(opts));
  assert.deepEqual(gtm, gtmRelevanceV1(opts));
  assert.deepEqual(contracts.registry.validate(skills, schemaUri("policy.schema.json")), []);
  assert.deepEqual(contracts.registry.validate(gtm, schemaUri("policy.schema.json")), []);

  // A skill item scores under skills-fit v1: a gap-filler's composite beats a tracker-seen repo's.
  q(`insert into items (id, corpus_id, item_type, title) values
       ('cr_item_skilla', '${SKILLS_CORPUS_ID}', 'skill', 'security-audit skill'),
       ('cr_item_skillb', '${SKILLS_CORPUS_ID}', 'skill', 'o/r')`);
  const ds = (gap: number, tr: number, fr: number, pr: number, fl: number) =>
    JSON.stringify([
      { dimension: "Gap fit", value: gap, reason: "r", evidence: [] },
      { dimension: "Artefact quality & traction", value: tr, reason: "r", evidence: [] },
      { dimension: "Freshness & maintenance", value: fr, reason: "r", evidence: [] },
      { dimension: "Provenance", value: pr, reason: "r", evidence: [] },
      { dimension: "Safety-validity flag", value: fl, reason: "r", evidence: [] },
    ]);
  q(`insert into score_events (id, item_id, policy_id, policy_version, dimension_scores, scorer, scored_at, source_blind) values
       ('cr_score_skilla', 'cr_item_skilla', '${SKILLS_POLICY_ID}', 1, '${ds(5, 4, 3, 4, 0)}', '{"identity":"program:skills-intake-v1"}', '2026-12-11T00:00:00Z', false),
       ('cr_score_skillb', 'cr_item_skillb', '${SKILLS_POLICY_ID}', 1, '${ds(1, 5, 5, 3, 0)}', '{"identity":"program:skills-intake-v1"}', '2026-12-11T00:00:00Z', false)`);
  const compA = composite(skills, JSON.parse(ds(5, 4, 3, 4, 0)));
  const compB = composite(skills, JSON.parse(ds(1, 5, 5, 3, 0)));
  assert.equal(compA, 30);
  assert.equal(compB, 21);
  assert.ok(compA > compB);
});
