import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (file) => JSON.parse(read(file));
// The image exposes a shell wrapper on PATH; use its packaged JS directly.
const validator = process.env.PATH.split(delimiter)
  .map((dir) => join(dir, "renovate-config-validator"))
  .find(existsSync);
const dist = existsSync("/usr/local/renovate/dist/config-validator.js")
  ? "/usr/local/renovate/dist"
  : dirname(realpathSync(validator));
const load = (file) => import(pathToFileURL(join(dist, file)));
const { getConfig } = await load("config/defaults.js");
const { GlobalConfig } = await load("config/global.js");
const { mergeChildConfig } = await load("config/utils.js");
const { resolveConfigPresets } = await load("config/presets/index.js");
const { applyPackageRules } = await load("util/package-rules/index.js");
const { filterInternalChecks } = await load(
  "workers/repository/process/lookup/filter-checks.js",
);
const { api: semver } = await load("modules/versioning/semver/index.js");
const { flattenUpdates } = await load("workers/repository/updates/flatten.js");
const { generateBranchConfig } = await load(
  "workers/repository/updates/generate.js",
);
const { extractPackageFile } = await load(
  "modules/manager/github-actions/extract.js",
);
const { getChildEnv } = await load("util/exec/utils.js");
const { setCustomEnv } = await load("util/env.js");
const { init: initLogger } = await load("logger/index.js");
await initLogger();

async function policy(files = ["default.json"]) {
  let config = getConfig();
  for (const file of files) {
    config = mergeChildConfig(
      config,
      (await resolveConfigPresets(json(file))).config,
    );
  }
  return config;
}
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
const dep = (extra = {}) => ({
  manager: "mise",
  datasource: "github-releases",
  depName: "example",
  packageName: "example",
  currentVersion: "1.0.0",
  updateType: "patch",
  ...extra,
});

test("shipped presets scope the release-age cooldown to timestamped datasources", () => {
  const base = json("default.json");
  assert.deepEqual(
    base.extends.filter((preset) => preset.startsWith("security:minimumReleaseAge")),
    [
      "security:minimumReleaseAgeNpm",
      "security:minimumReleaseAgePypi",
      "security:minimumReleaseAgeCrate",
    ],
  );
  assert.equal(base.minimumReleaseAge, undefined);
  for (const file of ["automerge.json", ".renovaterc.json5"]) {
    assert.equal(json(file).minimumReleaseAge, undefined, file);
  }
});

test("timestamped package releases wait seven days", async () => {
  for (const [datasource, manager] of [
    ["npm", "npm"],
    ["pypi", "pep621"],
    ["crate", "cargo"],
  ]) {
    const effective = await applyPackageRules({
      ...(await policy()),
      ...dep({ datasource, manager }),
    });
    assert.equal(effective.minimumReleaseAge, "7 days", datasource);
    const fresh = { version: "1.0.2", releaseTimestamp: daysAgo(2) };
    assert.equal(
      (await filterInternalChecks(effective, semver, "patch", [fresh]))
        .pendingChecks,
      true,
      datasource,
    );
    const result = await filterInternalChecks(effective, semver, "patch", [
      { version: "1.0.1", releaseTimestamp: daysAgo(8) },
      fresh,
    ]);
    assert.equal(result.pendingChecks, false, datasource);
    assert.equal(result.release.version, "1.0.1", datasource);
  }
});

test("other datasources are not gated by the cooldown", async () => {
  for (const [datasource, manager] of [
    ["github-tags", "github-actions"],
    ["docker", "dockerfile"],
  ]) {
    const effective = await applyPackageRules({
      ...(await policy()),
      ...dep({ datasource, manager }),
    });
    assert.equal(effective.minimumReleaseAge ?? null, null, datasource);
    const result = await filterInternalChecks(effective, semver, "patch", [
      { version: "1.0.2", releaseTimestamp: daysAgo(0) },
    ]);
    assert.equal(result.pendingChecks, false, datasource);
  }
});

test("package-manager-controlled updates are not gated by the cooldown", async () => {
  const effective = await applyPackageRules({
    ...(await policy()),
    ...dep({
      datasource: "npm",
      manager: "npm",
      updateType: "lockFileMaintenance",
    }),
  });
  assert.equal(effective.minimumReleaseAge ?? null, null);
});

test("bumps remain manual regardless of shipped preset ordering", async () => {
  for (const files of [
    ["default.json", "automerge.json"],
    ["automerge.json", "default.json"],
    ["default.json", ".renovaterc.json5"],
  ]) {
    const effective = await applyPackageRules({
      ...(await policy(files)),
      ...dep({
        manager: "github-actions",
        isBump: true,
        releaseTimestamp: daysAgo(0),
      }),
    });
    assert.equal(effective.automerge, false, files.join(" + "));
    assert.equal(effective.minimumReleaseAge ?? null, null);
  }
});

test("automerge applies with passing checks; major and security fixes stay manual", async () => {
  const compositions = [
    {
      files: ["default.json", "automerge.json"],
      managers: ["github-actions", "pre-commit", "mise"],
    },
    {
      files: ["default.json", ".renovaterc.json5"],
      managers: ["github-actions", "pre-commit"],
    },
  ];
  for (const { files, managers } of compositions) {
    const config = await policy(files);
    for (const manager of managers) {
      const effective = await applyPackageRules({
        ...config,
        ...dep({ manager, releaseTimestamp: daysAgo(0) }),
      });
      assert.equal(effective.automerge, true, `${files.join(" + ")}: ${manager}`);
      assert.equal(effective.minimumReleaseAge ?? null, null, manager);
      const major = await applyPackageRules({
        ...config,
        ...dep({ manager, updateType: "major" }),
      });
      assert.equal(major.automerge, false, manager);
      const security = await applyPackageRules({
        ...effective,
        force: config.vulnerabilityAlerts,
      });
      assert.equal(security.automerge, false, manager);
    }
  }
});

test("native pep621 lockfile maintenance is weekly and manually reviewed", async () => {
  const config = await policy(["default.json", "automerge.json"]);
  const updates = await flattenUpdates(config, {
    pep621: [
      { packageFile: "pyproject.toml", lockFiles: ["uv.lock"], deps: [] },
    ],
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].isLockFileMaintenance, true);
  assert.equal(updates[0].automerge, false);
  assert.equal(updates[0].groupName, "lockfile maintenance");
  assert.equal(updates[0].minimumReleaseAge ?? null, null);
  assert.deepEqual(updates[0].schedule, ["before 4am on monday"]);
});


test("non-major updates group by source", async () => {
  const config = await policy();
  const cases = [
    { datasource: "pypi", manager: "pep621", updateType: "minor", group: "Python non-major" },
    { datasource: "npm", manager: "npm", updateType: "patch", group: "npm non-major" },
    { datasource: "github-tags", manager: "github-actions", updateType: "minor", group: "GitHub Actions non-major" },
    { datasource: "github-releases", manager: "regex", updateType: "patch", group: "GitHub releases non-major" },
    { datasource: "docker", manager: "dockerfile", updateType: "digest", group: "Docker digests" },
    { datasource: "maven", manager: "gradle", updateType: "patch", group: "Gradle non-major" },
    { datasource: "github-tags", manager: "pre-commit", updateType: "minor", group: "pre-commit hooks" },
    { datasource: "github-releases", manager: "mise", updateType: "patch", group: "Mise tools" },
    { datasource: "helm", manager: "helmv3", updateType: "minor", group: "Helm charts non-major" },
  ];
  for (const item of cases) {
    const effective = await applyPackageRules({
      ...config,
      depName: "example",
      packageName: "example",
      currentValue: "1.2.3",
      currentVersion: "1.2.3",
      versioning: "semver",
      ...item,
    });
    assert.equal(
      effective.groupName,
      item.group,
      `${item.datasource}/${item.manager}/${item.updateType}`,
    );
  }
});

test("breaking updates stay ungrouped", async () => {
  const config = await policy();
  const cases = [
    { datasource: "pypi", manager: "pep621", currentVersion: "1.2.3", updateType: "major" },
    { datasource: "npm", manager: "npm", currentVersion: "1.2.3", updateType: "major" },
    { datasource: "pypi", manager: "pep621", currentVersion: "0.5.0", updateType: "minor" },
    { datasource: "npm", manager: "npm", currentVersion: "0.5.0", updateType: "minor" },
    { datasource: "maven", manager: "gradle", currentVersion: "8.14.3", updateType: "major" },
    { datasource: "github-tags", manager: "github-actions", currentVersion: "4.0.0", updateType: "major" },
  ];
  for (const item of cases) {
    const effective = await applyPackageRules({
      ...config,
      depName: "example",
      packageName: "example",
      currentValue: item.currentVersion,
      versioning: "semver",
      ...item,
    });
    assert.equal(
      effective.groupName ?? null,
      null,
      `${item.datasource}/${item.updateType}/${item.currentVersion}`,
    );
  }
  const preOnePatch = await applyPackageRules({
    ...config,
    depName: "example",
    packageName: "example",
    datasource: "pypi",
    manager: "pep621",
    currentValue: "0.5.0",
    currentVersion: "0.5.0",
    versioning: "semver",
    updateType: "patch",
  });
  assert.equal(preOnePatch.groupName, "Python pre-1.0 patches");
});

test("lockfile maintenance and security updates have dedicated groups", async () => {
  const config = await policy();
  const lockfile = await applyPackageRules({
    ...config,
    depName: "example",
    packageName: "example",
    datasource: "pypi",
    manager: "pep621",
    updateType: "lockFileMaintenance",
  });
  assert.equal(lockfile.groupName, "lockfile maintenance");
  const security = await applyPackageRules({
    ...config,
    depName: "example",
    packageName: "example",
    datasource: "pypi",
    manager: "pep621",
    currentValue: "1.2.3",
    currentVersion: "1.2.3",
    versioning: "semver",
    updateType: "patch",
    isVulnerabilityAlert: true,
    force: config.vulnerabilityAlerts,
  });
  assert.equal(security.groupName, "security updates");
  assert.equal(security.minimumReleaseAge ?? null, null);
  assert.equal(security.automerge, false);
});

test("gitmoji commits use the ⬆️ (deps) format with a trailing update-type suffix", async () => {
  const config = await policy(["default.json", "gitmoji.json"]);
  const cases = [
    { updateType: "major", currentVersion: "1.2.0", newVersion: "2.0.0", suffix: "[💥]" },
    { updateType: "minor", currentVersion: "1.2.0", newVersion: "1.3.0", suffix: "[✨]" },
    { updateType: "patch", currentVersion: "1.2.0", newVersion: "1.2.1", suffix: "[🐛]" },
  ];
  for (const item of cases) {
    const effective = await applyPackageRules({
      ...config,
      branchName: "renovate/package-foo",
      groupName: null,
      depName: "package-foo",
      packageName: "package-foo",
      datasource: "npm",
      manager: "npm",
      currentValue: item.currentVersion,
      currentVersion: item.currentVersion,
      newValue: item.newVersion,
      newVersion: item.newVersion,
      updateType: item.updateType,
      newMajor: 1,
      newMinor: 3,
      newPatch: 0,
      semanticCommits: "enabled",
      isRange: false,
      labels: [],
      addLabels: [],
      prBodyColumns: [],
      prBodyDefinitions: {},
      prBodyNotes: [],
    });
    const branch = generateBranchConfig([effective]);
    assert.equal(
      branch.commitMessage,
      `⬆️ (deps): update package-foo ( ${item.currentVersion} →${item.newVersion}) ${item.suffix}`,
      item.updateType,
    );
  }
});

test("runner does not inject a global UV_EXCLUDE_NEWER cutoff into child processes", () => {
  const runner = createRequire(import.meta.url)(
    join(root, ".github/renovate-config.js"),
  );
  GlobalConfig.set({ ...getConfig(), ...runner, localDir: root });
  // Native parseConfigs initializes this process-level environment store.
  setCustomEnv(runner.customEnvVariables ?? {});
  assert.equal(runner.customEnvVariables?.UV_EXCLUDE_NEWER, undefined);
  assert.equal(getChildEnv().UV_EXCLUDE_NEWER, undefined);
});

test("runner and validation use one digest-pinned image that Renovate can update", async () => {
  const images = [];
  for (const name of ["renovate", "validate"]) {
    const file = `.github/workflows/${name}.yaml`;
    const extracted = await extractPackageFile(read(file), file, {});
    const image = extracted.deps.find(
      (item) => item.packageName === "ghcr.io/renovatebot/renovate",
    );
    assert.ok(image, file);
    assert.match(image.currentDigest, /^sha256:[a-f0-9]{64}$/);
    images.push([image.currentValue, image.currentDigest]);
  }
  assert.deepEqual(images[0], images[1]);
  assert.match(
    read(".github/workflows/renovate.yaml"),
    /group: \$\{\{ github.workflow \}\}\n/,
  );
});
