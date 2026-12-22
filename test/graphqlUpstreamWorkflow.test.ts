import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("upstream checks can create update PRs without a custom token", async () => {
  const workflow = await readFile(".github/workflows/graphql-upstream.yml", "utf8");
  assert.match(workflow, /permissions:\n  contents: write\n  pull-requests: write\n/);
  assert.match(workflow, /matrix:\n        major: \[16, 17\]/);
  assert.match(workflow, /github-token: \$\{\{ secrets\.GRAPHQL_UPDATE_TOKEN \|\| github\.token \}\}/);
});
