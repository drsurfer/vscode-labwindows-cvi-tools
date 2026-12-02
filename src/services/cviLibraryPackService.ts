import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

interface PackIdentity {
  id?: string;
  name?: string;
  language?: string;
  version?: string;
}

interface PackFileStamp {
  sourceMtimeMs: number;
  sourceSize: number;
  targetMtimeMs: number;
  targetSize: number;
}

interface SeedStampData {
  version: number;
  legacyChecked: boolean;
  packs: Record<string, PackFileStamp>;
  jsonFiles: string[];
}

const SEED_STAMP_FILE = '.pack-seed.stamp';
const SEED_STAMP_VERSION = 1;

function readHeaderStringField(headerText: string, key: string): string | undefined {
  const regex = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const match = headerText.match(regex);
  if (!match) {
    return undefined;
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

function readPackIdentity(filePath: string): PackIdentity | undefined {
  try {
    // Fast path: pack metadata keys live at the top of bundled JSON files (avoids parsing >15 MB).
    const fd = fs.openSync(filePath, 'r');
    let head = '';
    try {
      const buffer = Buffer.allocUnsafe(4096);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      head = buffer.toString('utf8', 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
    const id = readHeaderStringField(head, 'id');
    const name = readHeaderStringField(head, 'name');
    const language = readHeaderStringField(head, 'language');
    const version = readHeaderStringField(head, 'version');
    if (id || version) {
      return { id, name, language, version };
    }

    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as PackIdentity;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeVersion(version: string | undefined): string {
  return String(version || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '_');
}

function isRootBackupFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.includes('.backup-') || lower.endsWith('.bak') || lower.endsWith('.backup.json');
}

function createBackupPath(target: string, previousVersion: string | undefined): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = sanitizeVersion(previousVersion);
  const packStem = path.basename(target, path.extname(target)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'library_pack';
  const backupDirectory = path.join(path.dirname(target), '_backups');
  fs.mkdirSync(backupDirectory, { recursive: true });
  return path.join(backupDirectory, `${packStem}.backup-${suffix}-${timestamp}.json`);
}

function backupFile(target: string, previousVersion: string | undefined): string {
  const backup = createBackupPath(target, previousVersion);
  fs.copyFileSync(target, backup);
  return backup;
}

function moveLegacyRootBackups(targetDirectory: string, output: vscode.OutputChannel): void {
  if (!fs.existsSync(targetDirectory)) {
    return;
  }

  for (const entry of fs.readdirSync(targetDirectory)) {
    if (!entry.toLowerCase().endsWith('.json') || !isRootBackupFileName(entry)) {
      continue;
    }

    const source = path.join(targetDirectory, entry);
    if (!fs.statSync(source).isFile()) {
      continue;
    }

    const destination = createBackupPath(source, readPackIdentity(source)?.version || 'legacy-root-backup');
    try {
      fs.renameSync(source, destination);
      output.appendLine(`[CVI Libraries] Moved old pack backup out of the active pack directory: ${destination}`);
    } catch {
      try {
        fs.copyFileSync(source, destination);
        fs.rmSync(source, { force: true });
        output.appendLine(`[CVI Libraries] Copied old pack backup out of the active pack directory: ${destination}`);
      } catch (error) {
        output.appendLine(`[CVI Libraries] Failed to move old pack backup ${source}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/**
 * Seed or upgrade the writable CVI library pack used by the embedded explorer.
 *
 * The explorer edits a global-storage copy rather than the packaged JSON. When
 * the bundled pack version changes, the previous writable copy is backed up and
 * replaced so that newly shipped CVI metadata becomes visible immediately.
 * User modifications remain recoverable from the timestamped backup folder.
 */
function seedOrUpgradeBundledPack(context: vscode.ExtensionContext, output: vscode.OutputChannel, fileName: string, label: string): void {
  const source = vscode.Uri.joinPath(context.extensionUri, 'data', fileName).fsPath;
  const targetDirectory = path.join(context.globalStorageUri.fsPath, 'packs');
  const target = path.join(targetDirectory, fileName);

  if (!fs.existsSync(source)) {
    output.appendLine(`[CVI Libraries] Bundled ${label} not found: ${source}`);
    return;
  }

  fs.mkdirSync(targetDirectory, { recursive: true });
  if (!fs.existsSync(target)) {
    fs.copyFileSync(source, target);
    output.appendLine(`[CVI Libraries] Seeded ${label}: ${target}`);
    return;
  }

  const bundled = readPackIdentity(source);
  const installed = readPackIdentity(target);
  const bundledVersion = String(bundled?.version || '');
  const installedVersion = String(installed?.version || '');
  const samePack = !installed?.id || !bundled?.id || installed.id === bundled.id;

  if (samePack && bundledVersion && bundledVersion !== installedVersion) {
    const backup = backupFile(target, installedVersion);
    fs.copyFileSync(source, target);
    output.appendLine(`[CVI Libraries] Upgraded ${label} ${installedVersion || 'unknown'} -> ${bundledVersion}.`);
    output.appendLine(`[CVI Libraries] Previous writable pack backed up to: ${backup}`);
    return;
  }

  if (!samePack) {
    output.appendLine(`[CVI Libraries] Existing writable pack has a different id; kept unchanged: ${target}`);
  }
}

function backupAndRemoveObsoleteBundledPack(context: vscode.ExtensionContext, output: vscode.OutputChannel, fileName: string, expectedId: string, label: string): void {
  const targetDirectory = path.join(context.globalStorageUri.fsPath, 'packs');
  const target = path.join(targetDirectory, fileName);

  if (!fs.existsSync(target)) {
    return;
  }

  const installed = readPackIdentity(target);
  if (installed?.id && installed.id !== expectedId) {
    output.appendLine(`[CVI Libraries] Obsolete ${label} was not removed because the installed pack id differs: ${target}`);
    return;
  }

  const backup = backupFile(target, installed?.version || 'obsolete');
  fs.rmSync(target, { force: true });
  output.appendLine(`[CVI Libraries] Removed obsolete bundled ${label}; backup written to: ${backup}`);
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function hasLegacyPrivateMarker(raw: string): boolean {
  const normalized = normalizeSearchText(raw);
  return [
    'tnt_exec',
    'tnt exec',
    'tnt-exec',
    'tnt_exec / hnf sequencer',
    'hnf sequencer',
    'hnf sequenceur',
    'hnf_sequenceur',
    'mptlua',
    'mpt lua',
    'mpt studio',
    'api_mpt'
  ].some((marker) => normalized.includes(marker)) || /\bmpt\b/.test(normalized);
}

function hasStrongLegacyPrivateIdentity(fileName: string, identity: PackIdentity | undefined, raw: string): boolean {
  const identityText = `${fileName}\n${identity?.id || ''}\n${identity?.name || ''}\n${identity?.language || ''}`;
  const normalizedIdentity = normalizeSearchText(identityText);
  if ([
    'tnt_exec_pack',
    'tnt-exec-hnf-sequencer-pack',
    'tnt exec / hnf sequencer pack',
    'hnf sequencer pack',
    'hnf sequenceur pack',
    'mptlua',
    'mpt lua pack',
    'mpt studio pack'
  ].some((marker) => normalizedIdentity.includes(marker))) {
    return true;
  }

  // Fallback for older user copies that were renamed but still contain the private pack metadata.
  return hasLegacyPrivateMarker(raw) && (
    normalizedIdentity.includes('tnt') ||
    normalizedIdentity.includes('hnf') ||
    normalizedIdentity.includes('sequencer') ||
    normalizedIdentity.includes('sequenceur') ||
    /\bmpt\b/.test(normalizedIdentity)
  );
}

function replaceWritablePackWithBundledCleanCopy(context: vscode.ExtensionContext, output: vscode.OutputChannel, target: string, fileName: string, label: string, installed: PackIdentity | undefined): void {
  const source = vscode.Uri.joinPath(context.extensionUri, 'data', fileName).fsPath;
  if (!fs.existsSync(source)) {
    output.appendLine(`[CVI Libraries] Clean bundled ${label} not found; obsolete writable pack was kept: ${source}`);
    return;
  }

  const backup = backupFile(target, installed?.version || 'legacy');
  fs.copyFileSync(source, target);
  output.appendLine(`[CVI Libraries] Replaced obsolete writable ${label} with the clean bundled copy; backup written to: ${backup}`);
}

const BUNDLED_PACK_SPECS: ReadonlyArray<{ fileName: string; label: string }> = [
  { fileName: 'cvi_pack.json', label: 'CVI library pack' },
  { fileName: 'c_language_pack.json', label: 'C language and C DLL library pack' }
];

function safeStat(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath);
  } catch {
    return undefined;
  }
}

function readSeedStamp(targetDirectory: string): SeedStampData | undefined {
  const stampPath = path.join(targetDirectory, SEED_STAMP_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as SeedStampData;
    if (parsed && parsed.version === SEED_STAMP_VERSION && typeof parsed.packs === 'object') {
      return parsed;
    }
  } catch {
    // ignore invalid or missing stamp
  }
  return undefined;
}

function writeSeedStamp(targetDirectory: string, data: SeedStampData): void {
  const stampPath = path.join(targetDirectory, SEED_STAMP_FILE);
  try {
    fs.writeFileSync(stampPath, JSON.stringify(data), 'utf8');
  } catch {
    // non-fatal cache write failure
  }
}

function listActiveJsonFiles(targetDirectory: string): string[] {
  try {
    return fs.readdirSync(targetDirectory)
      .filter((entry) => entry.toLowerCase().endsWith('.json') && !isRootBackupFileName(entry))
      .sort();
  } catch {
    return [];
  }
}

function isBundledPackStampCurrent(context: vscode.ExtensionContext, targetDirectory: string): boolean {
  const stamp = readSeedStamp(targetDirectory);
  if (!stamp || !stamp.legacyChecked) {
    return false;
  }

  for (const spec of BUNDLED_PACK_SPECS) {
    const source = vscode.Uri.joinPath(context.extensionUri, 'data', spec.fileName).fsPath;
    const target = path.join(targetDirectory, spec.fileName);
    const sourceStat = safeStat(source);
    const targetStat = safeStat(target);
    const stamped = stamp.packs[spec.fileName];
    if (!sourceStat || !targetStat || !stamped) {
      return false;
    }
    if (
      sourceStat.mtimeMs !== stamped.sourceMtimeMs ||
      sourceStat.size !== stamped.sourceSize ||
      targetStat.mtimeMs !== stamped.targetMtimeMs ||
      targetStat.size !== stamped.targetSize
    ) {
      return false;
    }
  }

  try {
    const entries = fs.readdirSync(targetDirectory);
    if (entries.some((entry) => entry.toLowerCase().endsWith('.json') && isRootBackupFileName(entry))) {
      return false;
    }
    const currentJsonFiles = entries
      .filter((entry) => entry.toLowerCase().endsWith('.json') && !isRootBackupFileName(entry))
      .sort();
    if (currentJsonFiles.length !== stamp.jsonFiles.length) {
      return false;
    }
    for (let i = 0; i < currentJsonFiles.length; i++) {
      if (currentJsonFiles[i] !== stamp.jsonFiles[i]) {
        return false;
      }
    }
  } catch {
    return false;
  }

  return true;
}

function backupAndRemoveLegacyPrivatePacks(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  freshlySeededFiles: ReadonlySet<string>
): void {
  const targetDirectory = path.join(context.globalStorageUri.fsPath, 'packs');
  if (!fs.existsSync(targetDirectory)) {
    return;
  }

  moveLegacyRootBackups(targetDirectory, output);

  for (const entry of fs.readdirSync(targetDirectory)) {
    const lowerName = entry.toLowerCase();
    if (!lowerName.endsWith('.json') || isRootBackupFileName(entry) || freshlySeededFiles.has(lowerName)) {
      continue;
    }

    const target = path.join(targetDirectory, entry);
    if (!fs.statSync(target).isFile()) {
      continue;
    }

    let raw = '';
    try {
      raw = fs.readFileSync(target, 'utf8');
    } catch {
      continue;
    }

    const installed = readPackIdentity(target);

    if (hasLegacyPrivateMarker(raw) && ['lua_pack.json', 'default_pack.json', 'c_language_pack.json', 'cvi_pack.json'].includes(lowerName)) {
      replaceWritablePackWithBundledCleanCopy(context, output, target, lowerName, lowerName.replace(/_/g, ' ').replace(/\.json$/i, ''), installed);
      continue;
    }

    if (!hasStrongLegacyPrivateIdentity(entry, installed, raw)) {
      continue;
    }

    const backup = backupFile(target, installed?.version || 'legacy');
    fs.rmSync(target, { force: true });
    output.appendLine(`[CVI Libraries] Removed obsolete private pack from user storage; backup written to: ${backup}`);
  }
}

export function ensureBundledCviLibraryPack(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  const targetDirectory = path.join(context.globalStorageUri.fsPath, 'packs');
  if (isBundledPackStampCurrent(context, targetDirectory)) {
    return;
  }

  const freshlySeededFiles = new Set<string>();
  for (const spec of BUNDLED_PACK_SPECS) {
    const source = vscode.Uri.joinPath(context.extensionUri, 'data', spec.fileName).fsPath;
    const target = path.join(targetDirectory, spec.fileName);
    const beforeStat = safeStat(target);
    seedOrUpgradeBundledPack(context, output, spec.fileName, spec.label);
    const sourceStat = safeStat(source);
    const afterStat = safeStat(target);
    if (
      sourceStat &&
      afterStat &&
      (!beforeStat || afterStat.mtimeMs !== beforeStat.mtimeMs || afterStat.size !== beforeStat.size)
    ) {
      freshlySeededFiles.add(spec.fileName.toLowerCase());
    }
  }

  backupAndRemoveLegacyPrivatePacks(context, output, freshlySeededFiles);

  const packsStamp: Record<string, PackFileStamp> = {};
  for (const spec of BUNDLED_PACK_SPECS) {
    const sourceStat = safeStat(vscode.Uri.joinPath(context.extensionUri, 'data', spec.fileName).fsPath);
    const targetStat = safeStat(path.join(targetDirectory, spec.fileName));
    if (sourceStat && targetStat) {
      packsStamp[spec.fileName] = {
        sourceMtimeMs: sourceStat.mtimeMs,
        sourceSize: sourceStat.size,
        targetMtimeMs: targetStat.mtimeMs,
        targetSize: targetStat.size
      };
    }
  }

  if (fs.existsSync(targetDirectory)) {
    writeSeedStamp(targetDirectory, {
      version: SEED_STAMP_VERSION,
      legacyChecked: true,
      packs: packsStamp,
      jsonFiles: listActiveJsonFiles(targetDirectory)
    });
  }
}
