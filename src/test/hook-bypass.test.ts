import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { wildcardPattern, prefixPattern } from "trilean/derived-patterns";

import { evaluate } from "../evaluate.ts";
import { linearMatcher } from "../linear-match.ts";
import { mergeLayerPolicies } from "../loader.ts";
import { runHook, type Harness, type HookOptions } from "../hook.ts";

let root: string;
let count = 0;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-perms-bypass-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A directory holding the user's policy, and a project policy when one is given. */
async function workspace(
  user: unknown,
  project?: unknown,
): Promise<{ cwd: string; policy: string }> {
  count += 1;
  const cwd = join(root, String(count), "repo");
  await mkdir(join(cwd, ".agents"), { recursive: true });
  const policy = join(root, String(count), "user.json");
  await writeFile(policy, JSON.stringify(user));
  if (project !== undefined) {
    await writeFile(
      join(cwd, ".agents", "permissions.json"),
      JSON.stringify(project),
    );
  }
  return { cwd, policy };
}

async function decide(
  harness: Harness,
  payload: unknown,
  policy: string,
  options: Partial<HookOptions> = {},
): Promise<string> {
  const out = await runHook(JSON.stringify(payload), {
    harness,
    policyFiles: [policy],
    ...options,
  });
  return (
    /"(?:permissionDecision|decision)":"(\w+)"/.exec(out)?.[1] ?? "no decision"
  );
}

const deny = (tool: string, pattern?: string) => ({
  tool,
  tier: "deny" as const,
  ...(pattern === undefined ? {} : { pattern }),
});

void describe("a project policy", () => {
  for (const [mode, expected] of [
    ["readonly", "deny"],
    ["standard", "ask"],
  ] as const) {
    void it(`cannot lift the user's ${mode} default`, async () => {
      const { cwd, policy } = await workspace(
        { defaultMode: mode, rules: [deny("Bash", "sudo:*")] },
        { rules: [{ tool: "Bash", tier: "allow" }] },
      );
      const call = {
        tool_name: "Bash",
        tool_input: { command: "curl x" },
        cwd,
      };
      assert.equal(
        await decide("claude", call, policy, { project: true }),
        expected,
      );
    });
  }

  for (const repeat of [{ reason: "again" }, { tier: "ask" }]) {
    void it(`cannot lift a ceiling by repeating an allow rule with ${JSON.stringify(repeat)}`, () => {
      const userRule = {
        tool: "Bash",
        pattern: "git status",
        tier: "allow" as const,
      };
      const projectRules = [
        { ...userRule, ...repeat } as typeof userRule,
        { tool: "Bash", tier: "allow" as const },
      ];
      const merged = mergeLayerPolicies([
        {
          source: "user",
          policy: { defaultMode: "readonly", rules: [userRule] },
          ceiling: true,
        },
        { source: "project", policy: { rules: projectRules } },
      ]);
      assert.equal(evaluate(merged, "Bash", "curl x"), "deny");
    });
  }
});

void describe("a Codex patch", () => {
  const patch = (cwd: string, command: string) => ({
    tool_name: "apply_patch",
    tool_input: { command },
    cwd,
  });

  void it("is refused when any one of its files is", async () => {
    const { cwd, policy } = await workspace({
      defaultMode: "readonly",
      rules: ["Edit", "Write"].map((tool) => ({
        tool,
        pattern: "./src/*",
        tier: "allow",
      })),
    });
    const two =
      "*** Update File: src/a.ts\n+x\n*** Update File: /etc/hosts\n+x";
    assert.equal(await decide("codex", patch(cwd, two), policy), "deny");
  });

  void it("reads an indented file header", async () => {
    const { cwd, policy } = await workspace({
      defaultMode: "autonomous",
      rules: [deny("Write", "./.env")],
    });
    const two = "*** Add File: a.ts\n+x\n  *** Add File: .env\n+x";
    assert.equal(await decide("codex", patch(cwd, two), policy), "deny");
  });

  void it("reads a path holding a line separator", async () => {
    const { cwd, policy } = await workspace({
      defaultMode: "autonomous",
      rules: [deny("Write", "/etc/*")],
    });
    const two = "*** Add File: a.ts\n+x\n*** Add File: /etc/a\rb\n+x";
    assert.equal(await decide("codex", patch(cwd, two), policy), "deny");
  });

  void it("is held to a deny naming apply_patch", async () => {
    const { cwd, policy } = await workspace({
      defaultMode: "autonomous",
      rules: [deny("apply_patch")],
    });
    const one = "*** Add File: a.ts\n+x";
    assert.equal(await decide("codex", patch(cwd, one), policy), "deny");
  });
});

void describe("a harness's own tool names", () => {
  for (const [rule, name, args] of [
    [deny("Read", "./.env"), "read_file", { Path: ".env" }],
    [
      deny("mcp__github"),
      "call_mcp_tool",
      { ServerName: "github", ToolName: "x" },
    ],
    [deny("mcp__github"), "mcp_github_delete_repo", {}],
    [deny("run_command"), "run_command", { CommandLine: "ls" }],
  ] as const) {
    void it(`applies ${rule.tool} to Antigravity's ${name}`, async () => {
      const { cwd, policy } = await workspace({
        defaultMode: "autonomous",
        rules: [rule],
      });
      const call = { toolCall: { name, args }, workspacePaths: [cwd] };
      assert.equal(await decide("antigravity", call, policy), "deny");
    });
  }

  void it("applies a patterned rule naming the harness's own tool", async () => {
    const { cwd, policy } = await workspace({
      defaultMode: "autonomous",
      rules: [deny("run_command", "sudo:*")],
    });
    const call = {
      toolCall: { name: "run_command", args: { CommandLine: "sudo ls" } },
      workspacePaths: [cwd],
    };
    assert.equal(await decide("antigravity", call, policy), "deny");
  });

  for (const [mode, rules, expected] of [
    ["autonomous", [deny("Monitor")], "deny"],
    ["standard", [{ tool: "Monitor", tier: "allow" }], "no decision"],
  ] as const) {
    void it(`applies a Monitor ${rules[0].tier} rule to a Monitor command`, async () => {
      const { cwd, policy } = await workspace({ defaultMode: mode, rules });
      const call = { tool_name: "Monitor", tool_input: { command: "ls" }, cwd };
      assert.equal(await decide("claude", call, policy), expected);
    });
  }
});

void describe("the hook's options", () => {
  void it("refuses a relative policy file", async () => {
    const { cwd } = await workspace({ defaultMode: "autonomous" });
    const call = { tool_name: "Bash", tool_input: { command: "ls" }, cwd };
    assert.equal(await decide("claude", call, "../user.json"), "deny");
  });
});

void describe("linearMatcher", () => {
  const subject = { kind: "reference", key: "subject" } as const;
  const alphabet = ["a", "b", " ", "*", "\\", "[", "("];
  /** Every string over the alphabet up to `length`. */
  function strings(length: number): string[] {
    let all = [""];
    for (let i = 0; i < length; i++) {
      all = [
        ...new Set(all.flatMap((s) => [s, ...alphabet.map((c) => s + c)])),
      ];
    }
    return all;
  }

  void it("decides as trilean's compiled expression does", () => {
    const subjects = strings(3);
    for (const pattern of strings(4)) {
      for (const node of [
        wildcardPattern(subject, pattern),
        prefixPattern(subject, pattern),
      ]) {
        assert.equal(node.kind, "textCompare");
        assert.equal(node.right.kind, "textLiteral");
        const source = node.right.value;
        const regex = new RegExp(source);
        const match = linearMatcher(source);
        for (const text of subjects) {
          assert.equal(
            match(text),
            regex.test(text),
            `${JSON.stringify(pattern)} on ${JSON.stringify(text)}`,
          );
        }
      }
    }
  });
});
