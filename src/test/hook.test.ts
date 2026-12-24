import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { runHook, type Harness, type HookOptions } from "../hook.ts";
import { evaluateToolCall } from "../tool-call.ts";

const POLICY = {
  defaultMode: "autonomous",
  rules: [
    {
      tool: "Bash",
      pattern: "git add -A*",
      tier: "deny",
      reason: "Stage files by name.",
    },
    { tool: "Bash", pattern: "git push:*", tier: "ask" },
    { tool: "Write", pattern: "./.env", tier: "deny" },
  ],
  delegation: { nonDelegable: ["Bash(sudo:*)"] },
};

let dir: string;
let policyFile: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-perms-hook-"));
  policyFile = join(dir, "policy.json");
  await writeFile(policyFile, JSON.stringify(POLICY));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function answer(
  harness: Harness,
  payload: unknown,
  options: Partial<HookOptions> = {},
): Promise<unknown> {
  const out = await runHook(JSON.stringify(payload), {
    harness,
    policyFiles: [policyFile],
    ...options,
  });
  return out === "" ? undefined : JSON.parse(out);
}

function claude(
  tool_name: string,
  tool_input: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { tool_name, tool_input, cwd: dir, ...extra };
}

function bash(command: string): Record<string, unknown> {
  return claude("Bash", { command });
}

function agy(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return { toolCall: { name, args }, workspacePaths: [dir] };
}

function decisionOf(out: unknown): string | undefined {
  if (out === undefined) return undefined;
  return /"(?:permissionDecision|decision)":"(\w+)"/.exec(
    JSON.stringify(out),
  )?.[1];
}

void describe("the hook", () => {
  void it("says nothing about a call the policy allows", async () => {
    assert.equal(await answer("claude", bash("git status")), undefined);
    assert.equal(
      await answer("claude", bash("cat <<'EOF'\ngit add -A\nEOF")),
      undefined,
    );
    assert.equal(
      await answer("claude", bash('git commit -m "git add -A"')),
      undefined,
    );
  });

  void it("refuses with the rule's reason", async () => {
    const out = await answer("claude", bash("git add -A"));
    assert.equal(decisionOf(out), "deny");
    assert.match(JSON.stringify(out), /Stage files by name\./);
  });

  void it("asks, refuses where the harness cannot ask, and forces a prompt", async () => {
    const push = "git push origin main";
    assert.equal(decisionOf(await answer("claude", bash(push))), "ask");
    assert.equal(decisionOf(await answer("codex", bash(push))), "deny");
    assert.equal(
      decisionOf(
        await answer("antigravity", agy("run_command", { CommandLine: push })),
      ),
      "force_ask",
    );
  });

  void it("judges a Monitor command as Bash", async () => {
    const out = await answer(
      "claude",
      claude("Monitor", { command: "git add -A" }),
    );
    assert.equal(decisionOf(out), "deny");
  });

  void it("applies delegation limits to a subagent's call", async () => {
    const call = claude("Bash", { command: "sudo ls" });
    assert.equal(await answer("claude", call), undefined);
    assert.equal(
      decisionOf(await answer("claude", { ...call, agent_id: "a1" })),
      "deny",
    );
  });

  void it("judges every file an apply_patch call names", async () => {
    const patch = (file: string): Record<string, unknown> =>
      claude("apply_patch", {
        command: `*** Begin Patch\n*** Update File: a.ts\n*** Add File: ${file}\n+x\n*** End Patch`,
      });
    assert.equal(await answer("codex", patch("b.ts")), undefined);
    assert.equal(decisionOf(await answer("codex", patch(".env"))), "deny");
  });

  void it("maps Antigravity's tools", async () => {
    const out = await answer(
      "antigravity",
      agy("write_file", { Path: ".env", Content: "x" }),
    );
    assert.equal(decisionOf(out), "deny");
    assert.equal(
      await answer("antigravity", agy("list_dir", { DirectoryPath: dir })),
      undefined,
    );
  });

  void it("refuses what it cannot read", async () => {
    for (const payload of [
      {},
      claude("Bash", {}),
      { tool_name: "Bash", tool_input: { command: "ls" } },
    ]) {
      assert.equal(decisionOf(await answer("claude", payload)), "deny");
    }
    const raw = await runHook("not json", {
      harness: "claude",
      policyFiles: [policyFile],
    });
    assert.equal(decisionOf(JSON.parse(raw)), "deny");
  });

  void it("refuses when the policy cannot be used", async () => {
    for (const policyFiles of [[], [join(dir, "missing.json")]]) {
      const out = await answer("claude", bash("ls"), { policyFiles });
      assert.equal(decisionOf(out), "deny");
    }
  });

  void it("lets a project tighten and never loosen", async () => {
    const root = join(dir, "project");
    await mkdir(join(root, ".agents"), { recursive: true });
    await writeFile(
      join(root, ".agents", "permissions.json"),
      JSON.stringify({
        up: 0,
        defaultMode: "autonomous",
        rules: [
          { tool: "Bash", pattern: "git add -A*", tier: "allow" },
          { tool: "Bash", pattern: "make:*", tier: "deny" },
        ],
      }),
    );
    const at = (command: string): Record<string, unknown> => ({
      ...bash(command),
      cwd: root,
    });
    assert.equal(await answer("claude", at("make all")), undefined);
    const project = { project: true };
    assert.equal(
      decisionOf(await answer("claude", at("make all"), project)),
      "deny",
    );
    assert.equal(
      decisionOf(await answer("claude", at("git add -A"), project)),
      "deny",
    );
  });
});

void describe("evaluateToolCall", () => {
  const policy = {
    defaultMode: "autonomous" as const,
    rules: [{ tool: "Read", pattern: "/etc/**", tier: "deny" as const }],
  };

  void it("judges a file outside the root by its absolute path", () => {
    const { decision } = evaluateToolCall(
      policy,
      { name: "Read", input: { file_path: "/etc/hosts" } },
      "/work",
    );
    assert.equal(decision, "deny");
  });

  void it("refuses an input without the field its tool is judged by", () => {
    const result = evaluateToolCall(
      policy,
      { name: "Read", input: {} },
      "/work",
    );
    assert.equal(result.decision, "deny");
    assert.match(result.unreadable ?? "", /file_path/);
  });
});
