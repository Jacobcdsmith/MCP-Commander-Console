// Regression tests for the command-injection fixes (file_strings, log_tail,
// and sibling tools that interpolated user input into a shell string).
// Static by design: server.js boots MCP + HTTP transports on import, so
// these assert the vulnerable construction cannot silently return.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../server.js", import.meta.url), "utf8");

test("argv helper exists and spawns no shell", () => {
  assert.match(src, /execFileSync\(file, args/);
  assert.match(src, /const safeExecFile = /);
  assert.match(src, /const clampInt = /);
});

test("Jules holes: file_strings and log_tail take no shell path", () => {
  assert.doesNotMatch(src, /strings -n \$\{/);
  assert.doesNotMatch(src, /grep -i "\$\{ltSearch\}"/);
  assert.doesNotMatch(src, /tail -n \$\{ltLines\}/);
  assert.match(src, /safeExecFile\("strings", \["-n", String\(min\), "--", String\(fsPath\)\]\)/);
  // log_tail reads the file directly; search is a literal substring.
  assert.match(src, /fs\.readFile\(path\.resolve\(String\(ltPath\)\)/);
});

test("no user-input variable is interpolated into a safeExec shell string", () => {
  const userVars = ["fsPath","fsMin","ltPath","ltLines","ltSearch","fhPath","fhBytes",
    "ftPath","fcPath","ffdir","ffpat","ffmax","rfDir","rfDays","_saDir","ssDir",
    "clean","query","searchDir","count","diffCmd","grepCmd"];
  for (const v of userVars) {
    assert.doesNotMatch(src, new RegExp(`safeExec\\(\`[^\`]*\\$\\{${v}\\}`), `${v} reaches a shell string`);
  }
});

test("numeric inputs are clamped, hostname is validated", () => {
  assert.match(src, /clampInt\(fsMin, 6, 1, 64\)/);
  assert.match(src, /clampInt\(ltLines, 50, 1, 1000\)/);
  assert.match(src, /Invalid hostname/);
});
