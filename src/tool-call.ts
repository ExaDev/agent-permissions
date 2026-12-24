/**
 * Judging a tool call as the model emitted it: a tool name and an input object.
 *
 * {@link evaluateToolCall} is the one mapping from such a call to the strings a policy's patterns match, used by the permission-prompt tool and the hook adapter, and by any host that reads calls from a model's response before the client runs them.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  compile,
  stepSource,
  type CompiledPolicy,
  type EvaluationContext,
  type Explanation,
  type PermissionDecision,
  type PermissionPolicy,
} from "./evaluate.ts";

/** A tool call as the model emitted it. */
export interface ToolCall {
  name: string;
  input: Readonly<Record<string, unknown>>;
  /** Further names the harness knows the tool by. A deny or ask rule for one of them applies; nothing is allowed by one. */
  restrictedAs?: readonly string[];
}

/** How a call was judged. */
export interface ToolCallEvaluation {
  decision: PermissionDecision;
  /** The name the call was judged under, which is `Bash` for a `Monitor` command. */
  toolName: string;
  /** The string whose explanation decided the call. */
  subject: string;
  explanation: Explanation;
  /** Whether a `hidden` deny rule matched, so the host should leave the tool out of its list. */
  hidden: boolean;
  /** Set when the input could not be read, which refuses the call: the field that was missing or not a string. */
  unreadable?: string;
}

/** The input field each built-in tool is judged by, and whether it holds a file path. */
const SUBJECT_FIELDS: Readonly<
  Record<string, { field: string; path: boolean }>
> = {
  bash: { field: "command", path: false },
  read: { field: "file_path", path: true },
  write: { field: "file_path", path: true },
  edit: { field: "file_path", path: true },
  multiedit: { field: "file_path", path: true },
  notebookedit: { field: "notebook_path", path: true },
  webfetch: { field: "url", path: false },
  websearch: { field: "query", path: false },
};

/**
 * The strings a tool call's rule patterns are matched against: the command for `Bash`, the URL for `WebFetch`, the query for `WebSearch`. A file tool's path is resolved against `root` and judged in both forms a policy may write it: absolute, and `./`-relative when it lies inside `root`. Any other tool is judged by its name alone, so its one subject is empty. `undefined` when the field a tool is judged by is missing or not a string.
 */
export function toolSubjects(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  root: string,
): readonly string[] | undefined {
  const spec = SUBJECT_FIELDS[toolName.toLowerCase()];
  if (spec === undefined) return [""];
  const value = input[spec.field];
  if (typeof value !== "string") return undefined;
  if (!spec.path) return [value];
  const absolute = resolve(root, value);
  const rel = relative(root, absolute);
  if (rel === "") return [absolute, "."];
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return [absolute];
  }
  // Policies write paths with forward slashes on every platform.
  return [absolute, `./${rel.split(sep).join("/")}`];
}

const STRICTNESS: Readonly<Record<PermissionDecision, number>> = {
  deny: 2,
  ask: 1,
  allow: 0,
};

/** Whether a rule, or an unreadable input, decided the evaluation, as opposed to the default mode. */
export function isRuled(evaluation: ToolCallEvaluation): boolean {
  return (
    evaluation.unreadable !== undefined ||
    evaluation.explanation.steps.some((step) => step.reason !== "default")
  );
}

/** Judge a call under one tool name. */
function judgeAs(
  compiled: CompiledPolicy,
  toolName: string,
  input: ToolCall["input"],
  root: string,
  context: EvaluationContext,
  as: string = toolName,
): ToolCallEvaluation {
  const subjects = toolSubjects(as, input, root);
  if (subjects === undefined) {
    const field = SUBJECT_FIELDS[as.toLowerCase()]?.field;
    return {
      decision: "deny",
      toolName,
      subject: "",
      explanation: { decision: "deny", steps: [], hidden: false },
      hidden: false,
      unreadable: `its input has no string "${String(field)}"`,
    };
  }

  const judged = subjects.map((subject) => ({
    subject,
    explanation: compiled.explain(toolName, subject, context),
  }));
  // A subject no rule matched falls to the default mode, which must not override a rule written for the other path form.
  const ruled = judged.filter(({ explanation }) =>
    explanation.steps.some((step) => step.reason !== "default"),
  );
  const { subject, explanation } = (ruled.length > 0 ? ruled : judged).reduce(
    (strictest, next) =>
      STRICTNESS[next.explanation.decision] >
      STRICTNESS[strictest.explanation.decision]
        ? next
        : strictest,
  );
  return {
    decision: explanation.decision,
    toolName,
    subject,
    explanation,
    hidden: explanation.hidden,
  };
}

/**
 * Judge a call and return the strictest decision any of its subjects reached. Every command of a `Bash` line is judged. An input that lacks the field its tool is judged by is refused, never allowed. A `Monitor` call that runs a command is judged as `Bash`; a rule naming `Monitor` restricts it too, and allows it where no `Bash` rule matched.
 *
 * Pass a compiled policy to judge many calls without compiling it again.
 */
export function evaluateToolCall(
  policy: PermissionPolicy | CompiledPolicy,
  call: ToolCall,
  root: string,
  context: EvaluationContext = {},
): ToolCallEvaluation {
  const compiled = "explain" in policy ? policy : compile(policy);
  const monitored =
    call.name.toLowerCase() === "monitor" &&
    typeof call.input.command === "string";
  let judged = judgeAs(
    compiled,
    monitored ? "Bash" : call.name,
    call.input,
    root,
    context,
  );
  const names = [
    ...(monitored ? [call.name] : []),
    ...(call.restrictedAs ?? []),
  ];
  for (const name of names) {
    // Under its own name, against what the tool it stands for is judged by.
    const as = monitored ? "Bash" : call.name;
    const other = judgeAs(compiled, name, call.input, root, context, as);
    if (!isRuled(other) || other.unreadable !== undefined) continue;
    const allows = monitored && name === call.name && !isRuled(judged);
    if (allows || STRICTNESS[other.decision] > STRICTNESS[judged.decision]) {
      judged = { ...other, hidden: judged.hidden || other.hidden };
    }
  }
  return judged;
}

/** Why a call was not allowed, for the model: each deciding command, the rule behind it and that rule's `reason`. */
export function describeEvaluation(evaluation: ToolCallEvaluation): string {
  const { unreadable, explanation, decision } = evaluation;
  if (unreadable !== undefined) return unreadable;
  return explanation.steps
    .filter((step) => step.decision === decision)
    .map((step) => {
      const why =
        step.rule?.reason === undefined ? "" : `: ${step.rule.reason}`;
      return `${step.command} (${stepSource(step)})${why}`;
    })
    .join("; ");
}
