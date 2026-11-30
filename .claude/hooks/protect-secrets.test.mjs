import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const script = new URL("./protect-secrets.mjs", import.meta.url).pathname;
// Commands are hook input only: never execute them or open real secrets.
function decision(command) {
  const result = spawnSync("node", [script], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : null;
}

describe("secret hook shell exclusions", () => {
  const allowed = [
    ["original file listing", "rg --files --hidden .claude .codex scripts .github -g '!*.env' -g '!node_modules'"],
    ["long glob option", "rg --files --glob '!**/.env'"],
    ["attached glob option", "rg --files --glob='!**/.dev.vars'"],
    ["double quoted glob", 'rg --files -g "!*.env"'],
    ["templates", "cat worker/.env.sample worker/.dev.vars.sample"],
  ];
  for (const [name, command] of allowed) {
    it(`allows ${name}`, () => assert.equal(decision(command), null));
  }

  const denied = [
    ["direct read", "cat worker/.env"],
    ["direct path despite exclusion", "rg --files -g '!*.env' worker/.env"],
    ["positive glob", "rg --files -g '*.env'"],
    ["later positive glob", "rg --files -g '!*.env' -g '.env'"],
    ["glob after option terminator", "rg --files -- -g '!*.env'"],
    ["another executable", "cat -g '!*.env'"],
    ["chained read", "rg --files -g '!*.env' && cat worker/.env"],
    ["redirect to secret", "rg --files -g '!*.env' > worker/.env"],
    ["command substitution in glob", 'rg --files -g "!$(cat worker/.env)"'],
    ["backticks in glob", 'rg --files -g "!`cat worker/.env`"'],
    ["unknown option consuming -g", "rg --files -f -g '!*.env'"],
    ["newline command", "rg --files -g '!*.env'\ncat worker/.env"],
    ["long unsupported command", `rg --files ${"a".repeat(200)} -g '!*.env' && true`],
  ];
  for (const [name, command] of denied) {
    it(`denies ${name}`, () => assert.equal(decision(command), "deny"));
  }
});
