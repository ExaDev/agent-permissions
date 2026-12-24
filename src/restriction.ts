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

/** Options of a leading word that take the next word as their value. */
const WRAPPER_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-u",
  "-C",
  "-S",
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
  const { commands: simple, scripts } = simpleCommands(line);
  const commands: string[] = scripts.flatMap(restrictionCommands);
  for (const words of simple) {
    // Both with and without redirections: a quoted `>` reads like one, and a rule may name one.
    const stripped = withoutRedirections(words);
    for (const reading of stripped.length === words.length
      ? [words]
      : [words, stripped]) {
      readCommand(reading, commands);
    }
  }
  return commands;
}

/** Add what one simple command runs to `commands`. */
function readCommand(words: readonly string[], commands: string[]): void {
  let start = 0;
  let evaluated = false;
  while (start < words.length) {
    const word = words[start] ?? "";
    if (word === "function") start += 2;
    else if (word === "eval") {
      evaluated = true;
      start += 1;
    } else if (word === "command" && /^-[vV]/.test(words[start + 1] ?? "")) {
      // `command -v` only looks a program up.
      return;
    } else if (LEADING_WORDS.has(word) || ASSIGNMENT.test(word)) start += 1;
    // The options of a leading word, as in `env -i` and `time -p`.
    else if (start > 0 && word.startsWith("-")) {
      start += WRAPPER_OPTIONS_WITH_VALUE.has(word) ? 2 : 1;
    } else break;
  }
  const rest = words.slice(start);
  const program = rest[0];
  if (program === undefined) return;
  // What `eval` runs is read again as a line.
  if (evaluated) commands.push(...restrictionCommands(rest.join(" ")));
  const name = program.slice(program.lastIndexOf("/") + 1);

  if (SHELLS.has(name)) {
    const here = rest.indexOf("<<<");
    const flag = rest.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
    const script =
      here === -1
        ? flag === -1
          ? undefined
          : rest.slice(flag + 1).find((word) => !word.startsWith("-"))
        : rest[here + 1];
    if (script !== undefined) {
      commands.push(...restrictionCommands(script));
    }
  }

  // A program named by path is also matched by its bare name.
  const spellings = name === program ? [name] : [program, name];
  if (name === "git") {
    let index = 1;
    while (rest[index]?.startsWith("-") === true) {
      index += GIT_OPTIONS_WITH_VALUE.has(rest[index] ?? "") ? 2 : 1;
    }
    for (const spelling of spellings) {
      commands.push([spelling, ...rest.slice(index)].join(" "));
    }
  } else {
    for (const spelling of spellings) {
      commands.push([spelling, ...rest.slice(1)].join(" "));
    }
  }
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
  // Whether a word of the current command names a shell, kept as words end.
  let shell = false;
  let words: string[] = [];
  let word: string | undefined;
  let depth = 0;
  let i = from;

  const add = (part: string): void => {
    word = (word ?? "") + part;
  };
  const endWord = (): void => {
    if (word !== undefined) {
      words.push(word);
      shell ||= SHELLS.has(word.slice(word.lastIndexOf("/") + 1));
    }
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
    shell = false;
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
  /** Pass the bodies of the heredocs opened on the line that just ended at `i`. The shell joins the continued lines of an unquoted one and runs its substitutions. */
  const skipHeredocs = (): void => {
    for (const heredoc of heredocs.splice(0)) {
      const lines: string[] = [];
      while (i < text.length) {
        const found = text.indexOf("\n", i);
        const end = found === -1 ? text.length : found;
        const line = text.slice(i, end);
        i = end + 1;
        const closing = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
        if (closing === heredoc.delimiter) break;
        lines.push(line);
      }
      let body = lines.join("\n");
      if (!heredoc.quoted) {
        body = body.replaceAll("\\\n", "");
        substitutions(body, scanned);
      }
      if (heredoc.shell) scripts.push(body);
    }
  };

  /** Read the quoted or plain text from `i` up to `close`, where no command starts, but substitutions still run. */
  const data = (close: number): void => {
    let quote = "";
    while (i < close) {
      const c = text.charAt(i);
      if (quote !== "'" && substitution()) continue;
      if (c === "\\" && quote !== "'") {
        add(text.charAt(i + 1));
        i += 2;
        continue;
      }
      if (quote === "" && (c === "'" || c === '"')) quote = c;
      else if (c === quote) quote = "";
      add(c);
      i += 1;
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
      const opener =
        /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([^\s'"\\;&|<>()]+))/.exec(
          text.slice(i),
        );
      if (text.charAt(i + 2) === "<") {
        endWord();
        words.push("<<<");
        i += 3;
      } else if (opener === null || /\[[^\]]*$/.test(word ?? "")) {
        // In a subscript, `<<` is a shift.
        add("<<");
        i += 2;
      } else {
        endWord();
        const quoted = opener[2] ?? opener[3];
        heredocs.push({
          delimiter: quoted ?? opener[5] ?? "",
          stripTabs: opener[1] === "-",
          quoted: quoted !== undefined || opener[4] !== "",
          shell,
        });
        i += opener[0].length;
      }
    } else if (c === "<" || c === ">") {
      // A redirection ends the word before it, unless that is its file descriptor.
      if (word !== undefined && !/^(?:\d+|[<>&]+)$/.test(word)) endWord();
      add(c);
      i += 1;
    } else if (c === "$" && text.charAt(i + 1) === "'") {
      // `$'…'` is a quoted word, in which a backslash escapes.
      add("");
      for (i += 2; i < text.length && text.charAt(i) !== "'"; i += 1) {
        if (text.charAt(i) === "\\") i += 1;
        add(text.charAt(i));
      }
      i += 1;
    } else if (c === "(" && word?.endsWith("=") === true) {
      // An array's elements are data.
      data(closingParen(text, i) + 1);
    } else if (c === "(" && arithmeticEnd(text, i) !== undefined) {
      data((arithmeticEnd(text, i) ?? i) + 1);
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

/** Read the commands of the substitutions in `text`, a heredoc body. */
function substitutions(text: string, scanned: Scanned): void {
  let i = 0;
  while (i < text.length) {
    if (text.charAt(i) === "\\") i += 2;
    else if (text.startsWith("$(", i) && !text.startsWith("$((", i)) {
      i = scan(text, i + 2, ")", scanned);
    } else if (text.charAt(i) === "`") i = scan(text, i + 1, "`", scanned);
    else i += 1;
  }
}

/** The index of the `)` closing the `(` at `open`, skipping quoted text, or the end of the text. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "\\" && quote !== "'") i += 1;
    else if (quote !== "") {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/** Where the arithmetic `((…))` opening at `open` ends, or `undefined` when two subshells open there. */
function arithmeticEnd(text: string, open: number): number | undefined {
  if (text.charAt(open + 1) !== "(") return undefined;
  const end = closingParen(text, open);
  return closingParen(text, open + 1) === end - 1 ? end : undefined;
}
