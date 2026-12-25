"use strict";

const fs = require("fs/promises");
const { createHash } = require("crypto");
const { constants, realpathSync } = require("fs");
const path = require("path");
const { analyzeAsync, compress } = require("sentinel-ir");
const { AccessError, resolveInside, isInside, isAnalyzable, plainPath, baseRoot, candidateRoots, realpath, SUPPORTED_LIST, SCRIPT_LIST, CI_LIST, CI_DIRS, analysisTarget } = require("./paths");
const { isExcluded, NONE } = require("./exclude");

// O_NONBLOCK: opening a FIFO swapped in after listing must not block the
// server forever. Neither flag exists on Windows; the inode check covers that.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

class TooLargeError extends AccessError {}
class HardlinkError extends AccessError {}
class ExcludedError extends AccessError {}

function excludedError(label) {
    return new ExcludedError(`Excluded by the user's settings: ${label}. Do not try to read it another way.`);
}

// Checked before the path is looked up, so the answer is the same whether or
// not the excluded file exists, and again on the real path (symlinks, "..",
// Windows short names, letter case).
function resolveAllowed(requested, roots, excluder) {
    if (excluder.active && roots.length && typeof requested === "string" && requested.trim() !== "" && !requested.includes("\0")) {
        const plain = plainPath(requested);
        if (isExcluded(path.resolve(baseRoot(plain, roots), plain), roots, excluder)) throw excludedError(requested);
    }
    // A relative path that exists in several allowed folders is refused: the
    // agent may have it from a scan of another folder than the first.
    if (roots.length > 1 && typeof requested === "string" && requested.trim() !== "" && !requested.includes("\0")) {
        const plain = plainPath(requested);
        const found = candidateRoots(plain, roots).filter((c) => !isExcluded(c.real, roots, excluder));
        if (found.length > 1) {
            throw new AccessError(`Ambiguous path: ${requested} exists in ${found.length} allowed folders (${found.map((c) => c.root).join(", ")}). ` +
                `Pass the full path, e.g. ${path.join(found[0].root, plain)}`);
        }
    }
    const resolved = resolveInside(requested, roots);
    if (isExcluded(resolved.real, roots, excluder)) throw excludedError(requested);
    return resolved;
}

// Reads the file that is actually opened, not the one checked earlier: the
// path may be swapped for a symlink between the check and the read. The open
// handle must be a regular file whose inode is the one now found at a real
// path inside the allowed folders, and at most maxFileBytes are read.
async function readInside(full, roots, maxFileBytes, label, excluder = NONE, onRead = null, onDecodeProblem = null) {
    let handle;
    try {
        handle = await fs.open(full, OPEN_FLAGS);
    } catch (err) {
        if (err && err.code === "ELOOP") throw new AccessError(`Access denied: ${label} is a symlink`);
        throw err;
    }
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile()) throw new AccessError(`Not a file: ${label}`);
        if (opened.size > BigInt(maxFileBytes)) {
            throw new TooLargeError(`File too large: ${label} is ${opened.size} bytes, limit is ${maxFileBytes}`);
        }
        // Same realpath as resolveInside: on Windows fs.promises.realpath
        // expands 8.3 short names (GITLAB~1) and would never match the roots.
        const real = realpath(full);
        const current = await fs.stat(real, { bigint: true });
        if (!roots.some((r) => isInside(real, r)) || current.dev !== opened.dev || current.ino !== opened.ino) {
            throw new AccessError(`Access denied: ${label} changed while it was being read`);
        }
        if (isExcluded(real, roots, excluder)) throw excludedError(label);
        // Another name of the same file may lie outside the allowed folders,
        // and where it lies cannot be found out, so such files are refused.
        // Both counts: the handle's alone can read 1 while the path is swapped.
        const links = opened.nlink > current.nlink ? opened.nlink : current.nlink;
        if (links > 1n) {
            throw new HardlinkError(`Access denied: ${label} has ${links} hard links; files with more than one are refused`);
        }
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
            if (!bytesRead) break;
            length += bytesRead;
        }
        if (length > maxFileBytes) throw new TooLargeError(`File too large: ${label} grew past the limit of ${maxFileBytes} bytes`);
        if (length === buffer.length) throw new AccessError(`Access denied: ${label} changed while it was being read`);
        // The audit log records which bytes were read, never the bytes.
        if (onRead) onRead(createHash("sha256").update(buffer.subarray(0, length)).digest("hex"));
        const { text, problem } = decode(buffer.subarray(0, length));
        if (problem && onDecodeProblem) onDecodeProblem(problem);
        return text;
    } finally {
        await handle.close();
    }
}

// UTF-16 with a byte order mark (Windows editors, PowerShell) would read as
// broken code in UTF-8. Bytes that are not valid text are still analyzed (with
// U+FFFD in their place), so one stray byte cannot hide a file from the risk
// counts; the result is marked incomplete instead of complete.
function decode(bytes) {
    let encoding = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
    const input = encoding === "utf-8" ? bytes : bytes.subarray(2);
    let text;
    let problem = null;
    try {
        text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
        text = new TextDecoder(encoding, { ignoreBOM: true }).decode(input);
        problem = `not valid ${encoding.toUpperCase()} text; invalid bytes were read as U+FFFD`;
    }
    if (!problem && text.includes("\0")) problem = "contains a NUL character (binary-looking text)";
    return { text, problem };
}

// A file whose bytes were not all valid text is never reported as complete.
function markDecodeProblem(ir, problem) {
    if (!problem) return ir;
    const note = `Text encoding: ${problem}`;
    ir.analysisStatus = "incomplete";
    ir.facts = { ...ir.facts, parseError: ir.facts?.parseError ? `${note}; ${ir.facts.parseError}` : note };
    return ir;
}

function realNative(p) {
    try { return realpathSync.native(p); } catch { return p; }
}

const NOT_SCANNED_CAP = 10000;
const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "venv", "site-packages"]);
// Cargo marks its build folder with a CACHEDIR.TAG (cache directory tagging
// spec); a plain folder named "target" in a JS project is still scanned.
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
async function isCargoTarget(dir) {
    let handle;
    try {
        const tag = path.join(dir, "CACHEDIR.TAG");
        if (!(await fs.lstat(tag)).isFile()) return false;
        handle = await fs.open(tag, OPEN_FLAGS);
        const buffer = Buffer.alloc(CACHEDIR_SIGNATURE.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.toString("latin1", 0, bytesRead) === CACHEDIR_SIGNATURE;
    } catch {
        return false;
    } finally {
        await handle?.close();
    }
}

const RISK_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

async function analyzeCode(code, target, language) {
    const options = {};
    if (typeof target === "string" && target) options.target = target;
    if (typeof language === "string" && language) options.language = language;
    const ir = await analyzeAsync(code, options);
    return compress(ir);
}

// A CI file shown by a short path is analyzed under its CI path; the answer
// keeps the shown path, so it can be passed back to analyze_file.
async function analyzeShown(code, real, shown) {
    const target = analysisTarget(real, shown);
    const ir = await analyzeCode(code, target);
    if (target !== shown && ir.mission) ir.mission.target = shown;
    return ir;
}

async function analyzeFile(requested, roots, { maxFileBytes, excluder = NONE, hashes = null }) {
    const { real, display } = resolveAllowed(requested, roots, excluder);
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new AccessError(`Not a file: ${requested}`);
    if (!isAnalyzable(real)) {
        throw new AccessError(`Unsupported file type: ${requested} (only ${SUPPORTED_LIST}; scripts ${SCRIPT_LIST}, Makefile, configure, install, Dockerfile; CI files ${CI_LIST})`);
    }
    if (stat.size > maxFileBytes) {
        throw new AccessError(`File too large: ${requested} is ${stat.size} bytes, limit is ${maxFileBytes}`);
    }
    let sha256 = null;
    let problem = null;
    const code = await readInside(real, roots, maxFileBytes, requested, excluder, (h) => {
        sha256 = h;
        if (hashes) hashes.set(display, h);
    }, (p) => { problem = p; });
    // The hash of the exact bytes analyzed: compare it before acting on the file.
    return { ...markDecodeProblem(await analyzeShown(code, real, display), problem), sha256 };
}

// Breadth-first, sorted walk. Symlinks are never followed; node_modules, .git,
// __pycache__, venv, site-packages, hidden folders other than .github, .circleci and
// .buildkite (CI pipelines) and Cargo build folders
// (target/ with a CACHEDIR.TAG, listed in skipped.cargoTarget) are skipped. Excluded
// files and folders are only counted: their names can be private too.
async function collectFiles(dir, root, { maxFiles, maxFileBytes, recursive, excluder = NONE }) {
    const skipped = { excluded: 0, tooLarge: [], symlinks: 0, unreadable: [], hardlinks: [], cargoTarget: [] };
    // Exclusions match the real names: on Windows dir may be spelled with
    // short names (SRC~1) that the patterns do not know.
    const prefix = excluder.active ? path.relative(realNative(root), realNative(dir)) : "";
    const walk = {
        files: [], skipped, truncated: false, notScanned: 0, capped: false,
        queue: [dir], current: null, entries: [], looked: 0
    };

    // Collects files until max_files. countRest(deadline) then resumes the same walk and only
    // counts the source files left out, so analysis does not wait for it.
    async function step(deadline) {
        while (!walk.capped) {
            if (!walk.entries.length) {
                if (!walk.queue.length) return;
                walk.current = walk.queue.shift();
                try {
                    walk.entries = (await fs.readdir(walk.current, { withFileTypes: true }))
                        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
                } catch {
                    // Removed or made unreadable while the scan runs.
                    skipped.unreadable.push(path.relative(root, walk.current).split(path.sep).join("/") || ".");
                }
                continue;
            }
            const entry = walk.entries.shift();
            if (walk.truncated && (++walk.looked > NOT_SCANNED_CAP || Date.now() >= deadline)) {
                walk.capped = true;
                return;
            }
            const full = path.join(walk.current, entry.name);
            const rel = path.relative(root, full).split(path.sep).join("/");
            if (excluder.active && excluder.matches(path.join(prefix, path.relative(dir, full)))) {
                skipped.excluded++;
            } else if (entry.isSymbolicLink()) {
                skipped.symlinks++;
            } else if (entry.isDirectory()) {
                if (!recursive || SKIP_DIRS.has(entry.name) || (entry.name.startsWith(".") && !CI_DIRS.has(entry.name.toLowerCase()))) continue;
                if (entry.name === "target" && await isCargoTarget(full)) skipped.cargoTarget.push(rel);
                else walk.queue.push(full);
            } else if (entry.isFile() && isAnalyzable(full)) {
                if (walk.truncated) {
                    walk.notScanned++;
                    continue;
                }
                let size, nlink;
                try {
                    ({ size, nlink } = await fs.lstat(full));
                } catch {
                    skipped.unreadable.push(rel);
                    continue;
                }
                // Skipped files do not take places in max_files.
                if (size > maxFileBytes) {
                    skipped.tooLarge.push(rel);
                } else if (nlink > 1) {
                    skipped.hardlinks.push(rel);
                } else if (walk.files.length >= maxFiles) {
                    walk.truncated = true;
                    walk.notScanned++;
                    return;
                } else {
                    walk.files.push({ full, rel });
                }
            }
        }
    }

    await step(Infinity);
    return {
        files: walk.files,
        skipped,
        truncated: walk.truncated,
        // Looks at no more than NOT_SCANNED_CAP further entries and stops at the deadline;
        // capped means notScanned is only a lower bound.
        countRest: async (deadline) => {
            if (walk.truncated) await step(deadline);
            return { notScanned: walk.notScanned, capped: walk.capped };
        }
    };
}

// Signal kinds by the risk level they set (sentinel-ir riskOf). Kinds that do
// not set a level (process_exit, secret_access, env_dump, browser_storage_dump) are only in analyze_file.
const SIGNAL_RISK = {
    dynamic_code: "critical", process_spawn: "critical", child_process_import: "critical",
    unsafe_deserialization: "critical", native_code: "critical", env_exfiltration: "critical",
    browser_exfiltration: "critical", credential_exfiltration: "critical", dns_exfiltration: "critical",
    destructive_fs: "high", dynamic_import: "high", dynamic_reference: "high",
    disk_write: "medium", outbound_http: "medium", inbound_http: "medium",
    crypto_use: "medium", secret_comparison: "medium", suspicious_text: "medium", credential_read: "medium"
};
const SUMMARY_SIGNALS = 3;
const SIGNAL_CHARS = 120;

// Signals quote code (a 5000-character identifier stays 5000 characters), so
// the code part is cut; kind and line are kept.
function shortSignal(signal) {
    if (signal.length <= SIGNAL_CHARS) return signal;
    const at = signal.lastIndexOf("@");
    const line = at > 0 ? signal.slice(at) : "";
    let end = SIGNAL_CHARS - line.length - 1;
    const unit = signal.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end--;
    return signal.slice(0, end) + "\u2026" + line;
}

// The short entry analyze_directory returns by default: enough to rank files
// and see why each has its risk, without the full facts.
function summaryEntry(rel, ir) {
    const risk = ir.world.risk;
    const signals = (ir.facts.riskSignals || []).filter((s) => SIGNAL_RISK[s.slice(0, s.indexOf(":"))] === risk);
    const entry = {
        path: rel,
        risk,
        analysisStatus: ir.analysisStatus,
        language: ir.language,
        lines: ir.summary.lines,
        operations: ir.facts.operations || [],
        riskSignals: signals.slice(0, SUMMARY_SIGNALS).map(shortSignal)
    };
    if (signals.length > SUMMARY_SIGNALS) entry.moreRiskSignals = signals.length - SUMMARY_SIGNALS;
    if (ir.facts.parseError) entry.parseError = ir.facts.parseError;
    if (ir.analysisStatus !== "complete" && ir.forbidden?.length) entry.forbidden = ir.forbidden;
    return entry;
}

function fullEntry(rel, ir) {
    return {
        path: rel,
        analysisStatus: ir.analysisStatus,
        language: ir.language,
        risk: ir.world.risk,
        objective: ir.mission.objective,
        forbidden: ir.forbidden,
        lines: ir.summary.lines,
        facts: ir.facts
    };
}

async function analyzeDirectory(
    requested,
    roots,
    { maxFiles, maxFileBytes, recursive = true, timeBudgetMs = Infinity, detail = "summary", excluder = NONE, hashes = null, defaulted = false }
) {
    const started = Date.now();
    // Without a path: the first allowed folder ("." would exist in all of them).
    const { real, root, display } = resolveAllowed(defaulted && roots.length ? roots[0] : requested, roots, excluder);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new AccessError(`Not a folder: ${requested}`);

    const walked = await collectFiles(real, root, { maxFiles, maxFileBytes, recursive, excluder });
    const { truncated, countRest } = walked;
    // With several folders every path in the answer is a full path, so it can
    // be passed to analyze_file as is.
    const shown = roots.length > 1 ? (rel) => path.join(root, rel) : (rel) => rel;
    const files = walked.files.map((f) => ({ full: f.full, rel: shown(f.rel), own: f.rel }));
    // countRest adds to these lists too; they are shown after it.
    const { skipped } = walked;
    const results = [];
    const notAnalyzed = [];
    for (const { full, rel, own } of files) {
        // A running analysis cannot be interrupted, so the budget only stops
        // new files from starting; the rest are listed in notAnalyzed.
        if (notAnalyzed.length || Date.now() - started >= timeBudgetMs) {
            notAnalyzed.push(rel);
            continue;
        }
        // One file that cannot be read or analyzed must not hide the others.
        let ir;
        let hash = null;
        let problem = null;
        try {
            const code = await readInside(full, [root], maxFileBytes, rel, excluder, (h) => { hash = h; }, (p) => { problem = p; });
            ir = markDecodeProblem(await analyzeShown(code, full, rel), problem);
            if (hashes) hashes.set(rel, hash);
        } catch (err) {
            if (err instanceof ExcludedError) {
                skipped.excluded++;
                continue;
            }
            const list = err instanceof TooLargeError ? skipped.tooLarge
                : err instanceof HardlinkError ? skipped.hardlinks : skipped.unreadable;
            list.push(own);
            continue;
        }
        results.push({ ...(detail === "full" ? fullEntry(rel, ir) : summaryEntry(rel, ir)), sha256: hash });
    }
    results.sort((a, b) =>
        ((RISK_ORDER[a.risk] ?? 9) - (RISK_ORDER[b.risk] ?? 9)) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const { notScanned, capped } = await countRest(started + timeBudgetMs);
    for (const k of ["tooLarge", "unreadable", "hardlinks", "cargoTarget"]) skipped[k] = skipped[k].map(shown);

    const riskCounts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const r of results) if (r.risk in riskCounts) riskCounts[r.risk]++;

    // Files whose analysis did not finish are listed on their own: their risk
    // is not reliable, so sorting alone would bury them under riskier files.
    const incomplete = results.filter((r) => r.analysisStatus !== "complete").map((r) => r.path).sort();
    const statusCounts = { complete: results.length - incomplete.length, incomplete: incomplete.length };

    // riskCounts of a partial scan must not read as a clean folder.
    const left = [];
    if (truncated) left.push(`${capped ? "at least " : ""}${notScanned} more source file(s) past max_files ${maxFiles}`);
    if (notAnalyzed.length) left.push(`${notAnalyzed.length} file(s) in notAnalyzed (time budget)`);
    const warning = left.length
        ? `Partial result: ${left.join(" and ")} were not analyzed. riskCounts and files cover only the ${results.length} analyzed file(s), ` +
          "so this is not a clean result for the folder. Call again with a larger max_files or on subfolders."
        : undefined;

    // Without a path only the first allowed folder is scanned; the others must not go unnoticed.
    const others = defaulted ? roots.filter((r) => r !== root) : [];
    const note = others.length
        ? `Scanned only the first allowed folder (${root}). ${others.length} more allowed folder(s) were not scanned: ` +
          "call again with path set to each folder in otherFolders."
        : undefined;

    return {
        folder: display,
        ...(warning ? { warning } : {}),
        ...(note ? { note, otherFolders: others } : {}),
        ...(roots.length > 1 ? { allowedFolders: roots } : {}),
        analyzed: results.length,
        truncated,
        notScanned,
        ...(capped ? { notScannedAtLeast: true } : {}),
        maxFiles,
        detail,
        timedOut: notAnalyzed.length > 0,
        notAnalyzed,
        skipped,
        riskCounts,
        statusCounts,
        incomplete,
        files: results
    };
}

module.exports = { analyzeCode, analyzeFile, analyzeDirectory, readInside, summaryEntry, SKIP_DIRS };
