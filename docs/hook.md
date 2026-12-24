# The pre-tool-call hook

`agent-perms hook` applies a policy to an interactive session of Claude Code, Codex or Antigravity: register it as the harness's pre-tool-call hook and it reads the call on stdin and answers it.

```bash
agent-perms hook --harness claude --policy ~/.agents/permissions.json
```

It prints a refusal when the policy denies the call, a request for approval when the policy asks, and nothing when the policy allows, which leaves the harness's own rules to decide. A hook can therefore only tighten. The refusal names the command, the rule and its file, and the rule's `reason`.

A policy for a hook should set `"defaultMode": "autonomous"`: under `standard`, every call no rule mentions is an `ask`.

## Which policy enforces

Only the files named with `--policy` (repeatable, outermost first), so a checked-out repository cannot change what is enforced. Each must exist. With `--project`, the policy files found from the call's working directory are applied beneath them as for [layering](api.md#ceiling-layers), with every named file a ceiling: a project can add denies and asks and tighten the default mode, and cannot lift any of them.

## Failing closed

A payload that cannot be read, a missing field a tool is judged by, and a policy file that is missing or invalid are each a refusal. The exit status is 0 with the refusal in the output. A hook that cannot start at all (no Node, wrong path) is the harness's failure to handle, and each harness lets the call run unless told otherwise.

## Per harness

| Harness     | deny                 | ask                                                         | Subagent calls                                    |
| ----------- | -------------------- | ----------------------------------------------------------- | ------------------------------------------------- |
| Claude Code | `permissionDecision` | `permissionDecision: "ask"`                                 | judged at `depth` 1, the least one can be         |
| Codex       | `permissionDecision` | refused, because Codex runs a call whose hook answers `ask` | not identified, so delegation limits do not apply |
| Antigravity | `decision: "deny"`   | `force_ask`, which a cached "always allow" does not skip    | not identified, so delegation limits do not apply |

Codex's `apply_patch` is judged as an `Edit` and a `Write` of every file the patch names. Antigravity's command, file and web tools are judged under the names a policy uses (`Bash`, `Read`, `Write`, `Edit`, `WebFetch`, `WebSearch`); its other tools, like MCP tools, are judged by name. Claude Code's `Monitor` commands are judged as `Bash`.

The hook sees only the calls the harness sends it: a `Read` rule does not cover a search tool that returns file contents, and Codex's hosted web search is not sent to hooks.
