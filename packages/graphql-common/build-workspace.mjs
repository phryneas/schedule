import { execFileSync } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packageVersion } from "./release.mjs";

const { positionals: [stage, major, ...extra] } = parseArgs({ allowPositionals: true });
if (extra.length || !["prepare", "build"].includes(stage) || !["16", "17"].includes(major)) {
  throw new Error("Usage: node packages/graphql-common/build-workspace.mjs <prepare|build> <16|17>");
}

const repository = fileURLToPath(new URL("../../", import.meta.url));
const workspace = join(repository, "packages", `graphql-${major}`);
const workDirectory = join(workspace, ".tmp");
const patched = join(workDirectory, "patched");
const transformed = join(workDirectory, "transformed");
const dist = join(workspace, "dist");
const schedule = JSON.parse(await readFile(join(repository, "packages/schedule/package.json"), "utf8"));
const releaseBuild = process.env.GRAPHQL_RELEASE_BUILD === "true";
const env = {
  ...process.env,
  GRAPHQL_WORK_DIR: workDirectory,
  SCHEDULE_PACKAGE: releaseBuild ? schedule.version : `file:${join(repository, "packages/schedule")}`,
};
const npm = (args, cwd) => execFileSync("npm", ["--prefix", cwd, ...args], {
  cwd, env, stdio: "inherit",
});
const run = (script, ...args) => execFileSync(process.execPath, [
  fileURLToPath(new URL(script, import.meta.url)), ...args,
], { cwd: repository, env, stdio: "inherit" });

const pointer = JSON.parse(await readFile(join(workspace, "release.json"), "utf8"));
const version = pointer.upstreamVersion;
const publishedVersion = packageVersion(major, pointer);
if (stage === "prepare") {
  console.log(`Preparing GraphQL ${version}`);
  await rm(workDirectory, { recursive: true, force: true });
  await rm(dist, { recursive: true, force: true });
  await mkdir(workDirectory, { recursive: true });
  run("clone.mjs", `v${version}`);
  run("patch.mjs");
  npm(["ci"], patched);
  run("transform.mjs");
  await rename(join(patched, "node_modules"), join(transformed, "node_modules"));
} else {
  if (releaseBuild) {
    const installed = join(transformed, "node_modules/@phryneas/schedule");
    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    if (!(await lstat(installed)).isDirectory() || manifest.version !== schedule.version) {
      throw new Error(`Expected an npm install of @phryneas/schedule@${schedule.version} for release tests`);
    }
  }
  npm(["run", "check"], transformed);
  npm(["run", "testonly"], transformed);
  npm(["run", "build:npm"], transformed);
  await rm(dist, { recursive: true, force: true });
  await rename(join(transformed, "npmDist"), dist);
  const { name } = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"));
  const upstream = JSON.parse(await readFile(join(dist, "package.json"), "utf8"));
  if (upstream.version !== version) throw new Error(`Expected GraphQL ${version}, built ${upstream.version}`);
  npm(["pkg", "set", `name=${name}`, `version=${publishedVersion}`,
    `dependencies.@phryneas/schedule=${schedule.version}`,
    "repository.url=git+https://github.com/phryneas/schedule.git", `repository.directory=packages/graphql-${major}`], dist);
  const summary = `Built ${name}@${publishedVersion} from GraphQL ${version}\n`;
  console.log(summary.trim());
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
