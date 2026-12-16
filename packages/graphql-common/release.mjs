import semver from "semver";

export function packageVersion(major, { upstreamVersion, revision }) {
  const parsed = semver.parse(upstreamVersion);
  if (!parsed || parsed.version !== upstreamVersion || parsed.prerelease.length || parsed.major !== Number(major)) {
    throw new Error(`Expected a stable GraphQL ${major} version, got ${upstreamVersion}`);
  }
  if (!Number.isInteger(revision) || revision < 0 || revision > 99) {
    throw new Error("GraphQL patch revision must be an integer from 0 to 99");
  }
  const patch = parsed.patch * 100 + revision;
  if (!Number.isSafeInteger(patch)) throw new Error("Encoded patch exceeds the safe integer range");
  return `${parsed.major}.${parsed.minor}.${patch}`;
}
