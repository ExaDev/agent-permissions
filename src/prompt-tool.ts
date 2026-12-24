/**
 * Permission-prompt handling: answer a host's "may this tool call run?" question from the policy.
 *
 * Claude Code's `--permission-prompt-tool <mcp tool>` (print mode only; interactive sessions never call it) sends each prompt to an MCP tool as `{ tool_name, input, tool_use_id }` and expects back a single text block whose text is JSON: `{ behavior: "allow", updatedInput? }` or `{ behavior: "deny", message }`. There is no third answer, so a call the policy only asks about is settled by an injected {@link AskHandler}, which the host owns, or denied when there is none.
 *
 * This module has no MCP dependency: `mcp.ts` serves it as a tool, and a library host can call {@link createPermissionPrompt} directly.
 */

import * as z from "zod";

import {
  type EvaluationContext,
  type Explanation,
  type PermissionPolicy,
} from "./evaluate.ts";
import { describeEvaluation, evaluateToolCall } from "./tool-call.ts";

export { toolSubjects } from "./tool-call.ts";

/** The arguments a permission-prompt tool is called with: the tool the agent wants to run, its input, and the id of that call. */
export const PermissionPromptRequest = z.object({
  tool_name: z.string(),
  input: z.record(z.string(), z.unknown()),
  tool_use_id: z.string().optional(),
});
export type PermissionPromptRequest = z.infer<typeof PermissionPromptRequest>;

/** The answer to a permission prompt. An allow echoes the input (or a changed one); a deny tells the agent why. */
export type PermissionPromptResult =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

/** A call the policy neither allows nor denies, handed to the host to settle. */
export interface AskRequest {
  request: PermissionPromptRequest;
  /** The string whose explanation decided the call (see `toolSubjects`). */
  subject: string;
  /** How the policy reached `ask`, rule by rule. */
  explanation: Explanation;
}

/**
 * Settles an `ask` decision. The host decides how: show a person the request, hold it until someone approves it elsewhere, or consult another policy. The signal aborts when the agent abandons the call.
 */
export type AskHandler = (
  ask: AskRequest,
  signal: AbortSignal,
) => Promise<PermissionPromptResult>;

export interface PermissionPromptOptions {
  /** Reads the policy for each prompt, so edits to the policy files apply to the next call. */
  loadPolicy: () => Promise<PermissionPolicy>;
  /** The project root: a file inside it is judged by its `./`-relative path as well as its absolute one. */
  root: string;
  /** Conditions on a field left out here are unknown: they never allow a call, and may still deny or ask. */
  context?: EvaluationContext;
  /** Settles `ask` decisions. Without it, a call the policy asks about is denied. */
  onAsk?: AskHandler;
}

/** Answers one permission prompt. */
export type PermissionPrompt = (
  request: PermissionPromptRequest,
  signal: AbortSignal,
) => Promise<PermissionPromptResult>;

/** Builds a {@link PermissionPrompt} that judges each call against the policy. */
export function createPermissionPrompt(
  options: PermissionPromptOptions,
): PermissionPrompt {
  const { loadPolicy, root, context = {}, onAsk } = options;
  return async (request, signal) => {
    const { tool_name: toolName, input } = request;
    const evaluation = evaluateToolCall(
      await loadPolicy(),
      { name: toolName, input },
      root,
      context,
    );
    const why = describeEvaluation(evaluation);
    if (evaluation.unreadable !== undefined) {
      return {
        behavior: "deny",
        message: `agent-perms cannot judge ${toolName}: ${why}.`,
      };
    }
    switch (evaluation.decision) {
      case "allow":
        return { behavior: "allow", updatedInput: input };
      case "deny":
        return {
          behavior: "deny",
          message: `agent-perms denied ${toolName}: ${why}.`,
        };
      case "ask":
        if (onAsk === undefined) {
          return {
            behavior: "deny",
            message: `agent-perms needs approval for ${toolName} and no approval handler is configured: ${why}.`,
          };
        }
        return onAsk(
          {
            request,
            subject: evaluation.subject,
            explanation: evaluation.explanation,
          },
          signal,
        );
    }
  };
}

/** A result as an MCP tool returns it: one text block holding the result as JSON. */
export function promptToolContent(result: PermissionPromptResult): {
  content: [{ type: "text"; text: string }];
} {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}
