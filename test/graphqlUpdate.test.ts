import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { update } from "../scripts/update-graphql.mjs";

test("upstream update retries preserve existing branch work", async t => {
  const registry = t.mock.method(childProcess, "execFileSync", () => '["17.0.4"]');
  syncBuiltinESMExports();
  t.after(() => { registry.mock.restore(); syncBuiltinESMExports(); });

  const file = (sha: string, upstreamVersion: string, revision = 0) => ({
    sha, content: Buffer.from(JSON.stringify({ upstreamVersion, revision })).toString("base64"),
  });
  const inherited = file("original-pointer", "17.0.2");
  const main = file("current-pointer", "17.0.3");
  const target = file("target-pointer", "17.0.4");
  const branch = "upstream/graphql-17-17.0.4";
  for (const [name, existing, outcome] of [
    ["branch created before main advanced", inherited, "write"],
    ["branch created from current main", main, "write"],
    ["pointer already prepared", target, "reuse"],
    ["manually edited revision", file("manual", "17.0.4", 1), "stop"],
  ] as const) {
    await t.test(name, async () => {
      const files = { main, ancestor: inherited, [branch]: existing };
      const write = t.mock.fn();
      const open = t.mock.fn();
      const github = {
        paginate: async () => [],
        rest: {
          git: {
            getRef: async () => ({ data: { object: { sha: "main" } } }),
            listMatchingRefs: async () => ({ data: [{ ref: `refs/heads/${branch}` }] }),
          },
          repos: {
            getContent: async ({ ref }: { ref: keyof typeof files }) => ({ data: files[ref] }),
            compareCommitsWithBasehead: async () => ({ data: { merge_base_commit: { sha: "ancestor" } } }),
            createOrUpdateFileContents: write,
          },
          pulls: { create: open },
        },
      };
      const run = update(github, { owner: "fixture", repo: "schedule" }, 17);
      if (outcome === "stop") await assert.rejects(run, /independent edits/);
      else await run;
      assert.equal(open.mock.callCount(), outcome === "stop" ? 0 : 1);
      assert.equal(write.mock.callCount(), outcome === "write" ? 1 : 0);
      if (outcome === "write") {
        const [request] = write.mock.calls[0].arguments;
        assert.equal(request.sha, existing.sha);
        assert.equal(request.path, "packages/graphql-17/release.json");
        assert.deepEqual(JSON.parse(Buffer.from(request.content, "base64").toString()), {
          upstreamVersion: "17.0.4", revision: 0,
        });
      }
    });
  }
});
