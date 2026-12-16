import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { packageVersion } from "../packages/graphql-common/release.mjs";
import semver from "semver";

const [major, base] = process.argv.slice(2);
const path = `packages/graphql-${major}/release.json`;
const current = JSON.parse(readFileSync(path, "utf8"));
const version = packageVersion(major, current);
if (execFileSync("git", ["ls-tree", "--name-only", base, "--", path], { encoding: "utf8" }).trim()) {
  const previous = JSON.parse(execFileSync("git", ["show", `${base}:${path}`], { encoding: "utf8" }));
  if (current.upstreamVersion !== previous.upstreamVersion || current.revision !== previous.revision) {
    if (!semver.gt(version, packageVersion(major, previous)) ||
        current.revision !== (current.upstreamVersion === previous.upstreamVersion ? previous.revision + 1 : 0)) {
      throw new Error("Advance to a newer upstream with revision 0, or increment the current revision by one");
    }
  }
}
console.log(`GraphQL ${current.upstreamVersion}, revision ${current.revision}: ${version}`);
