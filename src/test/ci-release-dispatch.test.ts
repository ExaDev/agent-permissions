import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { z } from "zod";

// A merge made with the workflow token starts no `push` run, so the only way such a commit is ever released is a `workflow_dispatch` of ci.yml that reaches the release job.
const WORKFLOWS = join(import.meta.dirname, "..", "..", ".github", "workflows");

const Workflow = z.looseObject({
  on: z.record(z.string(), z.unknown()),
  jobs: z.record(z.string(), z.looseObject({ if: z.string().optional() })),
});

const read = (file: string): string =>
  readFileSync(join(WORKFLOWS, file), "utf-8");

const load = (file: string): z.infer<typeof Workflow> =>
  Workflow.parse(parse(read(file)));

void describe("releasing a bot-merged commit", () => {
  const targets = readdirSync(WORKFLOWS).flatMap((file) =>
    Array.from(read(file).matchAll(/gh workflow run ([\w.-]+)/gu), (match) =>
      String(match[1]),
    ),
  );

  void it("dispatches only workflows that accept a dispatch", () => {
    assert.ok(targets.includes("ci.yml"), "a bot merge dispatches ci.yml");
    for (const target of targets) {
      assert.ok(
        Object.hasOwn(load(target).on, "workflow_dispatch"),
        `${target} has no workflow_dispatch trigger`,
      );
    }
  });

  void it("runs the release job on a dispatch of main", () => {
    assert.equal(
      load("ci.yml").jobs.release?.if,
      "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
    );
  });
});
