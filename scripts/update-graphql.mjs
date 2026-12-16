import { execFileSync } from "node:child_process";
import semver from "semver";
import { packageVersion } from "../packages/graphql-common/release.mjs";

export async function update(github, repo, major) {
  const { repos, pulls, git } = github.rest;
  const base = "main";
  const path = `packages/graphql-${major}/release.json`;
  const { data: ref } = await git.getRef({ ...repo, ref: `heads/${base}` });
  const { data: file } = await repos.getContent({ ...repo, ref: ref.object.sha, path });
  const current = JSON.parse(Buffer.from(file.content, "base64"));
  packageVersion(major, current);
  const versions = JSON.parse(execFileSync("npm", ["view", "graphql", "versions", "--json"], { encoding: "utf8" }));
  const upstreamVersion = semver.maxSatisfying(versions, String(major));
  if (!upstreamVersion) throw new Error(`No stable GraphQL ${major} release found`);
  if (!semver.gt(upstreamVersion, current.upstreamVersion)) return;
  const pointer = { upstreamVersion, revision: 0 };
  const title = `Update scheduled GraphQL ${major} to upstream ${upstreamVersion}`;
  const branch = `upstream/graphql-${major}-${upstreamVersion}`;
  // Keep the open lane PR and any conflict repairs intact until it is resolved.
  const open = await github.paginate(pulls.list, { ...repo, base, state: "open", per_page: 100 });
  if (open.some(pr => pr.head.repo?.full_name === `${repo.owner}/${repo.repo}` &&
    pr.head.ref.startsWith(`upstream/graphql-${major}-`))) return;
  const refs = await git.listMatchingRefs({ ...repo, ref: `heads/${branch}` });
  if (!refs.data.some(ref => ref.ref === `refs/heads/${branch}`)) {
    await git.createRef({ ...repo, ref: `refs/heads/${branch}`, sha: ref.object.sha });
  }
  const { data: existing } = await repos.getContent({ ...repo, ref: branch, path });
  const branchPointer = JSON.parse(Buffer.from(existing.content, "base64"));
  if (branchPointer.upstreamVersion !== upstreamVersion || branchPointer.revision !== 0) {
    // Main may have advanced since a previous run created this branch.
    // Only replace an inherited pointer; other files can contain manual repairs.
    if (existing.sha !== file.sha) {
      const { data: comparison } = await repos.compareCommitsWithBasehead({
        ...repo, basehead: `${ref.object.sha}...${branch}`,
      });
      const { data: inherited } = await repos.getContent({ ...repo, ref: comparison.merge_base_commit.sha, path });
      if (existing.sha !== inherited.sha) {
        throw new Error(`The pointer in ${branch} has independent edits. Review ${path} before retrying.`);
      }
    }
    await repos.createOrUpdateFileContents({ ...repo, path, branch, sha: existing.sha, message: title,
      content: Buffer.from(JSON.stringify(pointer, null, 2) + "\n").toString("base64") });
  }
  await pulls.create({ ...repo, base, head: branch, title,
    body: `Build and test GraphQL ${upstreamVersion} with the lane patches. Merging stages version ${packageVersion(major, pointer)} on npm.` });
}
