import assert from "node:assert/strict";
import test from "node:test";
import { packageVersion } from "../packages/graphql-common/release.mjs";

test("GraphQL patch revisions stay in their upstream release's 100 slots", () => {
  const version = (upstreamVersion: string, revision: number) =>
    packageVersion(17, { upstreamVersion, revision });
  assert.equal(version("17.0.0", 0), "17.0.0");
  assert.equal(version("17.0.3", 99), "17.0.399");
  assert.equal(version("17.0.4", 0), "17.0.400");
  for (const revision of [-1, 0.5, 100]) assert.throws(() => version("17.0.3", revision));
  for (const upstream of ["16.0.3", "17.0.3-beta.1", "17.0.3+build", "v17.0.3"]) {
    assert.throws(() => version(upstream, 0));
  }
});
