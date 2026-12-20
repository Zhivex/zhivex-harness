import { boundedBatches } from "./bounded-reads.js";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { UnsafeFileTypeError, FileSizeLimitError } from "./file-security.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import {
  type WorkspaceFile,
  type WorkspaceTopologyFile,
  type SearchMatch,
  type ListFilesOptions,
  type ListFilesResult,
  type SearchFilesOptions,
  type CollectedFile,
  type StableFile,
  type ListCursor,
  type SearchCursor,
  type ReadFilesRequest,
  type SearchManyQuery,
  type SearchManyOptions,
  type WorkspaceOperations
} from "./workspace-contracts.js";
import { MAX_FILE_BYTES, wirePath } from "./workspace-paths.js";

const MAX_TOOL_OUTPUT = 20_000;
const truncate = (value: string, maxLength = MAX_TOOL_OUTPUT) =>
  value.length <= maxLength
    ? value
    : `${value.slice(0, maxLength)}\n… output truncated (${value.length - maxLength} characters omitted)`;

export async function listFiles(
  workspace: Pick<WorkspaceOperations, "safePath" | "root" | "getWorkspaceIndex" | "readStableFile">,
  relativePath = ".",
  options: number | ListFilesOptions = {}
): Promise<ListFilesResult<WorkspaceFile | WorkspaceTopologyFile>> {
  const start = await workspace.safePath(relativePath);
  if (!(await lstat(start.path)).isDirectory()) throw new HarnessWorkspaceError("list_files requires a directory.");
  const requestPath = wirePath(path.relative(workspace.root, start.path)) || ".";
  const input = typeof options === "number" ? { limit: options } : options;
  const limit = input.limit ?? 200;
  const includeDigests = input.includeDigests ?? true;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new HarnessWorkspaceError("limit must be between 1 and 5000.");
  let after = "";
  let cursorIndexVersion: string | undefined;
  if (input.cursor) {
    const parsed = cursorDecode(input.cursor) as Partial<ListCursor>;
    if (parsed.v !== 2 || parsed.kind !== "list" || parsed.path !== requestPath || parsed.limit !== limit ||
      parsed.includeDigests !== includeDigests || typeof parsed.indexVersion !== "string" ||
      typeof parsed.after !== "string") {
      throw new HarnessWorkspaceError("The pagination cursor does not match this list request.");
    }
    after = parsed.after;
    cursorIndexVersion = parsed.indexVersion;
  }
  const index = await workspace.getWorkspaceIndex();
  if (cursorIndexVersion && cursorIndexVersion !== index.version) {
    throw new HarnessWorkspaceError("The pagination cursor is stale because the workspace changed.");
  }
  const prefix = requestPath === "." ? "" : `${requestPath}/`;
  let candidateIndex = after
    ? firstPathAfter(index.files, after)
    : requestPath === "."
      ? 0
      : firstPathAtLeast(index.files, prefix);
  const selected: CollectedFile[] = [];
  while (candidateIndex < index.files.length && selected.length <= limit) {
    const candidate = index.files[candidateIndex];
    if (!candidate || (requestPath !== "." && !candidate.path.startsWith(prefix))) break;
    selected.push(candidate);
    candidateIndex += 1;
  }
  const truncated = selected.length > limit;
  if (truncated) selected.pop();
  const files: Array<WorkspaceFile | WorkspaceTopologyFile> = [];
  if (includeDigests) {
    for await (const batch of boundedBatches(selected, async (candidate) => {
      const file = await workspace.readStableFile(candidate.path);
      return { path: file.path, size: file.contents.byteLength, digest: file.digest };
    })) files.push(...batch);
  } else {
    files.push(...selected.map(({ path: candidatePath }) => ({ path: candidatePath })));
  }
  const last = selected.at(-1);
  return {
    files,
    truncated,
    ...(truncated && last ? {
      nextCursor: cursorEncode({
        v: 2,
        kind: "list",
        path: requestPath,
        limit,
        includeDigests,
        after: last.path,
        indexVersion: index.version
      })
    } : {})
  };
}

export function renderReadFile(
  file: StableFile,
  startLine = 1,
  endLine?: number,
  maxCharacters = 16_000
) {
  if (!Number.isSafeInteger(startLine) || startLine < 1) throw new HarnessWorkspaceError("startLine must be a positive integer.");
  if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine)) {
    throw new HarnessWorkspaceError("endLine must be greater than or equal to startLine.");
  }
  const lines = file.contents.toString("utf8").split(/\r?\n/);
  const boundedEnd = Math.min(endLine ?? startLine + 119, startLine + 1999, lines.length);
  const rendered: string[] = [];
  let characters = 0;
  let clippedLine = false;
  for (let index = startLine - 1; index < boundedEnd; index++) {
    const line = `${index + 1}: ${lines[index]}`;
    const remaining = maxCharacters - characters - (rendered.length ? 1 : 0);
    if (line.length > remaining && rendered.length) break;
    rendered.push(line.slice(0, remaining));
    characters += Math.min(line.length, remaining) + (rendered.length > 1 ? 1 : 0);
    if (line.length > remaining) { clippedLine = true; break; }
  }
  const returnedEnd = rendered.length ? startLine + rendered.length - 1 : boundedEnd;
  return {
    path: file.path,
    digest: file.digest,
    startLine,
    endLine: returnedEnd,
    totalLines: lines.length,
    content: rendered.join("\n"),
    clippedLine,
    truncated: clippedLine || returnedEnd < lines.length
  };
}

export async function readFile(
  workspace: Pick<WorkspaceOperations, "renderReadFile" | "readStableFile">,
  relativePath: string,
  startLine = 1,
  endLine?: number
) {
  return workspace.renderReadFile(await workspace.readStableFile(relativePath, false), startLine, endLine);
}

export async function readFiles(
  workspace: Pick<WorkspaceOperations, "root" | "lexicalPath" | "readStableFile" | "renderReadFile">,
  requests: readonly ReadFilesRequest[]
) {
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > MAX_READ_BATCH_FILES) {
    throw new HarnessWorkspaceError(`readFiles requires between 1 and ${MAX_READ_BATCH_FILES} file requests.`);
  }
  const ordered = requests.map((request) => ({
    ...request,
    path: wirePath(path.relative(workspace.root, workspace.lexicalPath(request.path)))
  })).sort((a, b) =>
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    (a.startLine ?? 1) - (b.startLine ?? 1) || (a.endLine ?? 0) - (b.endLine ?? 0));
  // Validate the complete request before starting I/O. Deduplicate before batching.
  for (const request of ordered) {
    if (!Number.isSafeInteger(request.startLine ?? 1) || (request.startLine ?? 1) < 1 ||
      (request.endLine !== undefined && (!Number.isSafeInteger(request.endLine) || request.endLine < (request.startLine ?? 1)))) {
      throw new HarnessWorkspaceError(`Invalid line range for ${request.path}.`);
    }
  }
  const stableFiles = new Map<string, StableFile>();
  let totalBytes = 0;
  for await (const batch of boundedBatches([...new Set(ordered.map((request) => request.path))],
    (filePath) => workspace.readStableFile(filePath, false), 4)) {
    for (const file of batch) {
      totalBytes += file.contents.byteLength;
      if (totalBytes > MAX_READ_BATCH_BYTES) {
        throw new HarnessWorkspaceError(`readFiles exceeds the aggregate ${MAX_READ_BATCH_BYTES}-byte source limit.`);
      }
      stableFiles.set(file.path, file);
    }
  }
  return {
    files: ordered.map((request) => workspace.renderReadFile(
      stableFiles.get(request.path) as StableFile,
      request.startLine ?? 1,
      request.endLine,
      Math.min(16_000, Math.floor(32_000 / ordered.length))
    )),
    sourceBytes: totalBytes
  };
}

export async function inspectFile(
  workspace: Pick<WorkspaceOperations, "readStableFile">,
  relativePath: string
) {
  const file = await workspace.readStableFile(relativePath);
  return {
    path: file.path,
    digest: file.digest,
    mode: file.mode,
    bytes: file.contents.byteLength
  };
}

export async function searchFiles(
  workspace: Pick<WorkspaceOperations, "safePath" | "root" | "readStableFile" | "getWorkspaceIndex">,
  query: string,
  relativePath = ".",
  options: SearchFilesOptions = {}
) {
  if (!query || query.length > 200) throw new HarnessWorkspaceError("The search query must be between 1 and 200 characters.");
  const start = await workspace.safePath(relativePath);
  const isDirectory = (await lstat(start.path)).isDirectory();
  const requestPath = wirePath(path.relative(workspace.root, start.path)) || ".";
  const limit = options.limit ?? options.maxMatches ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new HarnessWorkspaceError("limit must be between 1 and 500.");
  const caseSensitive = options.caseSensitive ?? false;
  let afterPath = "";
  let afterLine = 0;
  let cursorIndexVersion: string | undefined;
  if (options.cursor) {
    const parsed = cursorDecode(options.cursor) as Partial<SearchCursor>;
    if (parsed.v !== 2 || parsed.kind !== "search" || parsed.path !== requestPath || parsed.query !== query ||
      parsed.caseSensitive !== caseSensitive || parsed.limit !== limit || typeof parsed.afterPath !== "string" ||
      !Number.isSafeInteger(parsed.afterLine) || typeof parsed.indexVersion !== "string") {
      throw new HarnessWorkspaceError("The pagination cursor does not match this search request.");
    }
    afterPath = parsed.afterPath;
    afterLine = parsed.afterLine as number;
    cursorIndexVersion = parsed.indexVersion;
  }
  const directFile = isDirectory ? undefined : await workspace.readStableFile(relativePath, false);
  const index = isDirectory ? await workspace.getWorkspaceIndex() : { version: directFile!.digest, files: [{ path: requestPath }] };
  if (cursorIndexVersion && cursorIndexVersion !== index.version) {
    throw new HarnessWorkspaceError("The pagination cursor is stale because the workspace changed.");
  }
  const prefix = requestPath === "." ? "" : `${requestPath}/`;
  const needle = caseSensitive ? query : query.toLocaleLowerCase();
  const matches: SearchMatch[] = [];
  let hasMore = false;
  let characters = 0;
  const coverage = searchCoverage();
  const candidateIndex = afterPath
    ? firstPathAtLeast(index.files, afterPath)
    : requestPath === "."
      ? 0
      : firstPathAtLeast(index.files, prefix);
  // '0' immediately follows '/' in UTF-16 ordering, bounding every descendant.
  for await (const batch of boundedBatches(
    isDirectory ? index.files.slice(candidateIndex, requestPath === "." ? undefined : firstPathAtLeast(index.files, `${requestPath}0`)) : [{ path: requestPath }],
    async (candidate) => {
      try { const file = directFile ?? await workspace.readStableFile(candidate.path, false); coverage.inspectedFiles++; return file; }
      catch (error) { skipSearchFile(coverage, error); return undefined; }
    }
  )) {
    for (const file of batch) {
      if (!file) continue;
      const candidate = file;
      const lines = file.contents.toString("utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const lineNumber = index + 1;
        if (candidate.path === afterPath && lineNumber <= afterLine) continue;
        const line = lines[index] ?? "";
        if (!(caseSensitive ? line : line.toLocaleLowerCase()).includes(needle)) continue;
        const match = { path: candidate.path, line: lineNumber, text: truncate(line, 500), digest: file.digest };
        const size = JSON.stringify(match).length + 1;
        if (matches.length >= limit || characters + size > MAX_SEARCH_CHARACTERS) {
          hasMore = true;
          break;
        }
        matches.push(match); characters += size;
      }
      if (hasMore) break;
    }
    if (hasMore) break;
  }
  const render = () => {
    const last = matches.at(-1);
    return {
    matches,
    coverage: reportCoverage(coverage, hasMore),
    truncated: hasMore,
    ...(hasMore && last ? {
      nextCursor: cursorEncode({
        v: 2,
        kind: "search",
        path: requestPath,
        query,
        caseSensitive,
        limit,
        afterPath: last.path,
        afterLine: last.line,
        indexVersion: index.version
      })
    } : {})
    };
  };
  while (JSON.stringify(render()).length > 32_000) {
    if (!matches.length) throw new HarnessWorkspaceError("Search metadata exceeds the output limit; narrow the request.");
    matches.pop(); hasMore = true;
  }
  return render();
}

export async function searchMany(
  workspace: Pick<WorkspaceOperations, "safePath" | "root" | "getWorkspaceIndex" | "readStableFile">,
  queries: readonly SearchManyQuery[],
  relativePath = ".",
  options: SearchManyOptions = {}
) {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > MAX_SEARCH_MANY_QUERIES) {
    throw new HarnessWorkspaceError(`searchMany requires between 1 and ${MAX_SEARCH_MANY_QUERIES} queries.`);
  }
  const limitPerQuery = options.limitPerQuery ?? 50;
  if (!Number.isSafeInteger(limitPerQuery) || limitPerQuery < 1 || limitPerQuery > MAX_SEARCH_MANY_MATCHES ||
    limitPerQuery * queries.length > MAX_SEARCH_MANY_MATCHES) {
    throw new HarnessWorkspaceError(`searchMany allows at most ${MAX_SEARCH_MANY_MATCHES} aggregate matches.`);
  }
  const coverage = searchCoverage();
  let characters = 0;
  let outputFull = false;
  const seen = new Set<string>();
  const states = queries.map((input) => {
    if (!input.query || input.query.length > 200) throw new HarnessWorkspaceError("Each search query must be between 1 and 200 characters.");
    const caseSensitive = input.caseSensitive ?? false;
    const key = `${caseSensitive ? "1" : "0"}\0${input.query}`;
    if (seen.has(key)) throw new HarnessWorkspaceError("searchMany queries must be unique.");
    seen.add(key);
    return {
      query: input.query,
      caseSensitive,
      needle: caseSensitive ? input.query : input.query.toLocaleLowerCase(),
      matches: [] as SearchMatch[],
      truncated: false
    };
  });
  const start = await workspace.safePath(relativePath);
  const isDirectory = (await lstat(start.path)).isDirectory();
  const requestPath = wirePath(path.relative(workspace.root, start.path)) || ".";
  const prefix = requestPath === "." ? "" : `${requestPath}/`;
  const index = isDirectory ? await workspace.getWorkspaceIndex() : undefined;
  const candidateIndex = requestPath === "." ? 0 : firstPathAtLeast(index?.files ?? [], prefix);
  // Exact-file reads use the same descriptor-bound protections as readFile.
  const candidates = index ? index.files.slice(candidateIndex, requestPath === "." ? undefined : firstPathAtLeast(index.files, `${requestPath}0`)) : [{ path: requestPath }];
  for await (const batch of boundedBatches(
    candidates,
    async (candidate) => {
      try { const file = await workspace.readStableFile(candidate.path, false); coverage.inspectedFiles++; return file; }
      catch (error) { if (!isDirectory) throw error; skipSearchFile(coverage, error); return undefined; }
    }
  )) {
    for (const file of batch) {
      if (!file) continue;
      const candidate = file;
      const lines = file.contents.toString("utf8").split(/\r?\n/);
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex] ?? "";
        const foldedLine = line.toLocaleLowerCase();
        for (const state of states) {
          if (state.truncated || !(state.caseSensitive ? line : foldedLine).includes(state.needle)) continue;
          if (state.matches.length >= limitPerQuery) {
            state.truncated = true;
            continue;
          }
          const match = {
            path: candidate.path,
            line: lineIndex + 1,
            text: truncate(line, 500),
            digest: file.digest
          };
          const size = JSON.stringify(match).length + 1;
          if (characters + size > MAX_SEARCH_CHARACTERS) { outputFull = true; break; }
          state.matches.push(match); characters += size;
        }
        if (outputFull) break;
      }
      if (outputFull || states.every((state) => state.truncated)) break;
    }
    if (outputFull || states.every((state) => state.truncated)) break;
  }
  const render = () => ({
    coverage: reportCoverage(coverage, outputFull || states.some(state => state.truncated)),
    outputTruncated: outputFull,
    continuation: "For a truncated query, use search_files with that query and its nextCursor, or narrow to the returned file/line locations.",
    results: states.map(({ needle: _needle, ...state }) => {
      const last = state.matches.at(-1);
      const truncated = state.truncated || outputFull;
      return { ...state, truncated, ...(truncated && last ? { nextCursor: cursorEncode({ v: 2, kind: "search", path: requestPath,
        query: state.query, caseSensitive: state.caseSensitive, limit: limitPerQuery, afterPath: last.path, afterLine: last.line,
        indexVersion: index?.version ?? last.digest }) } : {}) };
    })
  });
  // Cursors repeat path/query metadata. Include that overhead in the actual
  // serialized response ceiling, including a ten-query batch with long paths.
  while (JSON.stringify(render()).length > 32_000) {
    const largest = states.filter(state => state.matches.length).sort((a, b) =>
      JSON.stringify(b.matches).length - JSON.stringify(a.matches).length)[0];
    if (!largest) throw new HarnessWorkspaceError("Search metadata exceeds the output limit; narrow the request.");
    largest.matches.pop(); largest.truncated = true; outputFull = true;
  }
  return render();
}

const MAX_READ_BATCH_FILES = 20;
const MAX_READ_BATCH_BYTES = 2 * MAX_FILE_BYTES;
const MAX_SEARCH_MANY_QUERIES = 10;
const MAX_SEARCH_MANY_MATCHES = 500;
const MAX_SEARCH_CHARACTERS = 28_000;
const searchCoverage = () => ({ inspectedFiles: 0, skippedFiles: 0, incomplete: false,
  skippedReasons: { tooLarge: 0, unsafe: 0, unreadable: 0 } });
const skipSearchFile = (coverage: ReturnType<typeof searchCoverage>, error: unknown) => {
  coverage.skippedFiles++; coverage.incomplete = true;
  coverage.skippedReasons[error instanceof FileSizeLimitError ? "tooLarge" : error instanceof UnsafeFileTypeError ? "unsafe" : "unreadable"]++;
};
const cursorEncode = (value: ListCursor | SearchCursor) => Buffer.from(JSON.stringify(value)).toString("base64url");
const cursorDecode = (value: string): unknown => {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new HarnessWorkspaceError("The pagination cursor is invalid.");
  }
};

const firstPathAtLeast = (files: readonly CollectedFile[], target: string) => {
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((files[middle]?.path ?? "") < target) low = middle + 1;
    else high = middle;
  }
  return low;
};

const firstPathAfter = (files: readonly CollectedFile[], target: string) => {
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((files[middle]?.path ?? "") <= target) low = middle + 1;
    else high = middle;
  }
  return low;
};

// Preserve the public declaration order independently of TypeScript spread inference.
function reportCoverage(coverage: ReturnType<typeof searchCoverage>, truncated: boolean): {
  inspectedFiles: number;
  skippedFiles: number;
  skippedReasons: { tooLarge: number; unsafe: number; unreadable: number };
  incomplete: boolean;
} {
  return { ...coverage, incomplete: coverage.incomplete || truncated };
}
