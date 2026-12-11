// CR-PUBLISH-GHCR acceptance (CRANK-382; follows CR-IMAGE-GHCR; Rule:
// policies/placement-defaults.yaml#credentials): .github/workflows/publish.yml
// builds the ranker image once per merge to main on a GitHub-hosted runner
// (ubuntu-latest) and pushes it to GitHub Container Registry as
// ghcr.io/noncelogic/corpus-ranker:sha-<commit>. It authenticates with the
// job's own built-in GITHUB_TOKEN (permissions contents: read, packages:
// write): `docker login ghcr.io -u ${{ github.actor }} --password-stdin`, the
// token on stdin, never on argv or printed. No OpenBao, no OIDC, no
// runner-mounted credential. Pull requests never run publish.yml.
//
// The workflows are run whole, as written, by a local runner
// (tests/ci/workflow-runner.ts) for a push to main or a pull request, against
// stand-in `docker`, `npm` and `kustomize` binaries that record what they are
// asked to do (and docker login's stdin). The production workflow is never
// edited.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkflow, runEvent, type JobRun, type WorkflowEvent } from "./workflow-runner.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflowsDir = resolve(repoRoot, ".github", "workflows");
const REGISTRY = "ghcr.io";
const IMAGE = `${REGISTRY}/noncelogic/corpus-ranker`;
/** Stand-in docker image state (build records platform and labels, image inspect reads them back). */
const FAKE_DOCKER = resolve(repoRoot, "tests", "ci", "fake-docker.sh");

const SHA = "6ab0ef3fcd436dbd8075c030382ee75b6005a10b";
const ACTOR = "jg-noncelogic";
/** The token the Actions runner mints for the job (secrets.GITHUB_TOKEN). It is never printed. */
const GITHUB_TOKEN = "ghs_" + "T".repeat(36);
const PUSH_MAIN: WorkflowEvent = { name: "push", ref: "refs/heads/main", sha: SHA };
const PULL_REQUEST: WorkflowEvent = { name: "pull_request", ref: "refs/pull/64/merge", sha: SHA };

interface Simulation {
  jobs: JobRun[];
  /** Every docker/npm/kustomize invocation, in order, as "<tool> <argv>". */
  calls: string[];
  /** Every docker invocation as "<workflow name>/<job id> DRY_RUN_OF=<value> <subcommand>" (from GITHUB_WORKFLOW, GITHUB_JOB). */
  dockerJobs: string[];
  /** The stdin the stand-in docker login received (the credential). */
  loginStdin?: string;
  /** Every secrets.* an expression read, reported by the runner. */
  secretReads: string[];
  output: string;
}

interface SimulateOptions {
  /** Workflow files to run; default every workflow the event triggers. */
  workflows?: string[];
  /** Extra host environment, e.g. the stand-in docker's FAKE_DOCKER_* faults. */
  env?: Record<string, string>;
  /** Checkout to run in (default the repository itself); its .github/workflows are the ones run. */
  workspace?: string;
}

async function simulate(t: TestContext, event: WorkflowEvent, opts: SimulateOptions = {}): Promise<Simulation> {
  const dir = mkdtempSync(join(tmpdir(), "publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const dockerState = join(dir, "docker-state");
  for (const d of [bin, dockerState]) mkdirSync(d);
  for (const tool of ["docker", "npm", "kustomize"]) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/bash\nargs="$*"; echo "${tool} \${args//$'\\n'/ }" >> "${dir}/calls"\n` +
        (tool === "docker"
          ? `echo "\${GITHUB_WORKFLOW}/\${GITHUB_JOB} DRY_RUN_OF=\${DRY_RUN_OF-} $1" >> "${dir}/docker-jobs"\n` +
            `case "$1" in login) cat > "${dir}/login-stdin" ;; esac\nDOCKER_STATE="${dockerState}"\n. "${FAKE_DOCKER}" "$@"\n`
          : "") +
        "exit 0\n",
    );
    chmodSync(join(bin, tool), 0o755);
  }

  const workspace = opts.workspace ?? repoRoot;
  const secretReads: string[] = [];
  const jobs = await runEvent({
    workflowsDir: resolve(workspace, ".github", "workflows"),
    workflows: opts.workflows,
    event,
    workspace,
    repository: "noncelogic/corpus-ranker",
    actor: ACTOR,
    // The Actions runner injects a GITHUB_TOKEN secret for the job. The
    // runner reports every secrets.* read, so the test sees the one the login
    // step reads and can prove its value never leaks.
    secrets: { GITHUB_TOKEN },
    hostEnv: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...opts.env },
    onSecretRead: (name) => secretReads.push(name),
  });
  const read = (f: string): string | undefined => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return undefined;
    }
  };
  return {
    jobs,
    calls: (read("calls") ?? "").trim().split("\n").filter(Boolean),
    dockerJobs: (read("docker-jobs") ?? "").trim().split("\n").filter(Boolean),
    loginStdin: read("login-stdin"),
    secretReads,
    output: jobs.flatMap((j) => j.steps.map((s) => s.output)).join("\n"),
  };
}

const publishJob = (sim: Simulation): JobRun => {
  const jobs = sim.jobs.filter((j) => j.workflow === "publish.yml");
  assert.equal(jobs.length, 1, "publish.yml has exactly one job");
  return jobs[0]!;
};

test("publish logs in to GHCR with GITHUB_TOKEN on a GitHub-hosted runner, builds and pushes the SHA tag, and reads no OpenBao or OIDC", async (t) => {
  // The dead OIDC -> OpenBao -> ACR credential path is gone from the workflow.
  const source = readFileSync(resolve(workflowsDir, "publish.yml"), "utf8");
  for (const dead of ["estate-registry-credential", "OPENBAO_ADDR", "id-token", "azurecr", "noncelogicci", "self-hosted"]) {
    assert.ok(!source.includes(dead), `publish.yml no longer mentions ${dead}`);
  }

  // A push to main runs publish.yml as written: docker login ghcr.io with the
  // job's GITHUB_TOKEN, then build, then push the SHA tag, then log out.
  const ok = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"] });
  const job = publishJob(ok);
  assert.equal(job.status, "success", ok.output);
  assert.equal(job.runsOn, "ubuntu-latest", "runs on a GitHub-hosted runner, never self-hosted");
  assert.ok(!JSON.stringify(job.runsOn).includes("self-hosted"));
  assert.deepEqual(job.permissions, { contents: "read", packages: "write" }, "contents: read and packages: write only; no id-token");
  assert.equal(job.oidcOffered, false, "no id-token: write, so no OIDC token is minted");

  // The docker calls, in order: login to ghcr.io as the actor, build and push
  // the immutable sha tag, log out. Nothing else.
  const dockerCalls = ok.calls.filter((c) => c.startsWith("docker "));
  assert.equal(dockerCalls[0], `docker login ${REGISTRY} -u ${ACTOR} --password-stdin`);
  assert.match(dockerCalls[1]!, new RegExp(`^docker build .* -t ${IMAGE}:sha-${SHA} \\.$`), "builds the SHA-tagged GHCR image");
  assert.deepEqual(dockerCalls.slice(2), [`docker push ${IMAGE}:sha-${SHA}`, `docker logout ${REGISTRY}`]);

  // The credential reaches docker login on stdin, and nothing but GITHUB_TOKEN is read.
  assert.equal(ok.loginStdin, GITHUB_TOKEN, "the GITHUB_TOKEN reaches docker login on stdin");
  assert.deepEqual(ok.secretReads, ["GITHUB_TOKEN"], "the only secret the workflow reads is the built-in GITHUB_TOKEN");
  assert.ok(!ok.calls.join(" ").includes(GITHUB_TOKEN), "the token never goes on argv");
  assert.ok(!ok.output.includes(GITHUB_TOKEN), "the token is never printed");
});

test("ci.yml no longer publishes, so each merge to main pushes the image exactly once, and a pull request publishes nothing", async (t) => {
  // A merge to main: every workflow it triggers runs, and exactly one image
  // push happens in total — publish.yml's SHA tag. ci.yml's image job only
  // builds (the pull-request dry run) and its ci-result gate reads every need.
  const merge = await simulate(t, PUSH_MAIN);
  const ran = merge.jobs.filter((j) => j.status !== "skipped").map((j) => `${j.workflow}/${j.job}`);
  assert.deepEqual(ran.sort(), ["ci.yml/ci-result", "ci.yml/image", "ci.yml/test", "publish.yml/image"], merge.output);
  assert.ok(merge.jobs.every((j) => j.status !== "failure"), merge.output);
  assert.deepEqual(merge.calls.filter((c) => c.startsWith("docker push ")), [`docker push ${IMAGE}:sha-${SHA}`], "one push per merge");
  assert.equal(merge.calls.filter((c) => c.startsWith("docker login ")).length, 1, "one registry login per merge");

  // A pull request: publish.yml does not run at all, nothing logs in or
  // pushes, and no job lands on a self-hosted runner.
  const pr = await simulate(t, PULL_REQUEST);
  assert.ok(pr.jobs.length > 0, "ci.yml runs for pull requests");
  assert.deepEqual(pr.jobs.filter((j) => j.workflow === "publish.yml"), [], "publish.yml is not triggered by a pull request");
  assert.ok(pr.jobs.every((j) => j.status !== "failure"), pr.output);
  assert.deepEqual(pr.calls.filter((c) => /^docker (push|login) /.test(c)), [], "a pull request pushes nothing and logs in nowhere");
  assert.deepEqual(pr.secretReads, [], "a pull request reads no secret");
  assert.ok(pr.calls.some((c) => c.startsWith("docker build ")), "the pull request still builds the image");
  for (const j of pr.jobs) {
    assert.ok(!JSON.stringify(j.runsOn).includes("self-hosted"), `${j.workflow}/${j.job} stays off self-hosted runners`);
    assert.equal(j.oidcOffered, false, `${j.workflow}/${j.job} cannot mint an OIDC token`);
  }
});

// CR-GATE-IMAGE-DRYRUN acceptance (policy main-stays-green): ci.yml's `image`
// job is the declared, secret-free pull-request dry run of publish.yml's
// `image` job. Both build through the one definition in
// .github/scripts/image-build.sh, and the dry run checks the built image's
// manifest platform and metadata labels against what publish pushes, under
// the strict ci-result gate (devops/github/branch-protection.json).

const PR_TAG = "corpus-ranker:ci";
const PUBLISH_TAG = `${IMAGE}:sha-${SHA}`;
const LABELS = [
  "org.opencontainers.image.source=https://github.com/noncelogic/corpus-ranker",
  `org.opencontainers.image.revision=${SHA}`,
];

type Jobs = Record<string, Record<string, unknown>>;
const jobsOf = (file: string): Jobs => readWorkflow(resolve(workflowsDir, file)).jobs as unknown as Jobs;
const ciJob = (sim: Simulation, id: string): JobRun => {
  const j = sim.jobs.find((x) => x.workflow === "ci.yml" && x.job === id);
  assert.ok(j, `ci.yml ran no job ${id}`);
  return j;
};
const builds = (sim: Simulation): string[] => sim.calls.filter((c) => c.startsWith("docker build "));

/**
 * A scratch checkout of the repository's workflows and scripts in which the
 * shared build definition is edited by `edit`: what both workflows then pass
 * docker shows whether they really build from that one definition.
 */
function checkoutWith(t: TestContext, edit: (definition: string) => string): string {
  const ws = mkdtempSync(join(tmpdir(), "checkout-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  cpSync(resolve(repoRoot, ".github"), join(ws, ".github"), { recursive: true });
  const definition = join(ws, ".github", "scripts", "image-build.sh");
  const before = readFileSync(definition, "utf8");
  const after = edit(before);
  assert.notEqual(after, before, "the probe edit changed the shared build definition");
  writeFileSync(definition, after);
  return ws;
}

test("ci.yml's image job declares DRY_RUN_OF image and builds from the same build inputs as publish.yml's image job", async (t) => {
  // Run as written: the pull request's build and main's publish build pass
  // docker the same Dockerfile, context, platform, build arguments and
  // labels; only the tag differs.
  const pr = await simulate(t, PULL_REQUEST, { workflows: ["ci.yml"] });
  const main = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"] });
  assert.equal(builds(pr).length, 1, pr.calls.join("\n"));
  assert.equal(builds(main).length, 1, main.calls.join("\n"));
  const expected = `docker build -f Dockerfile --platform linux/amd64 ${LABELS.map((l) => `--label ${l}`).join(" ")} -t <tag> .`;
  assert.equal(builds(pr)[0]!.replace(` -t ${PR_TAG} `, " -t <tag> "), expected, "the pull request builds from the shared inputs");
  assert.equal(builds(main)[0]!.replace(` -t ${PUBLISH_TAG} `, " -t <tag> "), expected, "publish builds from the shared inputs");
  assert.equal(ciJob(pr, "image").status, "success", pr.output);

  // DRY_RUN_OF as the running job sees it: the pull request's build runs in
  // ci/image with DRY_RUN_OF=image, and the job it names is the one whose
  // build main publishes (publish/image, itself no dry run).
  const prBuilds = pr.dockerJobs.filter((j) => j.endsWith(" build"));
  const mainBuilds = main.dockerJobs.filter((j) => j.endsWith(" build"));
  assert.deepEqual(prBuilds, ["ci/image DRY_RUN_OF=image build"], pr.dockerJobs.join("\n"));
  const named = /DRY_RUN_OF=(\S+)/.exec(prBuilds[0]!)![1]!;
  assert.deepEqual(mainBuilds, [`publish/${named} DRY_RUN_OF= build`], "DRY_RUN_OF names the publish job that builds what main pushes");

  // One shared definition, observed: change every build input in the shared
  // definition only, and both workflows' builds change the same way, while
  // the pull request's manifest check still passes against it.
  const ws = checkoutWith(t, (d) =>
    d
      .replace('IMAGE_DOCKERFILE="Dockerfile"', 'IMAGE_DOCKERFILE="Dockerfile.probe"')
      .replace('IMAGE_CONTEXT="."', 'IMAGE_CONTEXT="probe-context"')
      .replace('IMAGE_PLATFORM="linux/amd64"', 'IMAGE_PLATFORM="linux/arm64"')
      .replace("IMAGE_BUILD_ARGS=()", "IMAGE_BUILD_ARGS=(PROBE_ARG=1)")
      .replace('echo "org.opencontainers.image.revision=${GITHUB_SHA}"', 'echo "org.opencontainers.image.revision=${GITHUB_SHA}"\n  echo "probe.label=1"'),
  );
  const prProbe = await simulate(t, PULL_REQUEST, { workflows: ["ci.yml"], workspace: ws });
  const mainProbe = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"], workspace: ws });
  const probed =
    "docker build -f Dockerfile.probe --platform linux/arm64 --build-arg PROBE_ARG=1 " +
    `${[...LABELS, "probe.label=1"].map((l) => `--label ${l}`).join(" ")} -t <tag> probe-context`;
  assert.deepEqual(builds(prProbe).map((b) => b.replace(` -t ${PR_TAG} `, " -t <tag> ")), [probed], prProbe.output);
  assert.deepEqual(builds(mainProbe).map((b) => b.replace(` -t ${PUBLISH_TAG} `, " -t <tag> ")), [probed], mainProbe.output);
  assert.equal(ciJob(prProbe, "image").status, "success", prProbe.output);
});

test("the pull-request image job fails when the built image's manifest or metadata labels differ from what publish pushes", async (t) => {
  // The build as defined passes the check, and the check really reads the built image.
  const ok = await simulate(t, PULL_REQUEST, { workflows: ["ci.yml"] });
  assert.equal(ciJob(ok, "image").status, "success", ok.output);
  assert.ok(ok.calls.some((c) => c.startsWith(`docker image inspect `) && c.endsWith(` ${PR_TAG}`)), ok.calls.join("\n"));
  assert.equal(ciJob(ok, "ci-result").status, "success", ok.output);

  const faults: Array<[string, Record<string, string>, RegExp]> = [
    ["another platform", { FAKE_DOCKER_PLATFORM: "linux/arm64" }, /platform linux\/arm64, publish pushes linux\/amd64/],
    ["a missing source label", { FAKE_DOCKER_DROP_LABEL: "org.opencontainers.image.source" }, /label org\.opencontainers\.image\.source/],
    [
      "another revision label",
      { FAKE_DOCKER_SET_LABEL: `org.opencontainers.image.revision=${"0".repeat(40)}` },
      /label org\.opencontainers\.image\.revision is not 6ab0ef3/,
    ],
  ];
  for (const [what, env, message] of faults) {
    const bad = await simulate(t, PULL_REQUEST, { workflows: ["ci.yml"], env });
    const image = ciJob(bad, "image");
    assert.equal(image.status, "failure", `an image with ${what} must fail the pull-request image job`);
    assert.match(image.steps.at(-1)!.output, message, `${what}: ${bad.output}`);
    assert.equal(ciJob(bad, "ci-result").status, "failure", `${what}: the required ci-result check fails`);
  }
});

test("ci-result stays the strict required check and needs the image job", async (t) => {
  const ci = jobsOf("ci.yml");
  assert.ok((ci["ci-result"]!.needs as string[]).includes("image"), "ci-result needs image");
  const protection = JSON.parse(readFileSync(resolve(repoRoot, "devops", "github", "branch-protection.json"), "utf8")) as {
    required_status_checks: { strict: boolean; contexts: string[] };
  };
  assert.equal(protection.required_status_checks.strict, true, "main's protection stays strict");
  assert.ok(protection.required_status_checks.contexts.includes("ci-result"), "ci-result stays the required check");

  // A failing image job fails ci-result on a pull request.
  const bad = await simulate(t, PULL_REQUEST, { env: { FAKE_DOCKER_PLATFORM: "linux/arm64" } });
  assert.deepEqual(
    bad.jobs.map((j) => `${j.job} ${j.status}`),
    ["test success", "image failure", "ci-result failure"],
    bad.output,
  );
  assert.match(ciJob(bad, "ci-result").steps.at(-1)!.output, /a required job ended 'failure'/);
});

// CR-PUBLISH-RETRY acceptance (CRANK-219 tripwire): publish.yml's build and
// push run under the bounded retry in .github/scripts/publish-retry.sh (3
// attempts, exponential backoff, an overall deadline), and each of those
// steps carries its own timeout-minutes.
test("publish retries a transient build or push failure within the bound, and a persisting one fails naming the operation and attempts", async (t) => {
  type Step = { name?: string; run?: string; "timeout-minutes"?: number };
  const steps = (jobsOf("publish.yml").image as { steps: Step[] }).steps;
  for (const name of ["Build", "Publish"]) {
    const s = steps.find((x) => x.name === name)!;
    assert.ok(typeof s["timeout-minutes"] === "number" && s["timeout-minutes"] > 0, `${name} has an overall timeout-minutes`);
  }
  const fast = { PUBLISH_RETRY_BACKOFF_MS: "10" };

  // Two transient failures each: retried, then the one SHA tag is pushed.
  const flaky = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"], env: { ...fast, FAKE_DOCKER_FAIL_BUILD: "2", FAKE_DOCKER_FAIL_PUSH: "2" } });
  const job = publishJob(flaky);
  assert.equal(job.status, "success", flaky.output);
  assert.equal(flaky.calls.filter((c) => c.startsWith("docker build ")).length, 3, "build attempted 3 times");
  assert.equal(flaky.calls.filter((c) => c === `docker push ${IMAGE}:sha-${SHA}`).length, 3, "push attempted 3 times");
  for (const op of ["build", "push"]) {
    assert.match(flaky.output, new RegExp(`publish-retry: ${op}: attempt 1 of 3 failed \\(exit 1\\); retrying in \\d+ ms`), flaky.output);
    assert.match(flaky.output, new RegExp(`publish-retry: ${op}: attempt 2 of 3 failed`), flaky.output);
  }

  // A push that keeps failing: 3 attempts, then the step fails naming the
  // operation and the attempts made, and the credential is still logged out.
  const stuck = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"], env: { ...fast, FAKE_DOCKER_FAIL_PUSH: "99" } });
  const stuckJob = publishJob(stuck);
  assert.equal(stuckJob.status, "failure", "a persisting push failure fails the run");
  const publishStep = stuckJob.steps.find((s) => s.name === "Publish")!;
  assert.equal(publishStep.status, "failure");
  assert.equal(stuck.calls.filter((c) => c.startsWith("docker push ")).length, 3, "push attempted exactly 3 times");
  assert.match(publishStep.output, /publish-retry: push: failed after 3 attempts \(last exit 1\)/, publishStep.output);
  assert.equal(stuckJob.steps.find((s) => s.name === "Log out")!.status, "success", "the credential is still logged out");

  // A build that keeps failing: nothing is pushed.
  const broken = await simulate(t, PUSH_MAIN, { workflows: ["publish.yml"], env: { ...fast, FAKE_DOCKER_FAIL_BUILD: "99" } });
  assert.equal(publishJob(broken).status, "failure");
  assert.equal(broken.calls.filter((c) => c.startsWith("docker build ")).length, 3);
  assert.deepEqual(broken.calls.filter((c) => c.startsWith("docker push ")), [], "nothing is pushed after a failed build");
  assert.match(broken.output, /publish-retry: build: failed after 3 attempts \(last exit 1\)/);
});
