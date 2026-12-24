# The pre-tool-call hook

`agent-perms hook` applies a policy to an interactive session of Claude Code, Codex or Antigravity: register it as the harness's pre-tool-call hook and it reads the call on stdin and answers it.

```bash
agent-perms hook --harness claude --policy ~/.agents/permissions.json
```

It prints a refusal when the policy denies the call, a request for approval when the policy asks, and nothing when the policy allows, which leaves the harness's own rules to decide. A hook can therefore only tighten. The refusal names the command, the rule and its file, and the rule's `reason`.

A policy for a hook should set `"defaultMode": "autonomous"`: under `standard`, every call no rule mentions is an `ask`.

## Which policy enforces

The files named with `--policy` (repeatable, outermost first), merged as [layers](api.md#ceiling-layers). Each must exist and be an absolute path, so a checked-out repository cannot change what is enforced. With `--project`, the policy files found from the call's working directory add their deny and ask rules and delegation limits. Their allow rules and default mode are ignored, so a project can only refuse more.

## Failing closed

A payload that cannot be read, a missing field a tool is judged by, and a policy file that is missing or invalid are each a refusal. The exit status is 0 with the refusal in the output. A hook that cannot start (no Node, wrong path) or that the harness times out is the harness's to handle, and each harness lets the call run unless told otherwise, so register the hook to refuse on failure where the harness or your hook runner offers that (Claude Code's `onFailure: "block"`).

## Per harness

| Harness     | deny                 | ask                                                         | Subagent calls                                    |
| ----------- | -------------------- | ----------------------------------------------------------- | ------------------------------------------------- |
| Claude Code | `permissionDecision` | `permissionDecision: "ask"`                                 | judged at `depth` 1, the least one can be         |
| Codex       | `permissionDecision` | refused, because Codex runs a call whose hook answers `ask` | not identified, so delegation limits do not apply |
| Antigravity | `decision: "deny"`   | `force_ask`, which a cached "always allow" does not skip    | not identified, so delegation limits do not apply |

Codex's `apply_patch` is judged as an `Edit` and a `Write` of every file the patch names. Antigravity's command, file and web tools are judged under the names a policy uses (`Bash`, `Read`, `Write`, `Edit`, `WebFetch`, `WebSearch`), and its MCP calls as `mcp__<server>__<tool>`; an eagerly loaded `mcp_<server>_<tool>` cannot be split unambiguously, so every split is tried. Claude Code's `Monitor` commands are judged as `Bash`. A deny or ask rule naming the harness's own tool (`apply_patch`, `run_command`, `Monitor`) applies too.

The hook sees only the calls the harness sends it: a `Read` rule does not cover a search tool that returns file contents, and Codex's hosted web search is not sent to hooks.
