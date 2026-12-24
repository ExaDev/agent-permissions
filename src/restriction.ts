/**
 * The commands a shell line holds, read loosely, for rules that restrict.
 *
 * {@link splitShellCommand} refuses a line it cannot model, and keeps each command as written, so a `deny` written as `git add -A*` would miss `git add -A` inside a heredoc-bearing line or a loop, `FOO=1 git add -A` and `git -C dir add -A`. This reading has the opposite bias: it never refuses, strips what does not change which command runs, and may report text that is not run. Its result must therefore only ever be matched against `deny` and `ask` rules, never `allow`.
 */

/** Words that may stand before the command a simple command runs. */
const LEADING_WORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "{",
  "!",
  "time",
  "command",
  "builtin",
  "env",
]);

/** Git's global options that take the next word as their value. */
const GIT_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * Each command of `line` in its plain form: quotes removed, leading keywords and variable assignments dropped, and git's global options dropped. Commands inside substitutions and `sh -c` scripts are included; heredoc bodies and comments are not.
 */
export function restrictionCommands(line: string): string[] {
  const commands: string[] = [];
  for (const words of simpleCommands(line)) {
    let start = 0;
    while (start < words.length) {
      const word = words[start] ?? "";
      if (!LEADING_WORDS.has(word) && !ASSIGNMENT.test(word)) break;
      start += 1;
    }
    const rest = words.slice(start);
    const program = rest[0];
    if (program === undefined) continue;

    if (SHELLS.has(program.slice(program.lastIndexOf("/") + 1))) {
      const flag = rest.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
      const script = flag === -1 ? undefined : rest[flag + 1];
      if (script !== undefined) {
        commands.push(...restrictionCommands(script));
      }
    }

    if (program === "git") {
      let index = 1;
      while (rest[index]?.startsWith("-") === true) {
        index += GIT_OPTIONS_WITH_VALUE.has(rest[index] ?? "") ? 2 : 1;
      }
      commands.push(["git", ...rest.slice(index)].join(" "));
    } else {
      commands.push(rest.join(" "));
    }
  }
  return commands;
}

/** Split a line into simple commands, each a list of words with quoting removed. */
function simpleCommands(text: string): string[][] {
  const commands: string[][] = [];
  scan(text, 0, "", commands);
  return commands;
}

/**
 * Read commands from `from` until the unmatched `closer` (`)` or a backtick), or the end of the text, adding each to `commands`. Returns the index after the closer. A substitution is read by the same scanner, so quotes and heredocs inside it cannot unbalance the line around it.
 */
function scan(
  text: string,
  from: number,
  closer: "" | ")" | "`",
  commands: string[][],
): number {
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let words: string[] = [];
  let word: string | undefined;
  let depth = 0;
  let i = from;

  const add = (part: string): void => {
    word = (word ?? "") + part;
  };
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  /** Read the substitution opening at `i`, if one does. */
  const substitution = (): boolean => {
    if (text.startsWith("$(", i) && !text.startsWith("$((", i)) {
      i = scan(text, i + 2, ")", commands);
    } else if (text.charAt(i) === "`" && closer !== "`") {
      i = scan(text, i + 1, "`", commands);
    } else {
      return false;
    }
    add("$()");
    return true;
  };
  /** Skip the bodies of the heredocs opened on the line that just ended at `i`. */
  const skipHeredocs = (): void => {
    for (const { delimiter, stripTabs } of heredocs.splice(0)) {
      while (i < text.length) {
        const found = text.indexOf("\n", i);
        const end = found === -1 ? text.length : found;
        const bodyLine = text.slice(i, end);
        i = end + 1;
        if ((stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine) === delimiter)
          break;
      }
    }
  };

  while (i < text.length) {
    const c = text.charAt(i);
    if (c === closer && (c === "`" || (c === ")" && depth === 0))) {
      endCommand();
      return i + 1;
    }
    if (c === "\\") {
      // A backslash before a newline joins the lines.
      if (text.charAt(i + 1) !== "\n") add(text.charAt(i + 1));
      i += 2;
    } else if (c === "'") {
      const found = text.indexOf("'", i + 1);
      const close = found === -1 ? text.length : found;
      add(text.slice(i + 1, close));
      i = close + 1;
    } else if (c === '"') {
      add("");
      i += 1;
      while (i < text.length && text.charAt(i) !== '"') {
        if (substitution()) continue;
        if (text.charAt(i) === "\\") {
          if (text.charAt(i + 1) !== "\n") add(text.charAt(i + 1));
          i += 2;
        } else {
          add(text.charAt(i));
          i += 1;
        }
      }
      i += 1;
    } else if (substitution()) {
      continue;
    } else if (c === "#" && word === undefined) {
      const found = text.indexOf("\n", i);
      i = found === -1 ? text.length : found;
    } else if (c === "<" && text.charAt(i + 1) === "<") {
      const opener = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(
        text.slice(i),
      );
      if (opener === null || text.charAt(i - 1) === "<") {
        add("<<");
        i += 2;
      } else {
        endWord();
        heredocs.push({
          delimiter: opener[3] ?? "",
          stripTabs: opener[1] === "-",
        });
        i += opener[0].length;
      }
    } else if (c === "\n") {
      endCommand();
      i += 1;
      skipHeredocs();
    } else if (c === ";" || c === "|" || c === "(" || c === ")") {
      if (c === "(") depth += 1;
      if (c === ")") depth -= 1;
      endCommand();
      i += 1;
    } else if (c === "&") {
      // `2>&1` and `&>file` are redirections, not separators.
      if (/[<>]/.test(text.charAt(i - 1)) || text.charAt(i + 1) === ">") {
        add(c);
      } else {
        endCommand();
      }
      i += 1;
    } else if (c === " " || c === "\t") {
      endWord();
      i += 1;
    } else {
      add(c);
      i += 1;
    }
  }
  endCommand();
  return i;
}
