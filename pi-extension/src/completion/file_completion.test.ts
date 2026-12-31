/**
 * Remote @-file completion tests. Exercises the prefix fallback with a
 * temp tree (fd path is only taken when `fdPath` is provided, so tests
 * force `null` to stay hermetic).
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildFdPathQuery, completeFiles } from "./file_completion.js";

let root: string | null = null;

function makeTree(): string {
  root = mkdtempSync(join(tmpdir(), "pi-tether-complete-"));
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "");
  writeFileSync(join(root, "src", "main.ts"), "");
  writeFileSync(join(root, "src", "lib", "util.ts"), "");
  writeFileSync(join(root, "README.md"), "");
  writeFileSync(join(root, "docs", "guide.md"), "");
  return root;
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe("completeFiles (prefix fallback)", () => {
  test("empty query lists cwd, directories first then alphabetical", async () => {
    const cwd = makeTree();
    const suggestions = await completeFiles(cwd, "", null);
    expect(suggestions.map((s) => s.path)).toEqual([
      "docs/",
      "src/",
      "README.md",
    ]);
    expect(suggestions[0]).toEqual({ path: "docs/", is_dir: true, label: "docs/" });
    expect(suggestions[2]).toEqual({ path: "README.md", is_dir: false, label: "README.md" });
  });

  test("prefix match is case-insensitive and scoped to the directory", async () => {
    const cwd = makeTree();
    const suggestions = await completeFiles(cwd, "src/i", null);
    expect(suggestions).toEqual([
      { path: "src/index.ts", is_dir: false, label: "index.ts" },
    ]);
  });

  test("trailing slash drills into the directory", async () => {
    const cwd = makeTree();
    const suggestions = await completeFiles(cwd, "src/", null);
    expect(suggestions.map((s) => s.path)).toEqual([
      "src/lib/",
      "src/index.ts",
      "src/main.ts",
    ]);
  });

  test("no match returns empty", async () => {
    const cwd = makeTree();
    expect(await completeFiles(cwd, "zzz", null)).toEqual([]);
  });

  test("missing directory returns empty", async () => {
    const cwd = makeTree();
    expect(await completeFiles(cwd, "nope/x", null)).toEqual([]);
  });

  test("trailing slash falls back to prefix listing when fd is unusable", async () => {
    const cwd = makeTree();
    // A nonexistent fd path makes runFd fail; the trailing-slash guard in
    // completeWithFd (empty fdQuery) must also keep it on prefix mode.
    const suggestions = await completeFiles(cwd, "src/", "/nope/fd");
    expect(suggestions.map((s) => s.path)).toEqual([
      "src/lib/",
      "src/index.ts",
      "src/main.ts",
    ]);
  });

  test("fd failure falls back to prefix listing for plain queries", async () => {
    const cwd = makeTree();
    const suggestions = await completeFiles(cwd, "src/i", "/nope/fd");
    expect(suggestions).toEqual([
      { path: "src/index.ts", is_dir: false, label: "index.ts" },
    ]);
  });
});

describe("buildFdPathQuery", () => {
  test("escapes regex metacharacters in no-slash queries", () => {
    expect(buildFdPathQuery("foo(")).toBe("foo\\(");
    expect(buildFdPathQuery("a+b.txt")).toBe("a\\+b\\.txt");
  });

  test("joins path segments with a separator class", () => {
    expect(buildFdPathQuery("src/index.ts")).toBe("src[\\\\/]index\\.ts");
  });

  test("trailing slash requires the separator after the last segment", () => {
    expect(buildFdPathQuery("src/")).toBe("src[\\\\/]");
  });
});
