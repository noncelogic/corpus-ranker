// CR-IMAGE-GHCR-D1 acceptance (deploy step CRANK-212; CRANK-382): deploy/ghcr/check-image-pull.ts
// reads the corpus-ranker Argo CD Application and the pods of the API
// Rollout and the migration Job back through kubectl, and exits 0 only when
//
//   - the Application's only kustomize image entry pins
//     ghcr.io/noncelogic/corpus-ranker to a sha-<commit> tag,
//   - the Application carries no ExternalSecret patch (the old ranker-acr-pull
//     bridge is gone), and
//   - every API and migration pod ran that pinned image.
//
// Otherwise it names each mismatch. The tests run the checker against a fake
// `kubectl` on PATH serving fixture reads in the shapes of
// `kubectl get applications.argoproj.io ... -o json` and
// `kubectl get pods -l ... -o json`; nothing here reaches the estate.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deployDir } from "./render.ts";

const checker = resolve(deployDir, "ghcr", "check-image-pull.ts");
const GHCR = "ghcr.io/noncelogic/corpus-ranker";
const SHA = "14095ff61463816b1b4ea2ab3328ebf73f07fda4";
const PINNED = `${GHCR}:sha-${SHA}`;
const ACR = `noncelogicci.azurecr.io/corpus-ranker:sha-${SHA}`;
const PG = "ghcr.io/cloudnative-pg/postgresql:17.7-standard-trixie@sha256:e079dae5253fa6ed26fc65fda06d515af764dbec392dd4b46b17ab11eebd8131";
const DIGEST = "sha256:d81e672d0000000000000000000000000000000000000000000000000000000f";

const APP_ARGS = "get applications.argoproj.io corpus-ranker -n argocd -o json";
const API_ARGS = "get pods -n corpus-ranker -l app.kubernetes.io/name=ranker-api -o json";
const MIGRATE_ARGS = "get pods -n corpus-ranker -l app.kubernetes.io/name=ranker-db-migrate -o json";

/** The dead bridge patch meta-harness carried while the ranker still pulled from ACR. */
const ACR_PATCH = {
  target: { kind: "ExternalSecret", name: "ranker-registry-pull" },
  patch: "- op: replace\n  path: /spec/data/0/remoteRef/key\n  value: corpus-ranker/acr-pull\n- op: replace\n  path: /spec/target/name\n  value: ranker-acr-pull\n",
};
/** A Job patch that stays until CRANK-208 deploys; not an ExternalSecret patch. */
const BAO_ADDR_PATCH = {
  target: { kind: "Job", name: "ranker-api-keys-generate" },
  patch: "- op: add\n  path: /spec/template/spec/containers/0/env/-\n  value: {name: BAO_ADDR, value: http://openbao.openbao.svc:8200}\n",
};

function application(kustomize: { images?: unknown; patches?: unknown[] }) {
  return JSON.stringify({
    apiVersion: "argoproj.io/v1alpha1",
    kind: "Application",
    metadata: { name: "corpus-ranker", namespace: "argocd" },
    spec: {
      project: "default",
      destination: { server: "https://kubernetes.default.svc", namespace: "corpus-ranker" },
      source: { repoURL: "https://github.com/noncelogic/corpus-ranker", targetRevision: "main", path: "deploy", kustomize },
    },
    status: { sync: { status: "Synced" }, health: { status: "Healthy" } },
  });
}

const STARTED = "2026-11-19T22:04:31Z";
const FINISHED = "2026-11-19T22:04:48Z";
const imageIdOf = (image: string) => `${image.split(/[:@]/)[0]}@${DIGEST}`;
const containerdId = (n: string) => `containerd://${n.padEnd(64, "0").replace(/[^0-9a-f]/g, "a").slice(0, 64)}`;

/** The kubelet's status for a container that is running now. */
const runningStatus = (n: string, image: string) => ({
  name: n,
  image,
  imageID: imageIdOf(image),
  containerID: containerdId(n),
  ready: true,
  started: true,
  restartCount: 0,
  state: { running: { startedAt: STARTED } },
  lastState: {},
});
/** The kubelet's status for an init container that ran to completion. */
const completedInitStatus = (n: string, image: string) => ({
  name: n,
  image,
  imageID: imageIdOf(image),
  containerID: containerdId(n),
  ready: true,
  started: false,
  restartCount: 0,
  state: { terminated: { exitCode: 0, reason: "Completed", startedAt: STARTED, finishedAt: FINISHED, containerID: containerdId(n) } },
  lastState: {},
});
/**
 * The kubelet's status for a container whose image never pulled: status.image
 * is filled from the spec, imageID is empty, and there is no execution history.
 */
const pullFailedStatus = (n: string, image: string, reason = "ImagePullBackOff") => ({
  name: n,
  image,
  imageID: "",
  ready: false,
  started: false,
  restartCount: 0,
  state: { waiting: { reason, message: `Back-off pulling image "${image}"` } },
  lastState: {},
});

function pod(name: string, spec: { initContainers?: Array<[string, string]>; containers: Array<[string, string]> }) {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: "corpus-ranker" },
    spec: {
      initContainers: (spec.initContainers ?? []).map(([n, image]) => ({ name: n, image })),
      containers: spec.containers.map(([n, image]) => ({ name: n, image })),
    },
    status: {
      initContainerStatuses: (spec.initContainers ?? []).map(([n, image]) => completedInitStatus(n, image)),
      containerStatuses: spec.containers.map(([n, image]) => runningStatus(n, image)),
    },
  };
}

const podList = (...items: unknown[]) => JSON.stringify({ apiVersion: "v1", kind: "List", items, metadata: { resourceVersion: "" } });
const apiPod = (name: string, image: string) => pod(name, { containers: [["api", image]] });
const migratePod = (name: string, image: string) => pod(name, { initContainers: [["migrations", image]], containers: [["migrate", PG]] });

interface Reads {
  app?: string;
  api: string;
  migrate: string;
}

const goodReads = (): Reads => ({
  app: application({ images: [PINNED], patches: [BAO_ADDR_PATCH] }),
  api: podList(apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED)),
  migrate: podList(migratePod("ranker-db-migrate-8qz7m", PINNED)),
});

/** A fake `kubectl` on PATH: serves the three reads, or kubectl's NotFound error for an absent Application. */
function fakeKubectl(t: TestContext, reads: Reads) {
  const dir = mkdtempSync(join(tmpdir(), "fake-kubectl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (reads.app !== undefined) writeFileSync(join(dir, "app.json"), reads.app);
  writeFileSync(join(dir, "api.json"), reads.api);
  writeFileSync(join(dir, "migrate.json"), reads.migrate);
  writeFileSync(join(dir, "calls"), "");
  const kubectl = join(dir, "kubectl");
  writeFileSync(kubectl, `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  "${APP_ARGS}")
    [ -f "${dir}/app.json" ] && { cat "${dir}/app.json"; exit 0; }
    echo 'Error from server (NotFound): applications.argoproj.io "corpus-ranker" not found' >&2; exit 1 ;;
  "${API_ARGS}") cat "${dir}/api.json"; exit 0 ;;
  "${MIGRATE_ARGS}") cat "${dir}/migrate.json"; exit 0 ;;
esac
echo "fake kubectl: unexpected call: $*" >&2; exit 64
`);
  chmodSync(kubectl, 0o755);
  return { dir, calls: () => readFileSync(join(dir, "calls"), "utf8") };
}

function runChecker(pathPrefix: string) {
  const r = spawnSync(process.execPath, [checker], {
    encoding: "utf8",
    cwd: tmpdir(),
    env: { PATH: `${pathPrefix}:${process.env.PATH}`, HOME: process.env.HOME ?? "/tmp" },
  });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, output: `${r.stdout}${r.stderr}` };
}

test("readback passes when the Application pins the GHCR sha tag without an ExternalSecret patch and the API and migration pods ran that image", (t) => {
  const kubectl = fakeKubectl(t, goodReads());
  const r = runChecker(kubectl.dir);
  assert.equal(r.code, 0, r.output);
  assert.equal(r.stderr, "");
  assert.ok(r.stdout.includes(PINNED), r.stdout);
  assert.match(r.stdout, /ranker-api-7c9d5b8f6d-x2k4q/);
  assert.match(r.stdout, /ranker-db-migrate-8qz7m/);
  // It read the Application and the two workloads' pods, and nothing else.
  assert.deepEqual(kubectl.calls().trim().split("\n").sort(), [API_ARGS, APP_ARGS, MIGRATE_ARGS].sort());

  // The explicit override form naming the same image, a rolled API with two pods, and no patches at all.
  const same = runChecker(
    fakeKubectl(t, {
      app: application({ images: [`${GHCR}=${PINNED}`] }),
      api: podList(apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED), apiPod("ranker-api-7c9d5b8f6d-9fj2w", PINNED)),
      migrate: podList(migratePod("ranker-db-migrate-8qz7m", PINNED)),
    }).dir,
  );
  assert.equal(same.code, 0, same.output);

  // An API container that crashed once and is restarting still ran the pin: its lastState shows the run.
  const restarted = runChecker(
    fakeKubectl(t, {
      ...goodReads(),
      api: podList({
        ...apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED),
        status: {
          containerStatuses: [
            {
              ...runningStatus("api", PINNED),
              ready: false,
              started: false,
              restartCount: 1,
              state: { waiting: { reason: "CrashLoopBackOff" } },
              lastState: { terminated: { exitCode: 1, reason: "Error", startedAt: STARTED, finishedAt: FINISHED, containerID: containerdId("api") } },
            },
          ],
        },
      }),
    }).dir,
  );
  assert.equal(restarted.code, 0, restarted.output);
  assert.match(restarted.stdout, /container api ran .*last terminated, exit 1/);
});

test("readback fails naming the bridge entry when the Application still carries the noncelogicci.azurecr.io image override or the ranker-acr-pull ExternalSecret patch", (t) => {
  const cases: Array<{ name: string; app?: string; expect: RegExp[] }> = [
    {
      name: "the dead azurecr.io image override",
      app: application({ images: [`${GHCR}=${ACR}`], patches: [ACR_PATCH, BAO_ADDR_PATCH] }),
      expect: [/image entry .*noncelogicci\.azurecr\.io\/corpus-ranker/, /ExternalSecret\/ranker-registry-pull/, /ranker-acr-pull/],
    },
    {
      name: "the dead azurecr.io image override alone",
      app: application({ images: [`${GHCR}=${ACR}`], patches: [BAO_ADDR_PATCH] }),
      expect: [/image entry .*noncelogicci\.azurecr\.io\/corpus-ranker/],
    },
    {
      name: "the ExternalSecret patch alone",
      app: application({ images: [PINNED], patches: [ACR_PATCH, BAO_ADDR_PATCH] }),
      expect: [/patch .*ExternalSecret\/ranker-registry-pull/, /ranker-acr-pull/],
    },
    {
      name: "an ExternalSecret patch whose target is only in the patch text",
      app: application({
        images: [PINNED],
        patches: [{ patch: "apiVersion: external-secrets.io/v1\nkind: ExternalSecret\nmetadata:\n  name: ranker-registry-pull\nspec:\n  target:\n    name: ranker-acr-pull\n" }],
      }),
      expect: [/patch .*ExternalSecret/, /ranker-acr-pull/],
    },
    {
      name: "a second image entry next to the GHCR pin",
      app: application({ images: [PINNED, ACR] }),
      expect: [/2 image entries/, /noncelogicci\.azurecr\.io\/corpus-ranker/],
    },
    {
      name: "a GHCR entry that is not a sha tag",
      app: application({ images: [`${GHCR}:main`] }),
      expect: [/image entry .*corpus-ranker:main.* sha-/],
    },
    {
      name: "no image entry",
      app: application({}),
      expect: [/no image entry/],
    },
    {
      name: "an absent Application",
      expect: [/Application argocd\/corpus-ranker: absent/],
    },
  ];
  for (const c of cases) {
    const reads = goodReads();
    const kubectl = fakeKubectl(t, { ...reads, app: c.app });
    const r = runChecker(kubectl.dir);
    assert.equal(r.code, 1, `${c.name}: expected exit 1\n${r.output}`);
    for (const re of c.expect) assert.match(r.stderr, re, `${c.name}: stderr must name ${re}\n${r.stderr}`);
  }
});

test("readback fails naming the workload when an API or migration pod ran an image other than the pinned ghcr.io/noncelogic sha tag", (t) => {
  const OTHER_SHA = `${GHCR}:sha-${"a".repeat(40)}`;
  const cases: Array<{ name: string; api?: string; migrate?: string; expect: RegExp[]; not?: RegExp[] }> = [
    {
      name: "an API pod still on the dead azurecr.io image",
      api: podList(apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED), apiPod("ranker-api-5f6b7d9c8-old11", ACR)),
      expect: [/Rollout\/ranker-api: pod ranker-api-5f6b7d9c8-old11 container api ran noncelogicci\.azurecr\.io\/corpus-ranker/],
      not: [/x2k4q/],
    },
    {
      name: "a migration pod on another sha",
      migrate: podList(migratePod("ranker-db-migrate-8qz7m", OTHER_SHA)),
      expect: [/Job\/ranker-db-migrate: pod ranker-db-migrate-8qz7m container migrations ran .*sha-a{40}/],
    },
    {
      name: "an API pod on the unpinned main tag",
      api: podList(apiPod("ranker-api-7c9d5b8f6d-x2k4q", `${GHCR}:main`)),
      expect: [/Rollout\/ranker-api: pod ranker-api-7c9d5b8f6d-x2k4q container api ran .*corpus-ranker:main/],
    },
    {
      name: "a pod whose spec names the pin but whose status reports another image",
      api: podList({
        ...apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED),
        status: { containerStatuses: [runningStatus("api", ACR)] },
      }),
      expect: [/Rollout\/ranker-api: pod ranker-api-7c9d5b8f6d-x2k4q container api ran noncelogicci\.azurecr\.io/],
    },
    {
      name: "API and migration containers stuck in image pull with the pin in status.image but no run",
      api: podList({
        ...apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED),
        status: { phase: "Pending", containerStatuses: [pullFailedStatus("api", PINNED)] },
      }),
      migrate: podList({
        ...migratePod("ranker-db-migrate-8qz7m", PINNED),
        status: {
          phase: "Pending",
          initContainerStatuses: [pullFailedStatus("migrations", PINNED, "ErrImagePull")],
          containerStatuses: [{ name: "migrate", image: PG, imageID: "", ready: false, started: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } }, lastState: {} }],
        },
      }),
      expect: [
        /Rollout\/ranker-api: pod ranker-api-7c9d5b8f6d-x2k4q container api never ran: waiting \(ImagePullBackOff/,
        /Job\/ranker-db-migrate: pod ranker-db-migrate-8qz7m container migrations never ran: waiting \(ErrImagePull/,
      ],
      not: [/ ran ghcr\.io/],
    },
    {
      name: "a running container whose status names the pin but reports no imageID",
      api: podList({
        ...apiPod("ranker-api-7c9d5b8f6d-x2k4q", PINNED),
        status: { containerStatuses: [{ ...runningStatus("api", PINNED), imageID: "" }] },
      }),
      expect: [/Rollout\/ranker-api: pod ranker-api-7c9d5b8f6d-x2k4q container api ran .* but reports no imageID/],
    },
    {
      name: "a completed migration whose imageID is a digest of the dead azurecr.io image",
      migrate: podList({
        ...migratePod("ranker-db-migrate-8qz7m", PINNED),
        status: {
          initContainerStatuses: [{ ...completedInitStatus("migrations", PINNED), imageID: `noncelogicci.azurecr.io/corpus-ranker@${DIGEST}` }],
          containerStatuses: [runningStatus("migrate", PG)],
        },
      }),
      expect: [/Job\/ranker-db-migrate: pod ranker-db-migrate-8qz7m container migrations ran .* is not a digest of ghcr\.io\/noncelogic\/corpus-ranker/],
    },
    {
      name: "no migration pod left to read",
      migrate: podList(),
      expect: [/Job\/ranker-db-migrate: no pod found/],
    },
    {
      name: "no API pod",
      api: podList(),
      expect: [/Rollout\/ranker-api: no pod found/],
    },
    {
      name: "a migration pod without the ranker init container",
      migrate: podList(pod("ranker-db-migrate-8qz7m", { containers: [["migrate", PG]] })),
      expect: [/Job\/ranker-db-migrate: pod ranker-db-migrate-8qz7m runs no init container migrations/],
    },
  ];
  for (const c of cases) {
    const reads = goodReads();
    const kubectl = fakeKubectl(t, { ...reads, ...(c.api ? { api: c.api } : {}), ...(c.migrate ? { migrate: c.migrate } : {}) });
    const r = runChecker(kubectl.dir);
    assert.equal(r.code, 1, `${c.name}: expected exit 1\n${r.output}`);
    for (const re of c.expect) assert.match(r.stderr, re, `${c.name}: stderr must name ${re}\n${r.stderr}`);
    for (const re of c.not ?? []) assert.doesNotMatch(r.stderr, re, `${c.name}: stderr must not name ${re}\n${r.stderr}`);
  }
});
