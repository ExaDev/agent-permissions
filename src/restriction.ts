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
  "exec",
  "coproc",
]);

/** A redirection, with the file it names unless that is the next word. */
const REDIRECTION = /^\d*(?:<<<|>>|>\||<>|[<>]&?|&>>?)(.*)$/;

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
  const { commands: simple, scripts } = simpleCommands(line);
  const commands: string[] = scripts.flatMap(restrictionCommands);
  for (const all of simple) {
    const words = withoutRedirections(all);
    let start = 0;
    while (start < words.length) {
      const word = words[start] ?? "";
      if (word === "function") start += 2;
      else if (LEADING_WORDS.has(word) || ASSIGNMENT.test(word)) start += 1;
      // The options of a leading word, as in `env -i` and `time -p`.
      else if (start > 0 && word.startsWith("-")) start += 1;
      else break;
    }
    const rest = words.slice(start);
    const program = rest[0];
    if (program === undefined) continue;
    const name = program.slice(program.lastIndexOf("/") + 1);

    if (SHELLS.has(name)) {
      const flag = rest.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
      const after = flag === -1 ? [] : rest.slice(flag + 1);
      const script = after.find((word) => !word.startsWith("-"));
      if (script !== undefined) {
        commands.push(...restrictionCommands(script));
      }
    }
    if (program === "eval") {
      commands.push(...restrictionCommands(rest.slice(1).join(" ")));
    }

    if (name === "git") {
      let index = 1;
      while (rest[index]?.startsWith("-") === true) {
        index += GIT_OPTIONS_WITH_VALUE.has(rest[index] ?? "") ? 2 : 1;
      }
      commands.push(["git", ...rest.slice(index)].join(" "));
    } else {
      commands.push(rest.join(" "));
    }
    // A program named by path is also matched by its bare name.
    if (name !== program && name !== "git") {
      commands.push([name, ...rest.slice(1)].join(" "));
    }
  }
  return commands;
}

function withoutRedirections(words: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const redirection = REDIRECTION.exec(words[i] ?? "");
    if (redirection === null) kept.push(words[i] ?? "");
    else if (redirection[1] === "") i += 1;
  }
  return kept;
}

interface Scanned {
  commands: string[][];
  /** The heredoc bodies fed to a shell, which runs them. */
  scripts: string[];
}

/** Split a line into simple commands, each a list of words with quoting removed. */
function simpleCommands(text: string): Scanned {
  const scanned: Scanned = { commands: [], scripts: [] };
  scan(text, 0, "", scanned);
  return scanned;
}

/**
 * Read commands from `from` until the unmatched `closer` (`)` or a backtick), or the end of the text, adding each to `commands`. Returns the index after the closer. A substitution is read by the same scanner, so quotes and heredocs inside it cannot unbalance the line around it.
 */
function scan(
  text: string,
  from: number,
  closer: "" | ")" | "`",
  scanned: Scanned,
): number {
  const { commands, scripts } = scanned;
  const heredocs: {
    delimiter: string;
    stripTabs: boolean;
    quoted: boolean;
    shell: boolean;
  }[] = [];
  let arithmetic = 0;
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
      i = scan(text, i + 2, ")", scanned);
    } else if (text.charAt(i) === "`" && closer !== "`") {
      i = scan(text, i + 1, "`", scanned);
    } else {
      return false;
    }
    add("$()");
    return true;
  };
  /** Pass the bodies of the heredocs opened on the line that just ended at `i`. The shell runs the substitutions of an unquoted one. */
  const skipHeredocs = (): void => {
    for (const { delimiter, stripTabs, quoted, shell } of heredocs.splice(0)) {
      const body: string[] = [];
      while (i < text.length) {
        const found = text.indexOf("\n", i);
        const end = found === -1 ? text.length : found;
        const bodyLine = text.slice(i, end);
        if (
          (stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine) === delimiter
        ) {
          i = end + 1;
          break;
        }
        body.push(bodyLine);
        while (!quoted && i < end) {
          if (text.charAt(i) === "\\") i += 2;
          else if (!substitution()) i += 1;
        }
        // A substitution may have run past the end of its first line.
        const next = i > end ? text.indexOf("\n", i) : end;
        i = next === -1 ? text.length : next + 1;
      }
      if (shell) scripts.push(body.join("\n"));
      word = undefined;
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
      const opener = /^<<(-?)[ \t]*(\\?)(['"]?)([^\s'"\\;&|<>()]+)\3/.exec(
        text.slice(i),
      );
      // `<<` inside `((…))` is a shift.
      if (opener === null || text.charAt(i - 1) === "<" || arithmetic > 0) {
        add("<<");
        i += 2;
      } else {
        endWord();
        heredocs.push({
          delimiter: opener[4] ?? "",
          stripTabs: opener[1] === "-",
          quoted: opener[2] !== "" || opener[3] !== "",
          shell: words.some((w) => SHELLS.has(w.slice(w.lastIndexOf("/") + 1))),
        });
        i += opener[0].length;
      }
    } else if (c === "$" && text.charAt(i + 1) === "'") {
      // `$'…'` is a quoted word.
      i += 1;
    } else if (c === "(" && word?.endsWith("=") === true) {
      // An array's elements are data.
      const found = text.indexOf(")", i);
      const close = found === -1 ? text.length : found + 1;
      add(text.slice(i, close));
      i = close;
    } else if (c === "\n") {
      endCommand();
      i += 1;
      skipHeredocs();
    } else if (c === ";" || c === "|" || c === "(" || c === ")") {
      if (c === "(") depth += 1;
      if (c === ")") depth -= 1;
      if (text.startsWith("((", i)) arithmetic += 1;
      if (text.startsWith("))", i) && arithmetic > 0) arithmetic -= 1;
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
