#!/usr/bin/env node
/**
 * Zero-dependency release validator, `updates.json` syncer, and ZIP bundler.
 *
 * Usage:
 *   node scripts/package-release.mjs
 *   node scripts/package-release.mjs --dry-run
 *   node scripts/package-release.mjs --urgency critical --summary "Fix SCFTA selector change"
 *
 * What it does:
 *   1. Reads `extension/manifest.json` and validates its SemVer `version`.
 *   2. Verifies `CHANGELOG.md` has a matching `## [X.Y.Z] - YYYY-MM-DD` section.
 *   3. Syncs `updates.json` with the version, release date, URLs, urgency, and summary.
 *   4. Bundles `extension/` contents (with `manifest.json` at the archive root) into
 *      `dist/ffxiv-ticket-watcher-vX.Y.Z.zip`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_URL = 'https://github.com/AkshayMysore87/ffxiv-ticket-watcher';
const VALID_URGENCIES = new Set(['optional', 'recommended', 'critical']);

/**
 * Generates GitHub's Markdown heading anchor for a Keep a Changelog heading
 * such as `## [1.1.0] - 2026-12-07` -> `110---2026-12-07`.
 */
export function buildChangelogAnchor(version, releasedAt) {
  const raw = releasedAt ? `${version} - ${releasedAt}` : version;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * Extracts a version's release date, body markdown, and first bullet summary from
 * a Keep a Changelog formatted `CHANGELOG.md`. Returns `null` if no matching section exists.
 */
export function extractChangelogSection(changelogMarkdown, version) {
  const escaped = String(version || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRe = new RegExp(
    `^##\\s+\\[${escaped}\\](?:\\s+-\\s+(\\d{4}-\\d{2}-\\d{2}))?\\s*$`,
    'm',
  );
  const match = headingRe.exec(changelogMarkdown);
  if (!match) return null;

  const releasedAt = match[1] || null;
  const startIdx = match.index + match[0].length;
  const rest = changelogMarkdown.slice(startIdx);
  const nextHeadingMatch = /^##\s+\[/m.exec(rest);
  const rawBody = nextHeadingMatch ? rest.slice(0, nextHeadingMatch.index) : rest;
  // Strip trailing Markdown link reference definitions (e.g. `[1.1.0]: https://...`).
  const body = rawBody
    .replace(/\r\n/g, '\n')
    .replace(/^\[[^\]]+\]:\s+https?:\/\/.+$/gm, '')
    .trim();

  const bullets = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) =>
      line
        .slice(2)
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim(),
    );

  return {
    version,
    releasedAt,
    body,
    bullets,
    defaultSummary: bullets[0] ? bullets[0].slice(0, 180) : `Release v${version}`,
  };
}

/** Builds the canonical `updates.json` object for a validated release version. */
export function buildUpdatesManifest({
  version,
  releasedAt,
  urgency = 'optional',
  summary,
  repoUrl = REPO_URL,
}) {
  const resolvedUrgency = VALID_URGENCIES.has(urgency) ? urgency : 'optional';
  const anchor = buildChangelogAnchor(version, releasedAt);
  const tag = `v${version}`;
  return {
    latestVersion: version,
    releasedAt: releasedAt || new Date().toISOString().slice(0, 10),
    urgency: resolvedUrgency,
    summary: String(summary || `Release ${tag}`).trim().slice(0, 200),
    downloadUrl: `${repoUrl}/releases/tag/${tag}`,
    zipUrl: `${repoUrl}/releases/download/${tag}/ffxiv-ticket-watcher-${tag}.zip`,
    changelogUrl: `${repoUrl}/blob/main/CHANGELOG.md#${anchor}`,
  };
}

function parseCliArgs(argv) {
  const opts = { dryRun: false, urgency: null, summary: null, notesOut: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--urgency' && argv[i + 1]) {
      opts.urgency = argv[++i];
    } else if (arg === '--summary' && argv[i + 1]) {
      opts.summary = argv[++i];
    } else if (arg === '--notes-out' && argv[i + 1]) {
      opts.notesOut = argv[++i];
    }
  }
  return opts;
}

function createZipArchive(extensionDir, outZipPath) {
  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  if (fs.existsSync(outZipPath)) {
    fs.unlinkSync(outZipPath);
  }

  if (process.platform === 'win32') {
    const escapedDir = extensionDir.replace(/'/g, "''");
    const escapedZip = outZipPath.replace(/'/g, "''");
    // Use .NET ZipArchive with POSIX forward-slash entry paths so the archive extracts
    // cleanly on Windows, macOS, Linux, and browser extension stores.
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$root = (Resolve-Path '${escapedDir}').Path`,
      `$zip = [System.IO.Compression.ZipFile]::Open('${escapedZip}', 'Create')`,
      'try {',
      '  Get-ChildItem -Path $root -Recurse -File | ForEach-Object {',
      '    $rel = $_.FullName.Substring($root.Length).TrimStart("\\", "/").Replace("\\", "/")',
      '    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null',
      '  }',
      '} finally {',
      '  $zip.Dispose()',
      '}',
    ].join('; ');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { stdio: 'inherit' },
    );
  } else {
    execFileSync('zip', ['-r', '-q', outZipPath, '.'], {
      cwd: extensionDir,
      stdio: 'inherit',
    });
  }
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, '..');
  const extensionDir = path.join(rootDir, 'extension');
  const manifestPath = path.join(extensionDir, 'manifest.json');
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const updatesPath = path.join(rootDir, 'updates.json');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = String(manifest.version || '').trim();
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new Error(`Invalid manifest.json version: "${version}"`);
  }

  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  const section = extractChangelogSection(changelogText, version);
  if (!section) {
    throw new Error(
      `CHANGELOG.md is missing a section heading "## [${version}] - YYYY-MM-DD". Add release notes before packaging.`,
    );
  }

  let existingUpdates = null;
  if (fs.existsSync(updatesPath)) {
    try {
      existingUpdates = JSON.parse(fs.readFileSync(updatesPath, 'utf8'));
    } catch {
      existingUpdates = null;
    }
  }

  const preservedSummary =
    existingUpdates?.latestVersion === version ? existingUpdates.summary : null;
  const resolvedUrgency = opts.urgency || existingUpdates?.urgency || 'optional';
  if (!VALID_URGENCIES.has(resolvedUrgency)) {
    throw new Error(`Invalid --urgency "${resolvedUrgency}". Use optional, recommended, or critical.`);
  }

  const updatesManifest = buildUpdatesManifest({
    version,
    releasedAt: section.releasedAt,
    urgency: resolvedUrgency,
    summary: opts.summary || preservedSummary || section.defaultSummary,
  });

  const outZipPath = path.join(rootDir, 'dist', `ffxiv-ticket-watcher-v${version}.zip`);

  if (opts.dryRun) {
    console.log('[dry-run] Validated manifest.json and CHANGELOG.md for v' + version);
    console.log('[dry-run] Would write updates.json:\n' + JSON.stringify(updatesManifest, null, 2));
    console.log('[dry-run] Would bundle archive:', outZipPath);
    return;
  }

  fs.writeFileSync(updatesPath, `${JSON.stringify(updatesManifest, null, 2)}\n`, 'utf8');
  createZipArchive(extensionDir, outZipPath);

  if (opts.notesOut) {
    const notesPath = path.resolve(rootDir, opts.notesOut);
    fs.mkdirSync(path.dirname(notesPath), { recursive: true });
    const notesContent = [
      section.body,
      '',
      '---',
      '### How to Update (Keep Your Settings)',
      '- **`git clone` users**: Run `git pull`, then click **Reload (`↻`)** in `chrome://extensions`.',
      '- **`.zip` users**: Extract `ffxiv-ticket-watcher-v' + version + '.zip` **over your existing `extension/` folder**, then click **Reload (`↻`)** in `chrome://extensions`.',
    ].join('\n');
    fs.writeFileSync(notesPath, `${notesContent}\n`, 'utf8');
  }

  console.log(`Synced updates.json for v${version}`);
  console.log(`Created release archive: ${outZipPath}`);
  console.log('\nNext steps to publish on GitHub:');
  console.log(`  1. Commit extension/manifest.json, CHANGELOG.md, and updates.json`);
  console.log(`  2. git tag v${version} && git push origin main --tags`);
  console.log(`  3. Create GitHub Release v${version} and attach ${path.basename(outZipPath)}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`Release packaging failed: ${err.message}`);
    process.exit(1);
  }
}
