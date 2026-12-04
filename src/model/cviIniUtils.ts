import * as fs from 'fs';
import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviBuildMode } from './types';
import {
  fromCviPath,
  normalizeRelativePath,
  quote,
  readCviTextFile,
  splitCviLongValue,
  toCviPath,
  toCviRuntimeStoragePath,
  unquote,
  writeCviTextFile
} from '../utils/pathUtils';

export { toCviRuntimeStoragePath };

export function readText(filePath: string): string {
  return readCviTextFile(filePath);
}

export function writeText(filePath: string, content: string): void {
  const current = fs.existsSync(filePath) ? readCviTextFile(filePath) : undefined;
  if (current === content) {
    return;
  }
  validateNativeDocument(filePath, content);
  if (current !== undefined && isNativeCviDocument(filePath)) {
    createNativeBackup(filePath, current);
  }
  const temporaryPath = `${filePath}.vscode-cvi-${process.pid}-${Date.now()}.tmp`;
  writeCviTextFile(temporaryPath, content);
  try {
    fs.copyFileSync(temporaryPath, filePath);
  } finally {
    try { fs.rmSync(temporaryPath, { force: true }); } catch { /* ignored */ }
  }
}

export function isNativeCviDocument(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.cws' || extension === '.prj';
}

export function validateNativeDocument(filePath: string, content: string): void {
  if (!isNativeCviDocument(filePath)) {
    return;
  }
  const document = IniDocument.parse(content);
  const requiredSection = path.extname(filePath).toLowerCase() === '.cws' ? 'Workspace Header' : 'Project Header';
  if (!document.getSection(requiredSection)) {
    throw new Error(`Refusing to overwrite ${path.basename(filePath)}: generated content is missing [${requiredSection}].`);
  }
}

export function createNativeBackup(filePath: string, content: string): string {
  const backupDirectory = path.join(path.dirname(filePath), '.vscode', 'cvi-native-backups');
  fs.mkdirSync(backupDirectory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDirectory, `${path.basename(filePath)}.${stamp}.bak`);
  writeCviTextFile(backupPath, content);
  const prefix = `${path.basename(filePath)}.`;
  const backups = fs.readdirSync(backupDirectory)
    .filter((name: string) => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort();
  while (backups.length > 20) {
    const oldest = backups.shift();
    if (oldest) {
      try { fs.rmSync(path.join(backupDirectory, oldest), { force: true }); } catch { /* ignored */ }
    }
  }
  return backupPath;
}

export function deletePossiblyLongValue(section: IniSection, key: string): void {
  section.delete(key);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  section.deleteMatching(new RegExp(`^\\s*${escapedKey} Line\\d{4}\\s*=`, 'i'));
}

export function setPossiblyLongRuntimePathValue(section: IniSection, key: string, value: string): void {
  setPossiblyLongStringValue(section, key, toCviRuntimeStoragePath(value));
}

export function reconstructValue(section: IniSection, key: string): string | undefined {
  const direct = section.get(key);
  if (direct !== undefined) {
    return unquote(direct);
  }

  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linePattern = new RegExp(`^${escapedKey} Line(\\d{4})$`, 'i');
  const parts = section.entries()
    .map(({ key: entryKey, value }) => {
      const match = entryKey.match(linePattern);
      return match ? { index: Number(match[1]), value: unquote(value) ?? '' } : undefined;
    })
    .filter((entry): entry is { index: number; value: string } => entry !== undefined)
    .sort((a, b) => a.index - b.index);

  return parts.length > 0 ? parts.map((entry) => entry.value).join('') : undefined;
}

export function setPossiblyLongValue(section: IniSection, key: string, value: string): void {
  const cviValue = toCviPath(value);
  const chunks = splitCviLongValue(cviValue);
  const lines = chunks.length === 1
    ? [`${key} = ${quote(chunks[0])}`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = ${quote(chunk)}`);
  section.replaceKeyLines(key, lines);
}

export function setPossiblyLongStringValue(section: IniSection, key: string, value: string): void {
  const chunks = splitCviLongValue(value);
  const lines = chunks.length === 1
    ? [`${key} = ${quote(chunks[0])}`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = ${quote(chunk)}`);
  section.replaceKeyLines(key, lines);
}

export function reconstructActionValue(section: IniSection, key: string): string | undefined {
  const raw = reconstructValue(section, key);
  if (raw === undefined) {
    return undefined;
  }
  // In CVI .prj files, string commands in build actions escape \ as \\ and " as \"
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

export function setPossiblyLongActionValue(section: IniSection, key: string, value: string): void {
  // In CVI .prj files, string commands in build actions escape \ as \\ and " as \"
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const chunks = splitCviLongValue(escaped, 80);
  const lines = chunks.length === 1
    ? [`${key} = "${chunks[0]}"`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = "${chunk}"`);
  section.replaceKeyLines(key, lines);
}

export function configSuffix(mode: string): string {
  const norm = mode.startsWith('custom:') ? mode.slice(7).trim() : mode.trim();
  switch (norm.toLowerCase()) {
    case 'debug': return 'Debug';
    case 'release': return 'Release';
    case 'debug64': return 'Debug64';
    case 'release64': return 'Release64';
    default: return norm;
  }
}

/**
 * Resolves the `.prj` INI section for a standard (`debug`, `release`, `debug64`, `release64`) or
 * custom build configuration. Pass `allowFallback = false` on writes so an unrecognized config
 * fails loudly instead of silently mutating `[Default Build Config Debug]`.
 */
export function getProjectModeSection(
  document: IniDocument,
  mode: CviBuildMode | string,
  allowFallback = true
): IniSection {
  const norm = typeof mode === 'string' && mode.startsWith('custom:') ? mode.slice(7).trim() : String(mode).trim();
  if (norm.toLowerCase() === 'debug' || norm.toLowerCase() === 'release' || norm.toLowerCase() === 'debug64' || norm.toLowerCase() === 'release64') {
    const sectionName = `Default Build Config ${configSuffix(norm)}`;
    const section = document.getSection(sectionName);
    if (!section) {
      throw new Error(`Invalid CVI project: missing [${sectionName}].`);
    }
    return section;
  }
  for (const s of document.sections) {
    if (/^(?:Custom\s+)?Build Config(?:\s+\d+)?(?:\s+.*)?$/i.test(s.name)) {
      const configName = unquote(s.get('Config Name')) ?? s.name.replace(/^(?:Custom\s+)?Build Config\s*\d*\s*/i, '').trim();
      if (configName.toLowerCase() === norm.toLowerCase()) {
        return s;
      }
    }
  }
  if (allowFallback) {
    const fallback = document.getSection('Default Build Config Debug');
    if (fallback) {
      return fallback;
    }
  }
  throw new Error(`Invalid CVI project: configuration "${mode}" not found.`);
}

export function setBoolean(section: IniSection, key: string, value: boolean): void {
  section.set(key, value ? 'True' : 'False');
}

export function parseStringList(section: IniSection | undefined, keyPattern: RegExp): string[] {
  if (!section) {
    return [];
  }
  return section.entries()
    .filter(({ key }) => keyPattern.test(key))
    .sort((left, right) => numericSuffix(left.key) - numericSuffix(right.key))
    .map(({ value }) => unquote(value) ?? '')
    .filter(Boolean);
}

export function writeStringList(section: IniSection, prefix: string, values: string[], withRelativeFlag = false): void {
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  section.deleteMatching(new RegExp(`^\\s*${escapedPrefix} \\d{4}(?: Is Rel)?\\s*=`, 'i'));
  values.map((value) => value.trim()).filter(Boolean).forEach((value, index) => {
    const suffix = String(index + 1).padStart(4, '0');
    if (withRelativeFlag) {
      section.set(`${prefix} ${suffix} Is Rel`, 'False');
    }
    section.set(`${prefix} ${suffix}`, quote(value));
  });
}

export function writeExportFileList(section: IniSection, values: string[]): void {
  const pattern = /^\s*Export File\s*\d+(?: Is Rel)?\s*=/i;
  const firstIndex = section.lines.findIndex((l) => pattern.test(l));
  const normalized = values.map((v) => v.trim()).filter(Boolean);
  if (!normalized.length) {
    if (firstIndex >= 0) {
      section.deleteMatching(pattern);
    }
    return;
  }
  const newLines = normalized.map((v, i) => `Export File${i + 1} = ${quote(v)}`);
  if (firstIndex >= 0) {
    const before = section.lines.slice(0, firstIndex);
    const after = section.lines.slice(firstIndex).filter((l) => !pattern.test(l));
    section.lines = [...before, ...newLines, ...after];
  } else {
    let insertionIndex = section.lines.length;
    while (insertionIndex > 0 && section.lines[insertionIndex - 1].trim() === '') {
      insertionIndex -= 1;
    }
    section.lines.splice(insertionIndex, 0, ...newLines);
  }
}

export function parseIncludePaths(document: IniDocument, projectPath: string): string[] {
  const section = document.getSection('Include Paths');
  if (!section) {
    return [];
  }

  const projectDir = path.dirname(projectPath);
  const indexSet = new Set<number>();
  for (const entry of section.entries()) {
    const match = entry.key.match(/^Include Path\s+(\d+)/i);
    if (match) {
      indexSet.add(parseInt(match[1], 10));
    }
  }

  const sortedIndices = Array.from(indexSet).sort((a, b) => a - b);
  const result: string[] = [];
  const seen = new Set<string>();

  for (const index of sortedIndices) {
    const isRelStr = section.get(`Include Path ${index} Is Rel`);
    const relToStr = unquote(section.get(`Include Path ${index} Rel To`));
    const relPathRaw = reconstructValue(section, `Include Path ${index} Rel Path`);
    const relPath = relPathRaw ? unquote(relPathRaw) : undefined;
    const isRelative = parseBoolean(isRelStr, relPath !== undefined);

    let resolved: string | undefined;
    if (isRelative && (!relToStr || relToStr.toLowerCase() === 'project') && relPath) {
      resolved = path.resolve(projectDir, relPath);
    } else {
      const absValue = reconstructValue(section, `Include Path ${index}`);
      if (absValue) {
        resolved = fromCviPath(absValue);
      } else if (relPath) {
        resolved = path.resolve(projectDir, relPath);
      }
    }

    if (resolved) {
      const normalized = path.normalize(resolved);
      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(normalized);
      }
    }
  }

  return result;
}

export function resolveStoredPath(section: IniSection, key: string): string {
  const value = reconstructValue(section, key) ?? '';
  return value ? fromCviPath(value) : '';
}

export function setProjectReferencedPath(section: IniSection, key: string, projectPath: string, value: string): void {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*${escapedKey}(?:\\s+Is Rel|\\s+Rel To|\\s+Rel Path|\\s*=|\\s+Line\\d{4}\\s*=)`, 'i');
  const firstIndex = section.lines.findIndex((l) => pattern.test(l));

  const trimmed = value.trim();
  if (!trimmed) {
    if (firstIndex < 0) {
      return;
    }
    const currentVal = unquote(section.get(key));
    const currentIsRel = section.get(`${key} Is Rel`);
    if (currentVal === '' && currentIsRel === 'False') {
      return;
    }
    const newLines = [
      `${key} Is Rel = False`,
      `${key} = ""`
    ];
    const before = section.lines.slice(0, firstIndex);
    const after = section.lines.slice(firstIndex).filter((l) => !pattern.test(l));
    section.lines = [...before, ...newLines, ...after];
    return;
  }

  const existingPath = unquote(section.get(key)) || reconstructValue(section, key);
  if (existingPath && fromCviPath(existingPath).toLowerCase() === fromCviPath(trimmed).toLowerCase()) {
    return;
  }

  const projectDirectory = path.dirname(fromCviPath(projectPath));
  const normalizedTrimmed = fromCviPath(trimmed);
  const absolutePath = path.isAbsolute(normalizedTrimmed) ? normalizedTrimmed : path.resolve(projectDirectory, normalizedTrimmed);
  const relativePath = normalizeRelativePath(projectDirectory, absolutePath);
  const cviAbs = toCviPath(absolutePath);
  const absChunks = splitCviLongValue(cviAbs);
  const relChunks = splitCviLongValue(relativePath);

  const newLines = [
    `${key} Is Rel = True`,
    `${key} Rel To = "Project"`,
    ...(relChunks.length === 1
      ? [`${key} Rel Path = ${quote(relChunks[0])}`]
      : relChunks.map((c, i) => `${key} Rel Path Line${String(i + 1).padStart(4, '0')} = ${quote(c)}`)),
    ...(absChunks.length === 1
      ? [`${key} = ${quote(absChunks[0])}`]
      : absChunks.map((c, i) => `${key} Line${String(i + 1).padStart(4, '0')} = ${quote(c)}`))
  ];

  if (firstIndex >= 0) {
    const before = section.lines.slice(0, firstIndex);
    const after = section.lines.slice(firstIndex).filter((l) => !pattern.test(l));
    section.lines = [...before, ...newLines, ...after];
  } else {
    let insertionIndex = section.lines.length;
    while (insertionIndex > 0 && section.lines[insertionIndex - 1].trim() === '') {
      insertionIndex -= 1;
    }
    section.lines.splice(insertionIndex, 0, ...newLines);
  }
}

export function setOutputPath(section: IniSection, mode: CviBuildMode | string, projectPath: string, value: string): void {
  const suffix = configSuffix(mode);
  const key = `Executable File_${suffix}`;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('The target output path cannot be empty.');
  }

  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*${escapedKey}(?:\\s+Is Rel|\\s+Rel To|\\s+Rel Path|\\s*=|\\s+Line\\d{4}\\s*=)`, 'i');
  const firstIndex = section.lines.findIndex((l) => pattern.test(l));

  const existingPath = unquote(section.get(key)) || reconstructValue(section, key);
  if (existingPath && fromCviPath(existingPath).toLowerCase() === fromCviPath(trimmed).toLowerCase()) {
    return;
  }

  const projectDirectory = path.dirname(fromCviPath(projectPath));
  const normalizedTrimmed = fromCviPath(trimmed);
  const absolutePath = path.isAbsolute(normalizedTrimmed) ? normalizedTrimmed : path.resolve(projectDirectory, normalizedTrimmed);
  const relativePath = normalizeRelativePath(projectDirectory, absolutePath);
  const cviAbs = toCviPath(absolutePath);
  const absChunks = splitCviLongValue(cviAbs);
  const relChunks = splitCviLongValue(relativePath);

  const newLines = [
    `${key} Is Rel = True`,
    `${key} Rel To = "Project"`,
    ...(relChunks.length === 1
      ? [`${key} Rel Path = ${quote(relChunks[0])}`]
      : relChunks.map((c, i) => `${key} Rel Path Line${String(i + 1).padStart(4, '0')} = ${quote(c)}`)),
    ...(absChunks.length === 1
      ? [`${key} = ${quote(absChunks[0])}`]
      : absChunks.map((c, i) => `${key} Line${String(i + 1).padStart(4, '0')} = ${quote(c)}`))
  ];

  if (firstIndex >= 0) {
    const before = section.lines.slice(0, firstIndex);
    const after = section.lines.slice(firstIndex).filter((l) => !pattern.test(l));
    section.lines = [...before, ...newLines, ...after];
  } else {
    let insertionIndex = section.lines.length;
    while (insertionIndex > 0 && section.lines[insertionIndex - 1].trim() === '') {
      insertionIndex -= 1;
    }
    section.lines.splice(insertionIndex, 0, ...newLines);
  }
}

export function collectConfiguredRunValues(document: IniDocument): Map<string, Map<string, Set<string>>> {
  const result = new Map<string, Map<string, Set<string>>>();
  for (const section of document.sections) {
    const match = section.name.match(/^Default Build Config (\d{4}) (?:Debug|Release|Debug64|Release64)$/i);
    if (!match) {
      continue;
    }
    let valuesByKey = result.get(match[1]);
    if (!valuesByKey) {
      valuesByKey = new Map<string, Set<string>>();
      result.set(match[1], valuesByKey);
    }
    for (const key of ['Command Line Args', 'Working Directory', 'Environment Options', 'External Process Path']) {
      const value = reconstructValue(section, key) ?? '';
      if (!value) {
        continue;
      }
      let values = valuesByKey.get(key);
      if (!values) {
        values = new Set<string>();
        valuesByKey.set(key, values);
      }
      values.add(value);
    }
  }
  return result;
}

export function parseBoolean(value: string | undefined, fallback = false): boolean {
  if (!value) {
    return fallback;
  }
  return value.trim().toLowerCase() === 'true';
}

export function fileTypeForPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.c': return 'CSource';
    case '.h': return 'Include';
    case '.uir': return 'User Interface Resource';
    case '.fp': return 'Function Panel';
    case '.lib': return 'Library';
    case '.obj': return 'Object';
    default: return 'Other';
  }
}

export function defaultFolderForType(fileType: string): string {
  switch (fileType) {
    case 'CSource': return 'Source Files';
    case 'Include': return 'Include Files';
    case 'User Interface Resource': return 'User Interface Files';
    case 'Function Panel': return 'Instrument Files';
    case 'Library': return 'Library Files';
    default: return 'Other Files';
  }
}

export function resolveProjectFilePath(projectPath: string, section: IniSection): { absolutePath: string; relativePath?: string } {
  const projectDirectory = path.dirname(projectPath);
  const relativePath = unquote(section.get('Path Rel Path'));
  const isRelative = parseBoolean(section.get('Path Is Rel'), relativePath !== undefined);
  const relativeTo = unquote(section.get('Path Rel To'))?.toLowerCase();

  if (relativePath && isRelative && (!relativeTo || relativeTo === 'project')) {
    return { absolutePath: path.resolve(projectDirectory, relativePath), relativePath };
  }

  const absoluteValue = reconstructValue(section, 'Path');
  if (absoluteValue) {
    return { absolutePath: fromCviPath(absoluteValue), relativePath };
  }

  if (relativePath) {
    return { absolutePath: path.resolve(projectDirectory, relativePath), relativePath };
  }

  return { absolutePath: path.join(projectDirectory, `unknown-${section.name}`) };
}

/**
 * Returns the CVI INI section suffix (`Debug`, `Release`, `Debug64`, `Release64`, or custom name).
 */
export function modeSuffix(mode: CviBuildMode | string): string {
  const norm = String(mode).startsWith('custom:') ? String(mode).slice(7).trim() : String(mode).trim();
  switch (norm.toLowerCase()) {
    case 'debug': return 'Debug';
    case 'release': return 'Release';
    case 'debug64': return 'Debug64';
    case 'release64': return 'Release64';
    default: return norm;
  }
}

export function replaceExtension(filePath: string, extension: string): string {
  return path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}${extension}`);
}

export function normalizeLogicalFolder(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
}

export function isSameOrDescendantFolder(candidate: string, parent: string): boolean {
  const normalizedCandidate = normalizeLogicalFolder(candidate).toLowerCase();
  const normalizedParent = normalizeLogicalFolder(parent).toLowerCase();
  return normalizedCandidate === normalizedParent || normalizedCandidate.startsWith(`${normalizedParent}/`);
}

export function replaceFolderPrefix(candidate: string, oldPrefix: string, newPrefix: string): string {
  const suffix = normalizeLogicalFolder(candidate).slice(normalizeLogicalFolder(oldPrefix).length).replace(/^\/+/, '');
  return [normalizeLogicalFolder(newPrefix), suffix].filter(Boolean).join('/');
}

export function numericSuffix(value: string): number {
  const match = value.match(/(\d+)$/);
  return match ? Number(match[1]) : 0;
}

export const WORKSPACE_BUILD_MODES = ['Debug', 'Release', 'Debug64', 'Release64'] as const;

export function workspaceProjectSuffix(projectIndex: number): string {
  return String(projectIndex).padStart(4, '0');
}

export function addWorkspaceSectionIfMissing(document: IniDocument, section: IniSection, changes: string[], beforePattern?: RegExp): void {
  if (document.getSection(section.name)) {
    return;
  }
  if (beforePattern) {
    const insertionIndex = document.sections.findIndex((candidate) => beforePattern.test(candidate.name));
    if (insertionIndex >= 0) {
      document.sections.splice(insertionIndex, 0, section);
    } else {
      document.addSection(section);
    }
  } else {
    document.addSection(section);
  }
  changes.push(`[${section.name}] added.`);
}

export function createWorkspaceProjectHeader(projectIndex: number, version: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Project Header ${suffix}`, []);
  section.set('Version', String(version));
  section.set("Don't Update DistKit", 'False');
  section.set('Platform Code', '4');
  section.set('Build Configuration', quote('Debug'));
  section.set('Warn User If Debugging Release', '1');
  section.set('Batch Build Release', 'False');
  section.set('Batch Build Debug', 'False');
  section.set('Force Rebuild', 'False');
  section.lines.push('');
  return section;
}

export function createWorkspaceDefaultBuildConfig(projectIndex: number, mode: typeof WORKSPACE_BUILD_MODES[number]): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Default Build Config ${suffix} ${mode}`, []);
  section.set('Generate Browse Info', 'True');
  section.set('Enable Uninitialized Locals Runtime Warning', 'True');
  section.set('Batch Build', 'False');
  section.set('Profile', quote('Disabled'));
  section.set('Debugging Level', quote('Standard'));
  section.set('Execution Trace', quote('Disabled'));
  section.set('Command Line Args', quote(''));
  section.set('Working Directory', quote(''));
  section.set('Environment Options', quote(''));
  section.set('External Process Path', quote(''));
  section.lines.push('');
  return section;
}

export function createWorkspaceBuildDependencies(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Build Dependencies ${suffix}`, []);
  section.set('Number of Dependencies', '0');
  section.lines.push('');
  return section;
}

export function createWorkspaceBuildOptions(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Build Options ${suffix}`, []);
  section.set('Generate Browse Info', 'True');
  section.set('Enable Uninitialized Locals Runtime Warning', 'True');
  section.set('Execution Trace', quote('Disabled'));
  section.set('Profile', quote('Disabled'));
  section.set('Debugging Level', quote('Standard'));
  section.set('Break On Library Errors', 'True');
  section.set('Break On First Chance Exceptions', 'False');
  section.lines.push('');
  return section;
}

export function createWorkspaceExecutionTarget(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Execution Target ${suffix}`, []);
  section.set('Execution Target Address', quote('Local desktop computer'));
  section.set('Execution Target Port', '0');
  section.set('Execution Target Type', '0');
  section.lines.push('');
  return section;
}

export function createWorkspaceSccOptions(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`SCC Options ${suffix}`, []);
  section.set('Use global settings', 'True');
  section.set('SCC Provider', quote(''));
  section.set('SCC Project', quote(''));
  section.set('Local Path', quote(''));
  section.set('Auxiliary Path', quote(''));
  section.set('Perform Same Action For .h File As For .uir File', quote('Ask'));
  section.set('Perform Same Action For .cds File As For .prj File', quote('Ask'));
  section.set('Username', quote(''));
  section.set('Comment', quote(''));
  section.set('Use Default Username', 'False');
  section.set('Use Default Comment', 'False');
  section.set('Suppress CVI Error Messages', 'False');
  section.set('Always show confirmation dialog', 'True');
  section.lines.push('');
  return section;
}

export function createWorkspaceDllDebuggingSupport(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`DLL Debugging Support ${suffix}`, []);
  section.set('External Process Path', quote(''));
  section.lines.push('');
  return section;
}

export function createWorkspaceCommandLineArgs(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Command Line Args ${suffix}`, []);
  section.set('Command Line Args', quote(''));
  section.set('Working Directory', quote(''));
  section.set('Environment Options', quote(''));
  section.lines.push('');
  return section;
}

export function workspaceUsesBuildDependencies(document: IniDocument, version: number): boolean {
  return version >= 2000 || document.sections.some((section) => /^Build Dependencies \d{4}$/i.test(section.name));
}

export function requiredWorkspaceProjectSectionNames(document: IniDocument, projectIndex: number, version: number): string[] {
  const suffix = workspaceProjectSuffix(projectIndex);
  return [
    `Project Header ${suffix}`,
    ...WORKSPACE_BUILD_MODES.map((mode) => `Default Build Config ${suffix} ${mode}`),
    ...(workspaceUsesBuildDependencies(document, version) ? [`Build Dependencies ${suffix}`] : []),
    `Build Options ${suffix}`,
    `Execution Target ${suffix}`,
    `SCC Options ${suffix}`,
    `DLL Debugging Support ${suffix}`,
    `Command Line Args ${suffix}`
  ];
}

export function ensureWorkspaceProjectSections(document: IniDocument, projectIndex: number, version: number): string[] {
  const changes: string[] = [];
  addWorkspaceSectionIfMissing(document, createWorkspaceProjectHeader(projectIndex, version), changes, /^(?:File \d{4}|Default Build Config \d{4} )/i);
  for (const mode of WORKSPACE_BUILD_MODES) {
    addWorkspaceSectionIfMissing(document, createWorkspaceDefaultBuildConfig(projectIndex, mode), changes);
  }
  if (workspaceUsesBuildDependencies(document, version)) {
    addWorkspaceSectionIfMissing(document, createWorkspaceBuildDependencies(projectIndex), changes);
  }
  addWorkspaceSectionIfMissing(document, createWorkspaceBuildOptions(projectIndex), changes);
  addWorkspaceSectionIfMissing(document, createWorkspaceExecutionTarget(projectIndex), changes);
  addWorkspaceSectionIfMissing(document, createWorkspaceSccOptions(projectIndex), changes);
  addWorkspaceSectionIfMissing(document, createWorkspaceDllDebuggingSupport(projectIndex), changes);
  addWorkspaceSectionIfMissing(document, createWorkspaceCommandLineArgs(projectIndex), changes);
  return changes;
}

export function normalizeComparablePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  const normalized = /^[A-Za-z]:[\\/]/.test(trimmed)
    ? path.win32.normalize(trimmed)
    : path.resolve(trimmed);
  return normalized.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function cviWorkspaceFileType(projectFileType: string, filePath: string): string {
  if (projectFileType === 'CSource' || /\.(?:c|cc|cpp|cxx)$/i.test(filePath)) {
    return 'CSource';
  }
  if (projectFileType === 'Include' || /\.(?:h|hh|hpp|hxx)$/i.test(filePath)) {
    return 'Include';
  }
  return projectFileType || 'Other';
}
