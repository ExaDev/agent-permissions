/**
 * The pre-tool-call hook of Claude Code, Codex and Antigravity, answered from a permission policy.
 *
 * {@link runHook} reads the harness's hook payload and returns what the hook prints: a refusal or a request for approval with the reason, or nothing when the policy allows the call, which leaves the harness's own rules to decide. A hook can therefore only tighten. Anything that stops the call being judged (an unreadable payload, a policy file that is missing or invalid) is a refusal.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import * as z from "zod";

import { parseJson, validatePolicy } from "./agent-files.ts";
import {
  compile,
  type EvaluationContext,
  type PermissionPolicy,
} from "./evaluate.ts";
import {
  loadPolicyLayers,
  mergeLayerPolicies,
  type PolicyLayer,
} from "./loader.ts";
import {
  describeEvaluation,
  evaluateToolCall,
  type ToolCall,
  type ToolCallEvaluation,
} from "./tool-call.ts";

/** The harnesses whose hook payloads and answers are understood. */
export const HARNESSES = ["claude", "codex", "antigravity"] as const;
export type Harness = (typeof HARNESSES)[number];

export interface HookOptions {
  harness: Harness;
  /** The policy files that enforce, outermost first. They are read on every call and each must exist. */
  policyFiles: readonly string[];
  /** Also apply the policy files found from the call's working directory. They can only tighten. */
  project?: boolean;
  /** Who is making the calls, for `when.actor`. */
  actor?: string;
  /** The roles of that actor, for `when.role` and `roles`. */
  roles?: string[];
}

const ClaudeShapedPayload = z.object({
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()),
  cwd: z.string().min(1),
  agent_id: z.string().optional(),
});

const AntigravityPayload = z.object({
  toolCall: z.object({
    name: z.string(),
    args: z.record(z.string(), z.unknown()),
  }),
  cwd: z.string().optional(),
  workspacePaths: z.array(z.string()).optional(),
});

/** Antigravity's tools that do what a tool a policy names does: that tool's name, and the field to read in place of Antigravity's argument. */
const ANTIGRAVITY_TOOLS: Readonly<
  Record<string, { tool: string; field: string; argument: string }>
> = {
  run_command: { tool: "Bash", field: "command", argument: "CommandLine" },
  view_file: { tool: "Read", field: "file_path", argument: "AbsolutePath" },
  write_file: { tool: "Write", field: "file_path", argument: "Path" },
  edit_file: { tool: "Edit", field: "file_path", argument: "Path" },
  write_to_file: { tool: "Write", field: "file_path", argument: "TargetFile" },
  replace_file_content: {
    tool: "Edit",
    field: "file_path",
    argument: "TargetFile",
  },
  multi_replace_file_content: {
    tool: "Edit",
    field: "file_path",
    argument: "TargetFile",
  },
  read_url_content: { tool: "WebFetch", field: "url", argument: "Url" },
  search_web: { tool: "WebSearch", field: "query", argument: "query" },
};

/** The calls one hook payload stands for, and where they run. */
interface PayloadCalls {
  calls: ToolCall[];
  cwd: string;
  depth?: number;
}

const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

/** The writes a Codex `apply_patch` call makes: each file it names, judged both as `Edit` and as `Write`. */
function patchCalls(input: Readonly<Record<string, unknown>>): ToolCall[] {
  const patch = input.command;
  const files =
    typeof patch === "string"
      ? [...patch.matchAll(PATCH_FILE)].map((match) => match[1]?.trim())
      : [];
  if (files.length === 0) {
    throw new Error("the apply_patch call names no file");
  }
  return files.flatMap((file) =>
    ["Edit", "Write"].map((name) => ({ name, input: { file_path: file } })),
  );
}

function readPayload(harness: Harness, raw: unknown): PayloadCalls {
  if (harness === "antigravity") {
    const { toolCall, cwd, workspacePaths } = AntigravityPayload.parse(raw);
    const root = cwd === undefined || cwd === "" ? workspacePaths?.[0] : cwd;
    if (root === undefined) {
      throw new Error("the payload names no working directory");
    }
    const known = ANTIGRAVITY_TOOLS[toolCall.name];
    return {
      cwd: root,
      calls: [
        known === undefined
          ? { name: toolCall.name, input: toolCall.args }
          : {
              name: known.tool,
              input: { [known.field]: toolCall.args[known.argument] },
            },
      ],
    };
  }

  const payload = ClaudeShapedPayload.parse(raw);
  const calls =
    harness === "codex" && payload.tool_name === "apply_patch"
      ? patchCalls(payload.tool_input)
      : [{ name: payload.tool_name, input: payload.tool_input }];
  // Claude Code names the subagent a call comes from but not how deep it is nested, so a subagent's call is judged at depth 1, the least it can be. Codex says neither.
  return {
    calls,
    cwd: payload.cwd,
    ...(harness === "claude"
      ? { depth: payload.agent_id === undefined ? 0 : 1 }
      : {}),
  };
}

/** The policy in force for a call made from `cwd`. */
async function hookPolicy(
  options: HookOptions,
  cwd: string,
): Promise<PermissionPolicy> {
  if (options.policyFiles.length === 0) {
    throw new Error("no policy file was given");
  }
  const files = options.policyFiles.map((file) => resolve(cwd, file));
  const layers: PolicyLayer[] = [];
  for (const source of files) {
    const parsed = parseJson(await readFile(source, "utf-8"), source);
    if (!parsed.ok) throw new Error(parsed.error);
    const policy = validatePolicy(parsed.value);
    if (!policy.ok) throw new Error(`${source} is not a valid policy`);
    // A ceiling keeps the layers after it from loosening the default mode, or widening what it allows.
    layers.push({ source, policy: policy.value, ceiling: true });
  }
  if (options.project === true) {
    const project = await loadPolicyLayers({ cwd });
    layers.push(...project.filter((layer) => !files.includes(layer.source)));
  }
  return mergeLayerPolicies(layers);
}

/** What `git` prints for `args` in `cwd`, or `undefined` when it has nothing to say. */
async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("git", ["-C", cwd, ...args]);
    const value = stdout.trim();
    return value === "" ? undefined : value;
  } catch {
    // Outside a repository, or with no branch or origin, the field is unknown, which restricts.
    return undefined;
  }
}

async function hookContext(
  options: HookOptions,
  policy: PermissionPolicy,
  { cwd, depth }: PayloadCalls,
): Promise<EvaluationContext> {
  // Git is asked only when a rule could read the answer, as every call pays for it.
  const conditional = policy.rules?.some((rule) => rule.when !== undefined);
  const branch =
    conditional === true
      ? await git(cwd, ["symbolic-ref", "--short", "HEAD"])
      : undefined;
  const remote =
    conditional === true
      ? await git(cwd, ["remote", "get-url", "origin"])
      : undefined;
  return {
    cwd,
    env: process.env,
    ...(depth === undefined ? {} : { depth }),
    ...(branch === undefined ? {} : { branch }),
    ...(remote === undefined ? {} : { remote }),
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.roles === undefined ? {} : { roles: options.roles }),
  };
}

const STRICTNESS = { deny: 2, ask: 1, allow: 0 } as const;

/** The strictest of the evaluations a rule decided, or of all of them when no rule matched any. */
function strictestOf(
  evaluations: readonly ToolCallEvaluation[],
): ToolCallEvaluation {
  const ruled = evaluations.filter(
    (evaluation) =>
      evaluation.unreadable !== undefined ||
      evaluation.explanation.steps.some((step) => step.reason !== "default"),
  );
  return (ruled.length > 0 ? ruled : evaluations).reduce((strictest, next) =>
    STRICTNESS[next.decision] > STRICTNESS[strictest.decision]
      ? next
      : strictest,
  );
}

/** The hook's answer in the harness's own shape. */
function answer(
  harness: Harness,
  decision: "deny" | "ask",
  message: string,
): string {
  if (harness === "antigravity") {
    // `ask` is skipped for a call the user once chose to always allow; `force_ask` is not.
    return JSON.stringify({
      decision: decision === "ask" ? "force_ask" : "deny",
      reason: message,
    });
  }
  // Codex runs a call whose hook answers `ask`, so a call to approve is refused there.
  const refuseAsk = harness === "codex" && decision === "ask";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: refuseAsk ? "deny" : decision,
      permissionDecisionReason: refuseAsk
        ? `${message} This needs approval, which a Codex hook cannot ask for.`
        : message,
    },
  });
}

/** The refusal printed when a call cannot be judged. */
export function hookRefusal(harness: Harness, problem: string): string {
  return answer(
    harness,
    "deny",
    `agent-perms could not judge this call, so it is refused: ${problem}`,
  );
}

/** Answers one hook payload: the JSON the hook prints, or an empty string for no decision. It does not throw. */
export async function runHook(
  payload: string,
  options: HookOptions,
): Promise<string> {
  try {
    const parsed = parseJson(payload, "the hook payload");
    if (!parsed.ok) return hookRefusal(options.harness, parsed.error);
    const request = readPayload(options.harness, parsed.value);
    const policy = await hookPolicy(options, request.cwd);
    const context = await hookContext(options, policy, request);
    const compiled = compile(policy);
    const worst = strictestOf(
      request.calls.map((call) =>
        evaluateToolCall(compiled, call, request.cwd, context),
      ),
    );
    if (worst.decision === "allow") return "";
    const verb = worst.decision === "deny" ? "denied" : "asks about";
    return answer(
      options.harness,
      worst.decision,
      `agent-perms ${verb} ${worst.toolName}: ${describeEvaluation(worst)}`,
    );
  } catch (error) {
    return hookRefusal(
      options.harness,
      error instanceof Error ? error.message : String(error),
    );
  }
}
