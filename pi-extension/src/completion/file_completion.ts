/**
 * Remote @-file completion.
 *
 * Mirrors `pi-tui`'s `CombinedAutocompleteProvider` (`autocomplete.js`):
 * fuzzy search via `fd` (respects .gitignore) when available, prefix
 * directory listing otherwise. The app inserts the returned `path` after
 * `@`; on submit the message is plain text and the model reads the file
 * itself — no content is inlined, exactly like the TUI.
 */

import { execFile, spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { FileSuggestion } from "../protocol/types.js";

const MAX_SUGGESTIONS = 20;
const FD_MAX_RESULTS = 100;
const FD_TIMEOUT_MS = 3000;

function toDisplayPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build the `fd` pattern for a (possibly path-like) query. Ported from pi-tui. */
export function buildFdPathQuery(query: string): string {
  const normalized = toDisplayPath(query);
  // Escape so a query like `foo(` is a literal substring, not a regex error
  // that makes fd fail and silently drops us to the prefix fallback.
  if (!normalized.includes("/")) return escapeRegex(normalized);
  const hasTrailingSeparator = normalized.endsWith("/");
  const trimmed = normalized.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return normalized;
  const segments = trimmed.split("/").filter(Boolean).map(escapeRegex);
  if (segments.length === 0) return normalized;
  let pattern = segments.join("[\\\\/]");
  if (hasTrailingSeparator) pattern += "[\\\\/]";
  return pattern;
}

/** Absolute path: POSIX root or a Windows drive (`C:/...`). */
function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

function expandHomePath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** Score an entry against the query (higher = better). Ported from pi-tui. */
function scoreEntry(filePath: string, query: string, isDirectory: boolean): number {
  const fileName = basename(filePath);
  const lowerFileName = fileName.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let score = 0;
  if (lowerFileName === lowerQuery) score = 100;
  else if (lowerFileName.startsWith(lowerQuery)) score = 80;
  else if (lowerFileName.includes(lowerQuery)) score = 50;
  else if (filePath.toLowerCase().includes(lowerQuery)) score = 30;
  if (isDirectory && score > 0) score += 10;
  return score;
}

interface ScopedQuery {
  baseDir: string;
  query: string;
  displayBase: string;
}

/** When the query contains `/`, scope the search to the directory before the
 * last `/` (if it exists) and search only the remainder. Ported from pi-tui. */
function resolveScopedQuery(cwd: string, rawQuery: string): ScopedQuery | null {
  const normalized = toDisplayPath(rawQuery);
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex === -1) return null;
  const displayBase = normalized.slice(0, slashIndex + 1);
  const query = normalized.slice(slashIndex + 1);
  let baseDir: string;
  if (displayBase.startsWith("~/")) baseDir = expandHomePath(displayBase);
  else if (isAbsolutePath(displayBase)) baseDir = displayBase;
  else baseDir = join(cwd, displayBase);
  try {
    if (!statSync(baseDir).isDirectory()) return null;
  } catch {
    return null;
  }
  return { baseDir, query, displayBase };
}

function scopedPathForDisplay(displayBase: string, relativePath: string): string {
  const normalized = toDisplayPath(relativePath);
  if (displayBase === "/") return `/${normalized}`;
  return `${toDisplayPath(displayBase)}${normalized}`;
}

interface FdEntry {
  path: string;
  isDirectory: boolean;
}

/** Run `fd` and collect entries. Resolves to `null` on any failure/timeout
 * so the caller falls back to prefix listing. */
function runFd(baseDir: string, fdPath: string, query: string): Promise<FdEntry[] | null> {
  return new Promise((resolve) => {
    const args = [
      "--base-directory", baseDir,
      "--max-results", String(FD_MAX_RESULTS),
      "--type", "f",
      "--type", "d",
      "--follow",
      "--hidden",
      "--exclude", ".git",
      "--exclude", ".git/*",
      "--exclude", ".git/**",
    ];
    if (toDisplayPath(query).includes("/")) args.push("--full-path");
    if (query) args.push("--", buildFdPathQuery(query));
    const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let settled = false;
    const finish = (value: FdEntry[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      finish(null);
    }, FD_TIMEOUT_MS);
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0 || !stdout) {
        finish(null);
        return;
      }
      const entries: FdEntry[] = [];
      for (const line of stdout.trim().split("\n").filter(Boolean)) {
        const displayLine = toDisplayPath(line);
        const hasTrailingSeparator = displayLine.endsWith("/");
        const normalizedPath = hasTrailingSeparator ? displayLine.slice(0, -1) : displayLine;
        if (normalizedPath === ".git" || normalizedPath.startsWith(".git/") || normalizedPath.includes("/.git/")) {
          continue;
        }
        entries.push({ path: displayLine, isDirectory: hasTrailingSeparator });
      }
      finish(entries);
    });
  });
}

async function completeWithFd(cwd: string, query: string, fdPath: string): Promise<FileSuggestion[] | null> {
  const scoped = resolveScopedQuery(cwd, query);
  const baseDir = scoped?.baseDir ?? cwd;
  const fdQuery = scoped?.query ?? query;
  // Trailing-slash query (`src/`): an empty fd pattern would list the whole
  // tree recursively with flat scores. Fall back to prefix listing instead.
  if (fdQuery === "") return null;
  const entries = await runFd(baseDir, fdPath, fdQuery);
  if (entries === null) return null;
  const scored = entries
    .map((entry) => ({ ...entry, score: fdQuery ? scoreEntry(entry.path, fdQuery, entry.isDirectory) : 1 }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SUGGESTIONS);
  return scored.map(({ path: entryPath, isDirectory }) => {
    const pathWithoutSlash = isDirectory ? entryPath.slice(0, -1) : entryPath;
    const displayPath = scoped
      ? scopedPathForDisplay(scoped.displayBase, pathWithoutSlash)
      : pathWithoutSlash;
    return {
      path: isDirectory ? `${displayPath}/` : displayPath,
      is_dir: isDirectory,
      label: basename(pathWithoutSlash) + (isDirectory ? "/" : ""),
    };
  });
}

/** Prefix directory listing (pi-tui `getFileSuggestions`, adapted to return
 * wire suggestions without the `@` prefix or quoting — the app adds those). */
function completeWithPrefix(cwd: string, rawPrefix: string): FileSuggestion[] {
  try {
    let searchDir: string;
    let searchPrefix: string;
    const expandedPrefix = rawPrefix.startsWith("~") ? expandHomePath(rawPrefix) : rawPrefix;
    const isRootPrefix =
      rawPrefix === "" || rawPrefix === "./" || rawPrefix === "../" ||
      rawPrefix === "~" || rawPrefix === "~/" || rawPrefix === "/";
    if (isRootPrefix || rawPrefix.endsWith("/")) {
      searchDir = rawPrefix.startsWith("~") || isAbsolutePath(expandedPrefix)
        ? expandedPrefix
        : join(cwd, expandedPrefix);
      searchPrefix = "";
    } else {
      const dir = dirname(expandedPrefix);
      const file = basename(expandedPrefix);
      searchDir = rawPrefix.startsWith("~") || isAbsolutePath(expandedPrefix)
        ? dir
        : join(cwd, dir);
      searchPrefix = file;
    }
    const suggestions: FileSuggestion[] = [];
    for (const entry of readdirSync(searchDir, { withFileTypes: true })) {
      if (!entry.name.toLowerCase().startsWith(searchPrefix.toLowerCase())) continue;
      let isDirectory = entry.isDirectory();
      if (!isDirectory && entry.isSymbolicLink()) {
        try {
          isDirectory = statSync(join(searchDir, entry.name)).isDirectory();
        } catch {
          // Broken symlink or permission error — treat as a file.
        }
      }
      let relativePath: string;
      if (rawPrefix.endsWith("/")) {
        relativePath = rawPrefix + entry.name;
      } else if (rawPrefix.includes("/") || rawPrefix.includes("\\")) {
        if (rawPrefix.startsWith("~/")) {
          const homeRelativeDir = rawPrefix.slice(2);
          const dir = dirname(homeRelativeDir);
          relativePath = `~/${dir === "." ? entry.name : join(dir, entry.name)}`;
        } else if (isAbsolutePath(rawPrefix)) {
          const dir = dirname(rawPrefix);
          relativePath = dir === "/" ? `/${entry.name}` : `${dir}/${entry.name}`;
        } else {
          relativePath = join(dirname(rawPrefix), entry.name);
          if (rawPrefix.startsWith("./") && !relativePath.startsWith("./")) {
            relativePath = `./${relativePath}`;
          }
        }
      } else if (rawPrefix.startsWith("~")) {
        relativePath = `~/${entry.name}`;
      } else {
        relativePath = entry.name;
      }
      relativePath = toDisplayPath(relativePath);
      suggestions.push({
        path: isDirectory ? `${relativePath}/` : relativePath,
        is_dir: isDirectory,
        label: entry.name + (isDirectory ? "/" : ""),
      });
    }
    suggestions.sort((a, b) => {
      if (a.is_dir && !b.is_dir) return -1;
      if (!a.is_dir && b.is_dir) return 1;
      return a.label.localeCompare(b.label);
    });
    return suggestions.slice(0, MAX_SUGGESTIONS);
  } catch {
    // Directory doesn't exist or is not accessible.
    return [];
  }
}

/** Locate `fd` on PATH (cached). `null` when not installed. */
let _fdLookup: Promise<string | null> | null = null;
export function findFd(): Promise<string | null> {
  if (_fdLookup) return _fdLookup;
  _fdLookup = new Promise((resolve) => {
    const isWin = process.platform === "win32";
    execFile(isWin ? "where" : "which", ["fd"], (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve(null);
        return;
      }
      resolve(stdout.split(/\r?\n/)[0].trim() || null);
    });
  });
  return _fdLookup;
}

/** Complete `query` (raw text after `@`) against the session `cwd`.
 * Empty query lists the cwd. `fdPath` defaults to the PATH lookup; pass
 * `null` to force the prefix fallback (tests). */
export async function completeFiles(
  cwd: string,
  query: string,
  fdPath?: string | null,
): Promise<FileSuggestion[]> {
  // Normalize Windows backslash queries (`C:\src\foo`) to the forward-
  // slash display form the rest of this module expects.
  query = toDisplayPath(query);
  if (query === "") return completeWithPrefix(cwd, "");
  const resolvedFd = fdPath !== undefined ? fdPath : await findFd();
  if (resolvedFd) {
    const fuzzy = await completeWithFd(cwd, query, resolvedFd);
    if (fuzzy) return fuzzy;
  }
  return completeWithPrefix(cwd, query);
}
