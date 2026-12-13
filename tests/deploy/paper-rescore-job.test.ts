// The paper rescore Job is applied by hand. It is not in the Argo CD sync.
// deploy/ keeps the ranker image untagged; opt-in-job pins a published sha tag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderOptInJob } from "../../deploy/opt-in-job.ts";
import { deployDir, parseYamlDocs, type K8sObject } from "./render.ts";

const IMAGE = "ghcr.io/noncelogic/corpus-ranker";
const TAG = "sha-535bf267131c58c223a3577c770fe4bb1a4b9528";

test("the rescore manifest is untagged, outside the Argo sync, and pins a sha tag only when rendered", () => {
  const text = readFileSync(resolve(deployDir, "paper-rescore/job.yaml"), "utf8");
  const images = [...text.matchAll(/^ *image: *(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(images, [IMAGE], "the committed image has no tag");
  const kustomization = readFileSync(resolve(deployDir, "kustomization.yaml"), "utf8");
  assert.doesNotMatch(kustomization, /paper-rescore/);
  assert.match(text, /namespace corpus-ranker/);
  assert.match(text, /no Argo CD/);
  assert.match(text, /estate-gitops/);
  assert.match(text, /RANKER_RESCORE_DRY_RUN/);
  assert.match(text, /RANKER_RESCORE_SCORED_AT/);
  assert.doesNotMatch(text, /BEGIN [A-Z0-9]+ PRIVATE KEY|AKIA[0-9A-Z]{16}/);

  const rendered = renderOptInJob("paper-rescore", TAG);
  const [job] = parseYamlDocs(rendered).filter((doc) => (doc as K8sObject).kind === "Job") as unknown as K8sObject[];
  assert.equal(job!.metadata.name, "ranker-paper-rescore");
  assert.equal(job!.metadata.namespace, "corpus-ranker");
  const container = job!.spec.template.spec.containers[0];
  assert.equal(container.name, "rescore");
  assert.equal(container.image, `${IMAGE}:${TAG}`);
  assert.deepEqual(container.command, ["node", "dist/import/paper-rescore.js"]);
});
