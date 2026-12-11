// CRANK-382 acceptance: the opt-in Job ranker-funding-import (deploy/funding-import/,
// not in the normal Argo sync) loads Juno's staged grants-tracker CSV export
// into the deployed ranker's funding corpus over the established direct-DB
// import channel. It mirrors the skills import: a read-only staged export
// verified against SHA256SUMS before the importer starts, writing as the ranker
// service role with the MinIO service credentials, no API key and no public
// endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderOptInJob } from "../../deploy/opt-in-job.ts";
import { parseYamlDocs, type K8sObject } from "./render.ts";

const TAG = "sha-535bf267131c58c223a3577c770fe4bb1a4b9528";
const IMAGE = "ghcr.io/noncelogic/corpus-ranker";

interface Container {
  name: string;
  image: string;
  command: string[];
  env?: { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } }[];
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean }[];
  securityContext?: { readOnlyRootFilesystem?: boolean; allowPrivilegeEscalation?: boolean };
}

function job(): K8sObject {
  const objects = parseYamlDocs(renderOptInJob("funding-import", TAG)) as unknown as K8sObject[];
  const jobs = objects.filter((o) => o.kind === "Job");
  assert.deepEqual(jobs.map((o) => o.metadata.name), ["ranker-funding-import"]);
  return jobs[0]!;
}

test("ranker-funding-import verifies the export then imports it direct-to-DB as the service role", () => {
  const j = job();
  assert.equal(j.metadata.namespace, "corpus-ranker");
  const spec = j.spec.template.spec as {
    initContainers: Container[]; containers: Container[]; volumes: { name: string; persistentVolumeClaim?: { claimName: string; readOnly?: boolean } }[];
    automountServiceAccountToken?: boolean; serviceAccountName?: string;
  };
  assert.equal(spec.automountServiceAccountToken, false, "no service account token");
  assert.equal(spec.serviceAccountName, undefined);
  assert.equal(j.spec.backoffLimit, 0, "no blind retry");

  // The staged export is one read-only PVC mounted at /import in every container.
  const exportVol = spec.volumes.find((v) => v.name === "export");
  assert.equal(exportVol?.persistentVolumeClaim?.claimName, "juno-funding-export");
  assert.equal(exportVol?.persistentVolumeClaim?.readOnly, true);

  // Init container verifies the export against SHA256SUMS before the importer runs.
  const [verify] = spec.initContainers;
  assert.equal(verify!.name, "verify");
  assert.equal(verify!.image, `${IMAGE}:${TAG}`);
  assert.deepEqual(verify!.command, ["sh", "-c", "cd /import && sha256sum -c SHA256SUMS"]);
  assert.ok(verify!.volumeMounts?.some((m) => m.mountPath === "/import" && m.readOnly));

  // Importer: the direct-DB entrypoint, service DB + MinIO service creds, read-only export.
  const [imp] = spec.containers;
  assert.equal(imp!.image, `${IMAGE}:${TAG}`);
  assert.deepEqual(imp!.command, ["node", "dist/import/funding-import.js"]);
  const env = (name: string) => imp!.env?.find((e) => e.name === name);
  assert.equal(env("RANKER_IMPORT_DIR")?.value, "/import");
  assert.equal(env("RANKER_DATABASE_URL")?.valueFrom?.secretKeyRef?.name, "ranker-db-service");
  assert.equal(env("RANKER_DATABASE_URL")?.valueFrom?.secretKeyRef?.key, "uri");
  assert.equal(env("RANKER_S3_BUCKET")?.value, "ranker-originals");
  assert.equal(env("RANKER_S3_ACCESS_KEY_ID")?.valueFrom?.secretKeyRef?.name, "ranker-minio-service");
  assert.equal(env("RANKER_S3_SECRET_ACCESS_KEY")?.valueFrom?.secretKeyRef?.name, "ranker-minio-service");
  // No API key: this path does not touch the public-free API, it writes direct-to-DB.
  assert.equal(env("RANKER_API_KEY"), undefined);
  assert.ok(imp!.volumeMounts?.some((m) => m.mountPath === "/import" && m.readOnly));
  assert.equal(imp!.securityContext?.readOnlyRootFilesystem, true);
  assert.equal(imp!.securityContext?.allowPrivilegeEscalation, false);
});
