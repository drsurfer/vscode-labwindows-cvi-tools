import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviBuildMode, CviProject, CviProjectFile, CviRunOptions, CviWorkspace, CviWorkspaceProjectRef } from './types';
import { fileNameWithoutExtension, fromCviPath, normalizeRelativePath, quote, readCviTextFile, splitCviLongValue, toCviPath, toCviRuntimeStoragePath, unquote, writeCviTextFile } from '../utils/pathUtils';
import { CviWarningLevel, formatWarningIdList, parseWarningIdList } from './cviWarningCatalog';


export interface DebugLibrarySwitchResult {
  changed: boolean;
  included: string[];
  excluded: string[];
}

export interface LibrarySyncResult extends DebugLibrarySwitchResult {
  convertedPaths: Array<{ file: string; from: string; to: string }>;
}

export interface CviVersionInfoSettings {
  numericFileVersion: string;
  numericProductVersion: string;
  comments: string;
  companyName: string;
  fileDescription: string;
  fileVersion: string;
  internalName: string;
  legalCopyright: string;
  legalTrademarks: string;
  originalFilename: string;
  privateBuild: string;
  productName: string;
  productVersion: string;
  specialBuild: string;
}

export interface CviSigningSettings {
  enabled: boolean;
  store: string;
  certificate: string;
  timestampUrl: string;
  descriptionUrl: string;
  signDebugBuild: boolean;
}

export interface CviNativeTargetSettings {
  targetType: string;
  outputPath: string;
  applicationTitle: string;
  iconFile: string;
  runtimeSupport: string;
  runtimeBinding: string;
  generateSourceDocumentation: string;
  manifestEmbed: boolean;
  manifestPath: string;
  embedProjectUirs: boolean;
  generateMapFile: boolean;
  createConsoleApplication: boolean;
  embedTimestamp: boolean;
  usingLoadExternalModule: boolean;
  forcedModules: string[];
  useDefaultImportLibBaseName: boolean;
  importLibBaseName: string;
  whereToCopyDll: string;
  customDirectoryToCopyDll: string;
  useIviSubdirectoriesForImportLibraries: boolean;
  useVxiPnpSubdirectoriesForImportLibraries: boolean;
  dllExports: string;
  exportFiles: string[];
  addTypeLibToDll: boolean;
  includeTypeLibHelpLinks: boolean;
  tlbHelpStyle: string;
  typeLibFpFile: string;
  addNiTypeInfoToDll: boolean;
  useSingleHeaderForNiTypeInfo: boolean;
  singleHeaderNiTypeInfoFile: string;
  versionInfo: CviVersionInfoSettings;
  signing: CviSigningSettings;
}

export interface CviCustomBuildConfig {
  index: number;
  name: string;
  sectionName: string;
  is64Bit: boolean;
  isRelease: boolean;
}

export interface CviBuildOptions {
  callingConvention: string;
  stackReserve: number;
  stackCommit: number;
  imageBaseAddress: string;
  optimizationLevel: string;
  profiling: string;
  debuggingLevel: string;
  detectUninitializedLocalsRuntime: boolean;
  compilerDefines: string;
  selectedWarningLevel: CviWarningLevel;
  showWarningFlagsInBuildOutput: boolean;
  enableC99: boolean;
  enableOpenMP: boolean;
  compileWithPrecompiledInclude: boolean;
  precompiledIncludeFile: string;
  disabledWarningIds: number[];
  errorWarningIds: number[];
  requirePrototypes: boolean;
  requireReturnValues: boolean;
  uninitializedLocalsCompile: 'None' | 'Conservative' | 'Aggressive';
  enableUnreferencedIdentifiersWarning: boolean;
  enablePointerMismatchWarning: boolean;
  enableUnreachableCodeWarning: boolean;
  enableAssignmentInConditionalWarning: boolean;
  concurrentCompiles: number;
}

function readText(filePath: string): string {
  return readCviTextFile(filePath);
}

function writeText(filePath: string, content: string): void {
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

function isNativeCviDocument(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.cws' || extension === '.prj';
}

function validateNativeDocument(filePath: string, content: string): void {
  if (!isNativeCviDocument(filePath)) {
    return;
  }
  const document = IniDocument.parse(content);
  const requiredSection = path.extname(filePath).toLowerCase() === '.cws' ? 'Workspace Header' : 'Project Header';
  if (!document.getSection(requiredSection)) {
    throw new Error(`Refusing to overwrite ${path.basename(filePath)}: generated content is missing [${requiredSection}].`);
  }
}

function createNativeBackup(filePath: string, content: string): string {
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

function deletePossiblyLongValue(section: IniSection, key: string): void {
  section.delete(key);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  section.deleteMatching(new RegExp(`^\\s*${escapedKey} Line\\d{4}\\s*=`, 'i'));
}

function setPossiblyLongRuntimePathValue(section: IniSection, key: string, value: string): void {
  setPossiblyLongStringValue(section, key, toCviRuntimeStoragePath(value));
}

function reconstructValue(section: IniSection, key: string): string | undefined {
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

function setPossiblyLongValue(section: IniSection, key: string, value: string): void {
  const cviValue = toCviPath(value);
  const chunks = splitCviLongValue(cviValue);
  const lines = chunks.length === 1
    ? [`${key} = ${quote(chunks[0])}`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = ${quote(chunk)}`);
  section.replaceKeyLines(key, lines);
}

function setPossiblyLongStringValue(section: IniSection, key: string, value: string): void {
  const chunks = splitCviLongValue(value);
  const lines = chunks.length === 1
    ? [`${key} = ${quote(chunks[0])}`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = ${quote(chunk)}`);
  section.replaceKeyLines(key, lines);
}

function reconstructActionValue(section: IniSection, key: string): string | undefined {
  const raw = reconstructValue(section, key);
  if (raw === undefined) {
    return undefined;
  }
  // In CVI .prj files, string commands in build actions escape \ as \\ and " as \"
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

function setPossiblyLongActionValue(section: IniSection, key: string, value: string): void {
  // In CVI .prj files, string commands in build actions escape \ as \\ and " as \"
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const chunks = splitCviLongValue(escaped, 80);
  const lines = chunks.length === 1
    ? [`${key} = "${chunks[0]}"`]
    : chunks.map((chunk, index) => `${key} Line${String(index + 1).padStart(4, '0')} = "${chunk}"`);
  section.replaceKeyLines(key, lines);
}

function configSuffix(mode: string): string {
  const norm = mode.startsWith('custom:') ? mode.slice(7).trim() : mode.trim();
  switch (norm.toLowerCase()) {
    case 'debug': return 'Debug';
    case 'release': return 'Release';
    case 'debug64': return 'Debug64';
    case 'release64': return 'Release64';
    default: return norm;
  }
}

function getProjectModeSection(document: IniDocument, mode: CviBuildMode | string): IniSection {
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
  const fallback = document.getSection('Default Build Config Debug');
  if (fallback) {
    return fallback;
  }
  throw new Error(`Invalid CVI project: configuration "${mode}" not found.`);
}

function setBoolean(section: IniSection, key: string, value: boolean): void {
  section.set(key, value ? 'True' : 'False');
}

function parseStringList(section: IniSection | undefined, keyPattern: RegExp): string[] {
  if (!section) {
    return [];
  }
  return section.entries()
    .filter(({ key }) => keyPattern.test(key))
    .sort((left, right) => numericSuffix(left.key) - numericSuffix(right.key))
    .map(({ value }) => unquote(value) ?? '')
    .filter(Boolean);
}

function writeStringList(section: IniSection, prefix: string, values: string[], withRelativeFlag = false): void {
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

function writeExportFileList(section: IniSection, values: string[]): void {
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

function parseIncludePaths(document: IniDocument, projectPath: string): string[] {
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

function resolveStoredPath(section: IniSection, key: string): string {
  const value = reconstructValue(section, key) ?? '';
  return value ? fromCviPath(value) : '';
}

function setProjectReferencedPath(section: IniSection, key: string, projectPath: string, value: string): void {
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

function setOutputPath(section: IniSection, mode: CviBuildMode | string, projectPath: string, value: string): void {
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


function collectConfiguredRunValues(document: IniDocument): Map<string, Map<string, Set<string>>> {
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

function parseBoolean(value: string | undefined, fallback = false): boolean {
  if (!value) {
    return fallback;
  }
  return value.trim().toLowerCase() === 'true';
}

function fileTypeForPath(filePath: string): string {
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

function resolveProjectFilePath(projectPath: string, section: IniSection): { absolutePath: string; relativePath?: string } {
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

function modeSuffix(mode: CviBuildMode): string {
  const norm = String(mode).startsWith('custom:') ? String(mode).slice(7).trim() : String(mode).trim();
  switch (norm.toLowerCase()) {
    case 'debug': return 'Debug';
    case 'release': return 'Release';
    case 'debug64': return 'Debug64';
    case 'release64': return 'Release64';
    default: return norm;
  }
}



function replaceExtension(filePath: string, extension: string): string {
  return path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}${extension}`);
}

function normalizeLogicalFolder(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
}

function isSameOrDescendantFolder(candidate: string, parent: string): boolean {
  const normalizedCandidate = normalizeLogicalFolder(candidate).toLowerCase();
  const normalizedParent = normalizeLogicalFolder(parent).toLowerCase();
  return normalizedCandidate === normalizedParent || normalizedCandidate.startsWith(`${normalizedParent}/`);
}

function replaceFolderPrefix(candidate: string, oldPrefix: string, newPrefix: string): string {
  const suffix = normalizeLogicalFolder(candidate).slice(normalizeLogicalFolder(oldPrefix).length).replace(/^\/+/, '');
  return [normalizeLogicalFolder(newPrefix), suffix].filter(Boolean).join('/');
}


function numericSuffix(value: string): number {
  const match = value.match(/(\d+)$/);
  return match ? Number(match[1]) : 0;
}


const WORKSPACE_BUILD_MODES = ['Debug', 'Release', 'Debug64', 'Release64'] as const;

function workspaceProjectSuffix(projectIndex: number): string {
  return String(projectIndex).padStart(4, '0');
}

function addWorkspaceSectionIfMissing(document: IniDocument, section: IniSection, changes: string[], beforePattern?: RegExp): void {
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

function createWorkspaceProjectHeader(projectIndex: number, version: number): IniSection {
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

function createWorkspaceDefaultBuildConfig(projectIndex: number, mode: typeof WORKSPACE_BUILD_MODES[number]): IniSection {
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

function createWorkspaceBuildDependencies(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Build Dependencies ${suffix}`, []);
  section.set('Number of Dependencies', '0');
  section.lines.push('');
  return section;
}

function createWorkspaceBuildOptions(projectIndex: number): IniSection {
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

function createWorkspaceExecutionTarget(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Execution Target ${suffix}`, []);
  section.set('Execution Target Address', quote('Local desktop computer'));
  section.set('Execution Target Port', '0');
  section.set('Execution Target Type', '0');
  section.lines.push('');
  return section;
}

function createWorkspaceSccOptions(projectIndex: number): IniSection {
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

function createWorkspaceDllDebuggingSupport(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`DLL Debugging Support ${suffix}`, []);
  section.set('External Process Path', quote(''));
  section.lines.push('');
  return section;
}

function createWorkspaceCommandLineArgs(projectIndex: number): IniSection {
  const suffix = workspaceProjectSuffix(projectIndex);
  const section = new IniSection(`Command Line Args ${suffix}`, []);
  section.set('Command Line Args', quote(''));
  section.set('Working Directory', quote(''));
  section.set('Environment Options', quote(''));
  section.lines.push('');
  return section;
}

function workspaceUsesBuildDependencies(document: IniDocument, version: number): boolean {
  return version >= 2000 || document.sections.some((section) => /^Build Dependencies \d{4}$/i.test(section.name));
}

function requiredWorkspaceProjectSectionNames(document: IniDocument, projectIndex: number, version: number): string[] {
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

function ensureWorkspaceProjectSections(document: IniDocument, projectIndex: number, version: number): string[] {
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


function normalizeComparablePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  const normalized = /^[A-Za-z]:[\\/]/.test(trimmed)
    ? path.win32.normalize(trimmed)
    : path.resolve(trimmed);
  return normalized.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function cviWorkspaceFileType(projectFileType: string, filePath: string): string {
  if (projectFileType === 'CSource' || /\.(?:c|cc|cpp|cxx)$/i.test(filePath)) {
    return 'CSource';
  }
  if (projectFileType === 'Include' || /\.(?:h|hh|hpp|hxx)$/i.test(filePath)) {
    return 'Include';
  }
  return projectFileType || 'Other';
}

function hasAnyVersionInfo(info: CviVersionInfoSettings): boolean {
  if (info.numericFileVersion && info.numericFileVersion !== '1,0,0,0') {
    return true;
  }
  if (info.numericProductVersion && info.numericProductVersion !== '1,0,0,0') {
    return true;
  }
  return Boolean(
    info.comments ||
    info.companyName ||
    info.fileDescription ||
    info.fileVersion ||
    info.internalName ||
    info.legalCopyright ||
    info.legalTrademarks ||
    info.originalFilename ||
    info.privateBuild ||
    info.productName ||
    info.productVersion ||
    info.specialBuild
  );
}

export function expandCviVersionMacros(
  template: string,
  context: {
    mode: CviBuildMode | string;
    outputPath: string;
    applicationTitle: string;
    numericFileVersion: string;
    numericProductVersion: string;
    companyName: string;
    configName?: string;
    cviYear?: string;
    cviVer?: string;
  }
): string {
  if (!template || !template.includes('%')) {
    return template;
  }
  const modeStr = String(context.mode);
  const is64 = modeStr.toLowerCase().endsWith('64');
  const isRelease = modeStr.toLowerCase().startsWith('release');
  const arch = is64 ? 'x64' : 'x86';
  const relDbg = isRelease ? 'release' : 'debug';
  const filename = path.basename(fromCviPath(context.outputPath));
  const basename = fileNameWithoutExtension(filename);
  const application = context.applicationTitle.trim() || basename;
  const username = process.env.USERNAME || process.env.USER || '';
  const configname = context.configName || configSuffix(String(context.mode));
  const cviYear = context.cviYear || '2020';
  const cviVer = context.cviVer || '20.0.0';

  const fileParts = (context.numericFileVersion || '1,0,0,0').split(/[,.]/).map((p) => p.trim());
  const prodParts = (context.numericProductVersion || '1,0,0,0').split(/[,.]/).map((p) => p.trim());

  const now = new Date();
  const year = String(now.getFullYear());
  const shortYear = String(now.getFullYear() % 100).padStart(2, '0');
  const month = String(now.getMonth() + 1);
  const day = String(now.getDate());

  let result = template;
  result = result.replace(/%company/g, context.companyName || '');
  result = result.replace(/%application/g, application);
  result = result.replace(/%basename/g, basename);
  result = result.replace(/%filename/g, filename);
  result = result.replace(/%user/g, username);
  result = result.replace(/%configname/g, configname);
  result = result.replace(/%rel_dbg/g, relDbg);
  result = result.replace(/%arch/g, arch);
  result = result.replace(/%f1/g, fileParts[0] ?? '0');
  result = result.replace(/%f2/g, fileParts[1] ?? '0');
  result = result.replace(/%f3/g, fileParts[2] ?? '0');
  result = result.replace(/%f4/g, fileParts[3] ?? '0');
  result = result.replace(/%p1/g, prodParts[0] ?? '0');
  result = result.replace(/%p2/g, prodParts[1] ?? '0');
  result = result.replace(/%p3/g, prodParts[2] ?? '0');
  result = result.replace(/%p4/g, prodParts[3] ?? '0');
  result = result.replace(/%cvi_year/g, cviYear);
  result = result.replace(/%cvi_ver/g, cviVer);
  result = result.replace(/%Y/g, year);
  result = result.replace(/%y/g, shortYear);
  result = result.replace(/%m/g, month);
  result = result.replace(/%d/g, day);

  return result;
}

export class CviParser {
  parseWorkspace(workspacePath: string): CviWorkspace {
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error(`Invalid CVI workspace: missing [Workspace Header] in ${workspacePath}`);
    }

    const numberOfProjects = Number(header.get('Number of Projects') ?? '0');
    const activeProjectIndex = Number(header.get('Active Project') ?? (numberOfProjects > 0 ? '1' : '0'));
    const workspaceDirectory = path.dirname(workspacePath);
    const projects: CviWorkspaceProjectRef[] = [];

    for (let index = 1; index <= numberOfProjects; index += 1) {
      const key = `Project ${String(index).padStart(4, '0')}`;
      const relativePath = unquote(header.get(key));
      if (!relativePath) {
        continue;
      }
      // Convert with fromCviPath only if it's an absolute CVI-style path (e.g., "/d/..."), 
      // otherwise keep it as-is if it is relative
      const targetPath = /^\/[a-zA-Z]\//.test(relativePath) ? fromCviPath(relativePath) : relativePath;
      const absolutePath = path.resolve(workspaceDirectory, targetPath);

      projects.push({
        index,
        relativePath,
        absolutePath,
        name: path.basename(absolutePath, path.extname(absolutePath)),
        exists: fs.existsSync(absolutePath)
      });
    }

    return {
      path: workspacePath,
      name: path.basename(workspacePath, path.extname(workspacePath)),
      activeProjectIndex,
      projects,
      cviDir: reconstructValue(header, 'CVI Dir') ? fromCviPath(reconstructValue(header, 'CVI Dir')!) : undefined
    };
  }

  parseStandaloneProject(projectPath: string): CviWorkspace {
    return {
      path: projectPath,
      name: path.basename(projectPath, path.extname(projectPath)),
      activeProjectIndex: 1,
      projects: [{
        index: 1,
        relativePath: path.basename(projectPath),
        absolutePath: projectPath,
        name: path.basename(projectPath, path.extname(projectPath)),
        exists: fs.existsSync(projectPath)
      }]
    };
  }

  parseProject(projectPath: string): CviProject {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error(`Invalid CVI project: missing [Project Header] in ${projectPath}`);
    }

    const foldersSection = document.getSection('Folders');
    const files = document.sections
      .filter((section) => /^File \d{4}$/i.test(section.name))
      .map((section): CviProjectFile => {
        const id = Number(section.name.match(/\d{4}/)?.[0] ?? section.get('Res Id') ?? '0');
        const resolved = resolveProjectFilePath(projectPath, section);
        const rawFolder = unquote(section.get('Folder'));
        const rawFolderId = section.get('Folder Id');
        const folderId = rawFolderId !== undefined && /^\d+$/.test(rawFolderId.trim()) ? Number(rawFolderId.trim()) : undefined;
        let resolvedFolder = (!rawFolder || rawFolder === 'Not In A Folder') ? '' : rawFolder;
        if (!resolvedFolder && folderId !== undefined && foldersSection) {
          const fromFolders = unquote(foldersSection.get(`Folder ${folderId}`));
          if (fromFolders) {
            resolvedFolder = fromFolders;
          }
        }
        return {
          sectionName: section.name,
          id,
          type: unquote(section.get('File Type')) ?? 'Other',
          folder: resolvedFolder,
          folderId,
          relativePath: resolved.relativePath,
          absolutePath: resolved.absolutePath,
          excluded: parseBoolean(section.get('Exclude')),
          compileIntoObjectFile: parseBoolean(section.get('Compile Into Object File')),
          exists: fs.existsSync(resolved.absolutePath)
        };
      })
      .sort((a, b) => a.id - b.id);
    const folders = foldersSection
      ? foldersSection.entries()
        .filter(({ key }) => /^Folder \d+$/i.test(key))
        .map(({ value }) => unquote(value) ?? '')
        .filter(Boolean)
      : [];

    const includePaths = parseIncludePaths(document, projectPath);

    return {
      path: projectPath,
      name: path.basename(projectPath, path.extname(projectPath)),
      targetType: unquote(header.get('Target Type')) ?? 'Unknown',
      cviDir: reconstructValue(header, 'CVI Dir') ? fromCviPath(reconstructValue(header, 'CVI Dir')!) : undefined,
      folders,
      files,
      includePaths
    };
  }


  getNativeTargetSettings(projectPath: string, mode: CviBuildMode | string): CviNativeTargetSettings {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }
    const config = getProjectModeSection(document, mode);
    const createExecutable = document.getSection('Create Executable') ?? new IniSection('Create Executable', []);
    const modules = document.getSection('Modules Forced Into Executable');
    const signing = document.getSection('Signing Info') ?? new IniSection('Signing Info', []);
    const versionValue = (key: string): string => unquote(config.get(`${key} Ex`)) ?? unquote(config.get(key)) ?? '';
    const outputKey = `Executable File_${configSuffix(mode)}`;
    const manifestInfoSec = document.getSection('Manifest Info');
    const manifestEmbedRaw = config.get('Manifest Embed') ?? manifestInfoSec?.get('Embed');
    return {
      targetType: unquote(header.get('Target Type')) ?? 'Executable',
      outputPath: resolveStoredPath(createExecutable, outputKey),
      applicationTitle: unquote(config.get('Application Title')) ?? '',
      iconFile: resolveStoredPath(config, 'Icon File') || resolveStoredPath(createExecutable, 'Icon File') || '',
      runtimeSupport: unquote(config.get('Runtime Support')) ?? 'Full Runtime Support',
      runtimeBinding: unquote(config.get('Runtime Binding')) ?? 'Shared',
      generateSourceDocumentation: unquote(config.get('Generate Source Documentation')) ?? 'None',
      manifestEmbed: parseBoolean(manifestEmbedRaw, false),
      manifestPath: resolveStoredPath(config, 'Manifest Path') || (manifestInfoSec ? resolveStoredPath(manifestInfoSec, 'Path') : '') || '',
      embedProjectUirs: parseBoolean(config.get('Embed Project .UIRs')) || parseBoolean(createExecutable.get('Embed Project .UIRs')),
      generateMapFile: parseBoolean(config.get('Generate Map File')),
      createConsoleApplication: parseBoolean(config.get('Create Console Application')),
      embedTimestamp: parseBoolean(config.get('Embed Timestamp'), true),
      usingLoadExternalModule: parseBoolean(config.get('Using LoadExternalModule')),
      forcedModules: parseStringList(modules, /^Module \d{4}$/i),
      useDefaultImportLibBaseName: parseBoolean(config.get('Use Dflt Import Lib Base Name'), true),
      importLibBaseName: unquote(config.get('Import Lib Base Name')) ?? '',
      whereToCopyDll: unquote(config.get('Where to Copy DLL')) ?? 'Do not copy',
      customDirectoryToCopyDll: resolveStoredPath(config, 'Custom Directory to Copy DLL'),
      useIviSubdirectoriesForImportLibraries: parseBoolean(config.get('Use IVI Subdirectories for Import Libraries')),
      useVxiPnpSubdirectoriesForImportLibraries: parseBoolean(config.get('Use VXIPNP Subdirectories for Import Libraries')),
      dllExports: unquote(config.get('DLL Exports')) ?? 'Include File Symbols',
      exportFiles: parseStringList(config, /^Export File\d+$/i),
      addTypeLibToDll: parseBoolean(config.get('Add Type Lib To DLL')),
      includeTypeLibHelpLinks: parseBoolean(config.get('Include Type Lib Help Links')),
      tlbHelpStyle: unquote(config.get('TLB Help Style')) ?? 'HLP',
      typeLibFpFile: resolveStoredPath(config, 'Type Lib FP File'),
      addNiTypeInfoToDll: parseBoolean(config.get('Add NI Type Info To DLL')),
      useSingleHeaderForNiTypeInfo: parseBoolean(config.get('Use Single Header for NI Type Info')),
      singleHeaderNiTypeInfoFile: resolveStoredPath(config, 'Single Header NI Type Info File'),
      versionInfo: {
        numericFileVersion: unquote(config.get('Numeric File Version')) ?? '1,0,0,0',
        numericProductVersion: unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0',
        comments: versionValue('Comments'),
        companyName: versionValue('Company Name'),
        fileDescription: versionValue('File Description'),
        fileVersion: versionValue('File Version'),
        internalName: versionValue('Internal Name'),
        legalCopyright: versionValue('Legal Copyright'),
        legalTrademarks: versionValue('Legal Trademarks'),
        originalFilename: versionValue('Original Filename'),
        privateBuild: versionValue('Private Build'),
        productName: versionValue('Product Name'),
        productVersion: versionValue('Product Version'),
        specialBuild: versionValue('Special Build')
      },
      signing: {
        enabled: parseBoolean(config.get('Sign')),
        store: unquote(config.get('Sign Store')) ?? '',
        certificate: unquote(config.get('Sign Certificate')) ?? '',
        timestampUrl: unquote(config.get('Sign Timestamp URL')) ?? '',
        descriptionUrl: unquote(config.get('Sign URL')) ?? '',
        signDebugBuild: parseBoolean(signing.get('Sign Debug Build'))
      }
    };
  }

  setNativeTargetSettings(projectPath: string, mode: CviBuildMode | string, settings: CviNativeTargetSettings): void {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }
    const config = getProjectModeSection(document, mode);
    const createExecutable = document.ensureSection('Create Executable');
    const signing = document.ensureSection('Signing Info');
    setOutputPath(createExecutable, mode, projectPath, settings.outputPath);
    config.set('Application Title', quote(settings.applicationTitle));
    setProjectReferencedPath(config, 'Icon File', projectPath, settings.iconFile);
    config.set('Runtime Support', quote(settings.runtimeSupport));
    config.set('Runtime Binding', quote(settings.runtimeBinding));
    config.set('Generate Source Documentation', quote(settings.generateSourceDocumentation));
    setBoolean(config, 'Manifest Embed', settings.manifestEmbed);
    setProjectReferencedPath(config, 'Manifest Path', projectPath, settings.manifestPath);
    setBoolean(config, 'Embed Project .UIRs', settings.embedProjectUirs);
    setBoolean(config, 'Generate Map File', settings.generateMapFile);
    setBoolean(config, 'Create Console Application', settings.createConsoleApplication);
    setBoolean(config, 'Embed Timestamp', settings.embedTimestamp);
    setBoolean(config, 'Using LoadExternalModule', settings.usingLoadExternalModule);
    const modules = document.ensureSection('Modules Forced Into Executable', 'ActiveX Server Options');
    writeStringList(modules, 'Module', settings.forcedModules, true);
    if (settings.forcedModules.filter((value) => value.trim()).length === 0) {
      document.removeSection('Modules Forced Into Executable');
    }
    setBoolean(config, 'Use Dflt Import Lib Base Name', settings.useDefaultImportLibBaseName);
    if (settings.importLibBaseName.trim() || config.has('Import Lib Base Name')) {
      config.set('Import Lib Base Name', quote(settings.importLibBaseName));
    }
    config.set('Where to Copy DLL', quote(settings.whereToCopyDll));
    setProjectReferencedPath(config, 'Custom Directory to Copy DLL', projectPath, settings.customDirectoryToCopyDll);
    setBoolean(config, 'Use IVI Subdirectories for Import Libraries', settings.useIviSubdirectoriesForImportLibraries);
    setBoolean(config, 'Use VXIPNP Subdirectories for Import Libraries', settings.useVxiPnpSubdirectoriesForImportLibraries);
    config.set('DLL Exports', quote(settings.dllExports));
    writeExportFileList(config, settings.exportFiles);
    setBoolean(config, 'Add Type Lib To DLL', settings.addTypeLibToDll);
    setBoolean(config, 'Include Type Lib Help Links', settings.includeTypeLibHelpLinks);
    config.set('TLB Help Style', quote(settings.tlbHelpStyle));
    setProjectReferencedPath(config, 'Type Lib FP File', projectPath, settings.typeLibFpFile);
    if (settings.addNiTypeInfoToDll || config.has('Add NI Type Info To DLL')) {
      setBoolean(config, 'Add NI Type Info To DLL', settings.addNiTypeInfoToDll);
    }
    if (settings.useSingleHeaderForNiTypeInfo || config.has('Use Single Header for NI Type Info')) {
      setBoolean(config, 'Use Single Header for NI Type Info', settings.useSingleHeaderForNiTypeInfo);
    }
    setProjectReferencedPath(config, 'Single Header NI Type Info File', projectPath, settings.singleHeaderNiTypeInfoFile);
    const versionPairs: Array<[string, string]> = [
      ['Comments', settings.versionInfo.comments],
      ['Company Name', settings.versionInfo.companyName],
      ['File Description', settings.versionInfo.fileDescription],
      ['File Version', settings.versionInfo.fileVersion],
      ['Internal Name', settings.versionInfo.internalName],
      ['Legal Copyright', settings.versionInfo.legalCopyright],
      ['Legal Trademarks', settings.versionInfo.legalTrademarks],
      ['Original Filename', settings.versionInfo.originalFilename],
      ['Private Build', settings.versionInfo.privateBuild],
      ['Product Name', settings.versionInfo.productName],
      ['Product Version', settings.versionInfo.productVersion],
      ['Special Build', settings.versionInfo.specialBuild]
    ];
    const resolvedCompany = (settings.versionInfo.companyName && !settings.versionInfo.companyName.includes('%company'))
      ? settings.versionInfo.companyName
      : (unquote(config.get('Company Name')) && !unquote(config.get('Company Name'))!.includes('%company'))
        ? unquote(config.get('Company Name'))!
        : '';

    const projectHeader = document.getSection('Project Header');
    const prjVer = unquote(projectHeader?.get('Version')) ?? '2000';
    const cviYear = prjVer === '2000' ? '2020' : '2020';
    const cviVer = prjVer === '2000' ? '20.0.0' : `${Math.floor(parseInt(prjVer, 10) / 100)}.${Math.floor((parseInt(prjVer, 10) % 100) / 10)}.${parseInt(prjVer, 10) % 10}`;

    const macroContext = {
      mode,
      outputPath: settings.outputPath || resolveStoredPath(createExecutable, `Executable File_${configSuffix(mode)}`),
      applicationTitle: settings.applicationTitle,
      numericFileVersion: settings.versionInfo.numericFileVersion,
      numericProductVersion: settings.versionInfo.numericProductVersion,
      companyName: resolvedCompany,
      configName: configSuffix(mode),
      cviYear,
      cviVer
    };

    if (config.has('Numeric File Version') || hasAnyVersionInfo(settings.versionInfo)) {
      config.set('Numeric File Version', quote(settings.versionInfo.numericFileVersion));
      config.set('Numeric Prod Version', quote(settings.versionInfo.numericProductVersion));
      versionPairs.forEach(([key, value]) => {
        const existingEx = unquote(config.get(`${key} Ex`));
        if (value.includes('%')) {
          config.set(`${key} Ex`, quote(value));
          if (existingEx === value && config.has(key)) {
            // Unchanged template macro: preserve existing evaluated string
          } else {
            config.set(key, quote(expandCviVersionMacros(value, macroContext)));
          }
        } else {
          config.set(key, quote(value));
          if (config.has(`${key} Ex`)) {
            config.set(`${key} Ex`, quote(value));
          }
        }
      });
    }
    setBoolean(config, 'Sign', settings.signing.enabled);
    config.set('Sign Store', quote(settings.signing.store));
    config.set('Sign Certificate', quote(settings.signing.certificate));
    config.set('Sign Timestamp URL', quote(settings.signing.timestampUrl));
    config.set('Sign URL', quote(settings.signing.descriptionUrl));
    setBoolean(signing, 'Sign Debug Build', settings.signing.signDebugBuild);
    writeText(projectPath, document.toString());
  }

  getNativeBuildOptions(projectPath: string, workspacePath: string | undefined, mode: CviBuildMode | string): CviBuildOptions {
    const document = IniDocument.parse(readText(projectPath));
    const config = getProjectModeSection(document, mode);

    let debuggingLevel = 'Standard';
    let profiling = 'Disabled';
    let uninitializedLocals = true;
    if (workspacePath && fs.existsSync(workspacePath) && path.extname(workspacePath).toLowerCase() === '.cws') {
      try {
        const cwsDoc = IniDocument.parse(readText(workspacePath));
        const cwsHeader = cwsDoc.getSection('Workspace Header');
        const projectCount = Number(cwsHeader?.get('Number of Projects') ?? '1');
        let projectIndex = 1;
        const normPrj = path.normalize(projectPath).toLowerCase();
        for (let i = 1; i <= projectCount; i++) {
          const key = `Project ${String(i).padStart(4, '0')}`;
          const val = unquote(cwsHeader?.get(key));
          if (val) {
            const resolved = path.isAbsolute(val) ? val : path.resolve(path.dirname(workspacePath), val);
            if (path.normalize(resolved).toLowerCase() === normPrj) {
              projectIndex = i;
              break;
            }
          }
        }
        const suffix = String(projectIndex).padStart(4, '0');
        const cwsModeSection = cwsDoc.getSection(`Default Build Config ${suffix} ${configSuffix(mode)}`)
          ?? cwsDoc.getSection(`Custom Build Config ${suffix} ${configSuffix(mode)}`);
        if (cwsModeSection) {
          debuggingLevel = unquote(cwsModeSection.get('Debugging Level')) ?? debuggingLevel;
          profiling = unquote(cwsModeSection.get('Profile')) ?? profiling;
          uninitializedLocals = parseBoolean(cwsModeSection.get('Enable Uninitialized Locals Runtime Warning'), uninitializedLocals);
        }
      } catch { /* ignore cws parsing error */ }
    }

    const is64 = parseBoolean(config.get('Is 64-Bit'), String(mode).endsWith('64'));
    const rawBaseAddr = unquote(config.get(is64 ? 'Image Base Address x64' : 'Image Base Address'))
      ?? unquote(config.get('Image Base Address'))
      ?? '4194304';
    const numBaseAddr = Number(rawBaseAddr);
    const hexBaseAddr = !isNaN(numBaseAddr) ? '0x' + numBaseAddr.toString(16).padStart(is64 ? 16 : 8, '0') : rawBaseAddr;

    const selectedLevel = (unquote(config.get('Selected Warning Level')) ?? 'Common') as CviWarningLevel;
    const warningListStr = unquote(config.get(`Warning List ${selectedLevel}`)) ?? '';
    const errorListStr = unquote(config.get(`Error List ${selectedLevel}`)) ?? '';

    const disabledWarningIds = parseWarningIdList(warningListStr).map((n) => Math.abs(n));
    const errorWarningIds = parseWarningIdList(errorListStr).filter((n) => n > 0);

    const hostCores = Math.max(1, os.cpus()?.length || 4);
    let concurrentCompiles = Number(config.get('Number of Concurrent Compiles') ?? '0');
    if (!concurrentCompiles || concurrentCompiles < 1) {
      concurrentCompiles = hostCores;
    } else if (concurrentCompiles > hostCores) {
      concurrentCompiles = hostCores;
    }
    const rawUninit = unquote(config.get('Uninitialized Locals Compile Warning')) ?? 'Aggressive';
    const uninitLocals: 'None' | 'Conservative' | 'Aggressive' = rawUninit === 'None' || rawUninit === 'Conservative' ? rawUninit : 'Aggressive';

    return {
      callingConvention: unquote(config.get('Default Calling Convention')) ?? 'cdecl',
      stackReserve: Number(config.get('Stack Reserve') ?? config.get('Stack Size') ?? '1048576'),
      stackCommit: Number(config.get('Stack Commit') ?? '4096'),
      imageBaseAddress: hexBaseAddr,
      optimizationLevel: unquote(config.get('Optimization Level')) ?? 'Optimize for speed (level 2)',
      profiling,
      debuggingLevel,
      detectUninitializedLocalsRuntime: uninitializedLocals,
      compilerDefines: unquote(config.get('Compiler Defines')) ?? '',
      selectedWarningLevel: selectedLevel,
      showWarningFlagsInBuildOutput: parseBoolean(config.get('Show Warning IDs in Build Output')),
      enableC99: parseBoolean(config.get('Enable C99 Extensions'), true),
      enableOpenMP: parseBoolean(config.get('Enable OpenMP Extensions')),
      compileWithPrecompiledInclude: parseBoolean(config.get('Compile with Precompiled Include File')),
      precompiledIncludeFile: resolveStoredPath(config, 'Precompiled Include File'),
      disabledWarningIds,
      errorWarningIds,
      requirePrototypes: parseBoolean(config.get('Require Prototypes'), true),
      requireReturnValues: parseBoolean(config.get('Require Return Values'), true),
      uninitializedLocalsCompile: uninitLocals,
      enableUnreferencedIdentifiersWarning: parseBoolean(config.get('Enable Unreferenced Identifiers Warning'), true),
      enablePointerMismatchWarning: parseBoolean(config.get('Enable Pointer Mismatch Warning'), true),
      enableUnreachableCodeWarning: parseBoolean(config.get('Enable Unreachable Code Warning'), true),
      enableAssignmentInConditionalWarning: parseBoolean(config.get('Enable Assignment In Conditional Warning'), true),
      concurrentCompiles
    };
  }

  setNativeBuildOptions(projectPath: string, workspacePath: string | undefined, mode: CviBuildMode | string, options: CviBuildOptions): void {
    const document = IniDocument.parse(readText(projectPath));
    const config = getProjectModeSection(document, mode);

    const is64 = parseBoolean(config.get('Is 64-Bit'), String(mode).endsWith('64'));
    config.set('Default Calling Convention', quote(options.callingConvention));
    config.set('Stack Reserve', String(options.stackReserve));
    config.set('Stack Commit', String(options.stackCommit));
    if (!config.has('Stack Size')) {
      config.set('Stack Size', String(options.stackReserve));
    }

    let baseAddrNum = 4194304;
    const trimmedAddr = options.imageBaseAddress.trim();
    if (trimmedAddr.startsWith('0x') || trimmedAddr.startsWith('0X')) {
      baseAddrNum = parseInt(trimmedAddr, 16);
    } else {
      baseAddrNum = parseInt(trimmedAddr, 10);
    }
    if (isNaN(baseAddrNum)) {
      baseAddrNum = 4194304;
    }
    config.set(is64 ? 'Image Base Address x64' : 'Image Base Address', String(baseAddrNum));
    if (!is64 && !config.has('Image Base Address x64')) {
      config.set('Image Base Address x64', String(baseAddrNum));
    }

    config.set('Optimization Level', quote(options.optimizationLevel));
    if (options.compilerDefines.trim() || config.has('Compiler Defines')) {
      config.set('Compiler Defines', quote(options.compilerDefines));
    }
    setBoolean(config, 'Enable C99 Extensions', options.enableC99);
    setBoolean(config, 'Enable OpenMP Extensions', options.enableOpenMP);
    setBoolean(config, 'Show Warning IDs in Build Output', options.showWarningFlagsInBuildOutput);
    config.set('Selected Warning Level', quote(options.selectedWarningLevel));

    const negDisabled = options.disabledWarningIds.map((id) => -Math.abs(id));
    const posErrors = options.errorWarningIds.map((id) => Math.abs(id));
    const warningListStr = formatWarningIdList(negDisabled);
    const errorListStr = formatWarningIdList(posErrors);
    const warningKey = `Warning List ${options.selectedWarningLevel}`;
    const errorKey = `Error List ${options.selectedWarningLevel}`;
    if (warningListStr || config.has(warningKey)) {
      config.set(warningKey, quote(warningListStr));
    }
    if (errorListStr || config.has(errorKey)) {
      config.set(errorKey, quote(errorListStr));
    }

    if (options.compileWithPrecompiledInclude || config.has('Compile with Precompiled Include File')) {
      setBoolean(config, 'Compile with Precompiled Include File', options.compileWithPrecompiledInclude);
    }
    if (options.precompiledIncludeFile.trim() || config.has('Precompiled Include File')) {
      setProjectReferencedPath(config, 'Precompiled Include File', projectPath, options.precompiledIncludeFile);
    }

    setBoolean(config, 'Require Prototypes', options.requirePrototypes);
    setBoolean(config, 'Require Return Values', options.requireReturnValues);
    config.set('Uninitialized Locals Compile Warning', quote(options.uninitializedLocalsCompile));
    setBoolean(config, 'Enable Unreferenced Identifiers Warning', options.enableUnreferencedIdentifiersWarning);
    setBoolean(config, 'Enable Pointer Mismatch Warning', options.enablePointerMismatchWarning);
    setBoolean(config, 'Enable Unreachable Code Warning', options.enableUnreachableCodeWarning);
    setBoolean(config, 'Enable Assignment In Conditional Warning', options.enableAssignmentInConditionalWarning);
    if (typeof options.concurrentCompiles === 'number') {
      const hostCores = Math.max(1, os.cpus()?.length || 4);
      const val = Math.max(1, Math.min(hostCores, options.concurrentCompiles));
      config.set('Number of Concurrent Compiles', String(val));
    }

    writeText(projectPath, document.toString());

    if (workspacePath && fs.existsSync(workspacePath) && path.extname(workspacePath).toLowerCase() === '.cws') {
      try {
        const cwsDoc = IniDocument.parse(readText(workspacePath));
        const cwsHeader = cwsDoc.getSection('Workspace Header');
        const projectCount = Number(cwsHeader?.get('Number of Projects') ?? '1');
        let projectIndex = 1;
        const normPrj = path.normalize(projectPath).toLowerCase();
        for (let i = 1; i <= projectCount; i++) {
          const key = `Project ${String(i).padStart(4, '0')}`;
          const val = unquote(cwsHeader?.get(key));
          if (val) {
            const resolved = path.isAbsolute(val) ? val : path.resolve(path.dirname(workspacePath), val);
            if (path.normalize(resolved).toLowerCase() === normPrj) {
              projectIndex = i;
              break;
            }
          }
        }
        const suffix = String(projectIndex).padStart(4, '0');
        const customSecName = `Custom Build Config ${suffix} ${configSuffix(mode)}`;
        const defaultSecName = `Default Build Config ${suffix} ${configSuffix(mode)}`;
        const sectionName = cwsDoc.getSection(customSecName) ? customSecName : defaultSecName;
        const cwsModeSection = cwsDoc.ensureSection(sectionName);
        cwsModeSection.set('Debugging Level', quote(options.debuggingLevel));
        cwsModeSection.set('Profile', quote(options.profiling));
        setBoolean(cwsModeSection, 'Enable Uninitialized Locals Runtime Warning', options.detectUninitializedLocalsRuntime);
        writeText(workspacePath, cwsDoc.toString());
      } catch { /* ignore cws write error */ }
    }
  }

  getTargetPath(projectPath: string, mode: CviBuildMode | string): string | undefined {
    const document = IniDocument.parse(readText(projectPath));
    const section = document.getSection('Create Executable') ?? document.getSection('Project Header');
    if (!section) {
      return undefined;
    }

    const suffix = configSuffix(mode);
    const relativePath = unquote(section.get(`Executable File_${suffix} Rel Path`));
    if (relativePath) {
      return path.resolve(path.dirname(projectPath), relativePath);
    }

    const absolute = reconstructValue(section, `Executable File_${suffix}`);
    if (absolute) {
      return fromCviPath(absolute);
    }

    if (suffix !== 'Debug' && suffix !== 'Release' && suffix !== 'Debug64' && suffix !== 'Release64') {
      const baseSuffix = String(mode).toLowerCase().includes('release')
        ? (String(mode).endsWith('64') ? 'Release64' : 'Release')
        : (String(mode).endsWith('64') ? 'Debug64' : 'Debug');
      const baseAbs = reconstructValue(section, `Executable File_${baseSuffix}`);
      if (baseAbs) {
        return fromCviPath(baseAbs);
      }
    }
    return undefined;
  }

  expandVersionMacros(projectPath: string, mode: CviBuildMode | string, text: string): string {
    const document = IniDocument.parse(readText(projectPath));
    const config = getProjectModeSection(document, mode);
    const createExec = document.getSection('Create Executable');
    const header = document.getSection('Project Header');
    const versionNum = unquote(header?.get('Version')) ?? '2000';
    const cviYear = versionNum === '2000' ? '2020' : '2020';
    const cviVer = versionNum === '2000' ? '20.0.0' : `${Math.floor(parseInt(versionNum, 10) / 100)}.${Math.floor((parseInt(versionNum, 10) % 100) / 10)}.${parseInt(versionNum, 10) % 10}`;
    const outputKey = `Executable File_${configSuffix(mode)}`;
    const outputPath = resolveStoredPath(createExec ?? new IniSection('Create Executable', []), outputKey);
    const applicationTitle = unquote(config.get('Application Title')) ?? '';
    const numericFileVersion = unquote(config.get('Numeric File Version')) ?? '1,0,0,0';
    const numericProductVersion = unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0';
    const companyName = unquote(config.get('Company Name')) ?? '';

    return expandCviVersionMacros(text, {
      mode,
      outputPath,
      applicationTitle,
      numericFileVersion,
      numericProductVersion,
      companyName,
      configName: configSuffix(mode),
      cviYear,
      cviVer
    });
  }

  getCustomConfigurations(projectPath: string, _workspacePath?: string): CviCustomBuildConfig[] {
    const document = IniDocument.parse(readText(projectPath));
    const configs: CviCustomBuildConfig[] = [];
    for (const section of document.sections) {
      const nativeMatch = section.name.match(/^Custom Build Config\s*(\d+)$/i);
      const legacyMatch = section.name.match(/^Build Config\s*(\d{1,4})(?:\s+(.+))?$/i);
      if (nativeMatch) {
        const index = parseInt(nativeMatch[1], 10);
        const name = unquote(section.get('Config Name')) ?? `Custom ${index}`;
        const is64Bit = parseBoolean(section.get('Is 64-Bit'));
        const isRelease = parseBoolean(section.get('Is Release'));
        configs.push({
          index,
          name,
          sectionName: section.name,
          is64Bit,
          isRelease
        });
      } else if (legacyMatch) {
        const index = parseInt(legacyMatch[1], 10);
        const name = unquote(section.get('Config Name')) ?? legacyMatch[2]?.trim() ?? `Config ${index}`;
        const is64Bit = parseBoolean(section.get('Is 64-Bit'));
        const isRelease = parseBoolean(section.get('Is Release'));
        configs.push({
          index,
          name,
          sectionName: section.name,
          is64Bit,
          isRelease
        });
      }
    }
    return configs.sort((a, b) => a.index - b.index);
  }

  addCustomConfiguration(projectPath: string, name: string, baseConfigName?: string, is64Bit?: boolean, isRelease?: boolean): void {
    const document = IniDocument.parse(readText(projectPath));
    const cleanName = name.trim();
    if (!cleanName) {
      throw new Error('Configuration name cannot be empty.');
    }
    const existing = this.getCustomConfigurations(projectPath);
    if (existing.some((c) => c.name.toLowerCase() === cleanName.toLowerCase()) || ['debug', 'release', 'debug64', 'release64'].includes(cleanName.toLowerCase())) {
      throw new Error(`A configuration named "${cleanName}" already exists.`);
    }

    const header = document.getSection('Project Header');
    const targetType = unquote(header?.get('Target Type')) ?? 'Executable';
    const ext = targetType === 'Dynamic Link Library' ? '.dll' : targetType === 'Static Library' ? '.lib' : '.exe';
    const baseName = path.basename(projectPath, path.extname(projectPath));
    const defaultOutputFileName = `${baseName}${ext}`;

    const effective64 = is64Bit !== undefined ? is64Bit : (baseConfigName ? baseConfigName.endsWith('64') : true);
    const effectiveRelease = isRelease !== undefined ? isRelease : (baseConfigName ? baseConfigName.toLowerCase().includes('release') : false);

    let customHeaders = document.getSection('Custom Build Configs');
    if (!customHeaders) {
      customHeaders = new IniSection('Custom Build Configs', []);
      const insertIdx = document.sections.findIndex((s) => /^Default Build Config/i.test(s.name));
      if (insertIdx >= 0) {
        document.sections.splice(insertIdx, 0, customHeaders);
      } else {
        document.sections.push(customHeaders);
      }
    }
    const nextIndex = existing.length + 1;
    const newSectionName = `Custom Build Config ${nextIndex}`;
    const newSection = new IniSection(newSectionName, []);

    if (baseConfigName) {
      const baseSection = getProjectModeSection(document, baseConfigName);
      for (const entry of baseSection.entries()) {
        newSection.set(entry.key, entry.value);
      }
    } else {
      // Default compiler and linker settings for blank custom configuration
      newSection.set('Default Calling Convention', quote('cdecl'));
      newSection.set('Optimization Level', quote(effectiveRelease ? 'Optimize for speed (level 2)' : 'No optimizations'));
      newSection.set('Require Prototypes', 'True');
      newSection.set('Show Warning IDs in Build Output', 'False');
      newSection.set('Selected Warning Level', quote('Common'));
      newSection.set('Warning List None', quote(''));
      newSection.set('Error List None', quote(''));
      newSection.set('Warning List Common', quote(''));
      newSection.set('Error List Common', quote(''));
      newSection.set('Warning List Extended', quote(''));
      newSection.set('Error List Extended', quote(''));
      newSection.set('Warning List All', quote(''));
      newSection.set('Error List All', quote(''));
      newSection.set('Warning Mode', '0');
      newSection.set('Enable Unreferenced Identifiers Warning', 'True');
      newSection.set('Enable Pointer Mismatch Warning', 'True');
      newSection.set('Enable Unreachable Code Warning', 'True');
      newSection.set('Enable Assignment In Conditional Warning', 'True');
      newSection.set('Uninitialized Locals Compile Warning', quote('Aggressive'));
      newSection.set('Require Return Values', 'True');
      newSection.set('Enable C99 Extensions', 'True');
      newSection.set('Enable OpenMP Extensions', 'False');
      newSection.set('Stack Size', '250000');
      newSection.set('Stack Reserve', '1048576');
      newSection.set('Stack Commit', '4096');
      newSection.set('Image Base Address', '4194304');
      newSection.set('Image Base Address x64', '4194304');
      newSection.set('Compiler Defines', quote('/DWIN32_LEAN_AND_MEAN'));
      newSection.set('Sign', 'False');
      newSection.set('Sign Store', quote(''));
      newSection.set('Sign Certificate', quote(''));
      newSection.set('Sign Timestamp URL', quote(''));
      newSection.set('Sign URL', quote(''));
      newSection.set('Manifest Embed', 'False');
      newSection.set('Icon File Is Rel', 'False');
      newSection.set('Icon File', quote(''));
      newSection.set('Application Title', quote(''));
      newSection.set('Use IVI Subdirectories for Import Libraries', 'False');
      newSection.set('Use VXIPNP Subdirectories for Import Libraries', 'False');
      newSection.set('Use Dflt Import Lib Base Name', 'True');
      newSection.set('Where to Copy DLL', quote('Do not copy'));
      newSection.set('Custom Directory to Copy DLL Is Rel', 'False');
      newSection.set('Custom Directory to Copy DLL', quote(''));
      newSection.set('Generate Source Documentation', quote('None'));
      newSection.set('Runtime Support', quote('Full Runtime Support'));
      newSection.set('Runtime Binding', quote('Shared'));
      newSection.set('Embed Project .UIRs', 'False');
      newSection.set('Generate Map File', 'False');
      newSection.set('Embed Timestamp', 'True');
      newSection.set('Create Console Application', 'False');
      newSection.set('Using LoadExternalModule', 'False');
      newSection.set('DLL Exports', quote('Include File Symbols'));
    }

    newSection.set('Config Name', quote(cleanName));
    setBoolean(newSection, 'Is 64-Bit', effective64);
    setBoolean(newSection, 'Is Release', effectiveRelease);

    customHeaders.set('Num Custom Build Configs', String(nextIndex));

    const lastConfigIndex = document.sections.map((s, idx) => ({ s, idx })).filter(({ s }) => /^(?:Custom\s+)?Build Config/i.test(s.name)).pop();
    if (lastConfigIndex) {
      document.sections.splice(lastConfigIndex.idx + 1, 0, newSection);
    } else {
      document.sections.push(newSection);
    }

    // Set or replicate executable file entries in [Create Executable]
    const createExec = document.getSection('Create Executable');
    if (createExec) {
      let copiedAny = false;
      if (baseConfigName) {
        const baseKey = `Executable File_${configSuffix(baseConfigName)}`;
        const basePrefix = baseKey.toLowerCase();
        for (const entry of [...createExec.entries()]) {
          const kLower = entry.key.toLowerCase();
          if (kLower === basePrefix) {
            createExec.set(`Executable File_${cleanName}`, entry.value);
            copiedAny = true;
          } else if (kLower.startsWith(basePrefix + ' ')) {
            const suffix = entry.key.slice(baseKey.length);
            createExec.set(`Executable File_${cleanName}${suffix}`, entry.value);
            copiedAny = true;
          }
        }
      }
      if (!copiedAny) {
        createExec.set(`Executable File_${cleanName} Is Rel`, 'True');
        createExec.set(`Executable File_${cleanName} Rel To`, quote('Project'));
        createExec.set(`Executable File_${cleanName} Rel Path`, quote(defaultOutputFileName));
        createExec.set(`Executable File_${cleanName}`, quote(toCviPath(path.join(path.dirname(projectPath), defaultOutputFileName))));
      }
    }

    writeText(projectPath, document.toString());

    // Update companion .cws workspace file if present
    const cwsPath = replaceExtension(projectPath, '.cws');
    if (fs.existsSync(cwsPath)) {
      try {
        const cwsDoc = IniDocument.parse(readText(cwsPath));
        const cwsSectionName = `Custom Build Config 0001 ${cleanName}`;
        if (!cwsDoc.getSection(cwsSectionName)) {
          const cwsSection = new IniSection(cwsSectionName, []);
          cwsSection.set('Generate Browse Info', 'False');
          cwsSection.set('Enable Uninitialized Locals Runtime Warning', 'True');
          cwsSection.set('Batch Build', 'False');
          cwsSection.set('Profile', quote('Disabled'));
          cwsSection.set('Debugging Level', quote('Standard'));
          cwsSection.set('Execution Trace', quote('Disabled'));
          cwsSection.set('Command Line Args', quote(''));
          cwsSection.set('Working Directory', quote(''));
          cwsSection.set('Environment Options', quote(''));
          cwsSection.set('External Process Path', quote(''));
          cwsSection.lines.push('');

          const depIdx = cwsDoc.sections.findIndex((s) => s.name.startsWith('Build Dependencies'));
          if (depIdx >= 0) {
            cwsDoc.sections.splice(depIdx, 0, cwsSection);
          } else {
            cwsDoc.sections.push(cwsSection);
          }
          writeText(cwsPath, cwsDoc.toString());
        }
      } catch {
        // Ignore workspace update error
      }
    }
  }

  duplicateConfiguration(projectPath: string, sourceName: string, targetName: string): void {
    const existing = this.getCustomConfigurations(projectPath);
    const sourceCustom = existing.find((c) => c.name.toLowerCase() === sourceName.trim().toLowerCase());
    const is64 = sourceCustom ? sourceCustom.is64Bit : sourceName.toLowerCase().endsWith('64');
    const isRel = sourceCustom ? sourceCustom.isRelease : sourceName.toLowerCase().includes('release');
    this.addCustomConfiguration(projectPath, targetName, sourceName, is64, isRel);
  }

  renameCustomConfiguration(projectPath: string, oldName: string, newName: string): void {
    const document = IniDocument.parse(readText(projectPath));
    const cleanOld = oldName.trim();
    const cleanNew = newName.trim();
    if (!cleanNew) {
      throw new Error('Configuration name cannot be empty.');
    }
    const existing = this.getCustomConfigurations(projectPath);
    if (existing.some((c) => c.name.toLowerCase() === cleanNew.toLowerCase()) || ['debug', 'release', 'debug64', 'release64'].includes(cleanNew.toLowerCase())) {
      throw new Error(`A configuration named "${cleanNew}" already exists.`);
    }

    let found = false;
    for (const section of document.sections) {
      if (/^(?:Custom\s+)?Build Config/i.test(section.name)) {
        const curName = unquote(section.get('Config Name')) ?? section.name.replace(/^(?:Custom\s+)?Build Config\s*\d*\s*/i, '').trim();
        if (curName.toLowerCase() === cleanOld.toLowerCase()) {
          section.set('Config Name', quote(cleanNew));
          found = true;
          break;
        }
      }
    }
    if (!found) {
      throw new Error(`Custom configuration "${cleanOld}" was not found.`);
    }

    const createExec = document.getSection('Create Executable');
    if (createExec) {
      const oldPrefix = `Executable File_${cleanOld}`.toLowerCase();
      const newBaseKey = `Executable File_${cleanNew}`;
      for (const entry of [...createExec.entries()]) {
        const kLower = entry.key.toLowerCase();
        if (kLower === oldPrefix) {
          createExec.delete(entry.key);
          createExec.set(newBaseKey, entry.value);
        } else if (kLower.startsWith(oldPrefix + ' ')) {
          const suffix = entry.key.slice(`Executable File_${cleanOld}`.length);
          createExec.delete(entry.key);
          createExec.set(`${newBaseKey}${suffix}`, entry.value);
        }
      }
    }

    writeText(projectPath, document.toString());

    // Update .cws if present
    const cwsPath = replaceExtension(projectPath, '.cws');
    if (fs.existsSync(cwsPath)) {
      try {
        const cwsDoc = IniDocument.parse(readText(cwsPath));
        for (const s of cwsDoc.sections) {
          if (s.name.toLowerCase() === `custom build config 0001 ${cleanOld.toLowerCase()}`) {
            s.name = `Custom Build Config 0001 ${cleanNew}`;
          }
        }
        writeText(cwsPath, cwsDoc.toString());
      } catch {}
    }
  }

  removeCustomConfiguration(projectPath: string, configName: string): void {
    const document = IniDocument.parse(readText(projectPath));
    const target = configName.trim().toLowerCase();
    const remainingSections: IniSection[] = [];
    const customSections: IniSection[] = [];

    for (const section of document.sections) {
      if (/^Custom Build Config\s*\d+$/i.test(section.name) || /^Build Config\s*\d{1,4}/i.test(section.name)) {
        const curName = unquote(section.get('Config Name')) ?? section.name.replace(/^(?:Custom\s+)?Build Config\s*\d*\s*/i, '').trim();
        if (curName.toLowerCase() === target) {
          continue;
        }
        customSections.push(section);
      } else {
        remainingSections.push(section);
      }
    }

    customSections.forEach((section, idx) => {
      const nextIndex = idx + 1;
      section.name = `Custom Build Config ${nextIndex}`;
    });

    const customHeaders = document.getSection('Custom Build Configs');
    if (customHeaders) {
      customHeaders.set('Num Custom Build Configs', String(customSections.length));
    }

    const createExec = document.getSection('Create Executable');
    if (createExec) {
      const prefix = `Executable File_${configName.trim()}`.toLowerCase();
      for (const entry of [...createExec.entries()]) {
        const kLower = entry.key.toLowerCase();
        if (kLower === prefix || kLower.startsWith(prefix + ' ')) {
          createExec.delete(entry.key);
        }
      }
    }

    document.sections.length = 0;
    document.sections.push(...remainingSections, ...customSections);
    writeText(projectPath, document.toString());

    // Update .cws if present
    const cwsPath = replaceExtension(projectPath, '.cws');
    if (fs.existsSync(cwsPath)) {
      try {
        const cwsDoc = IniDocument.parse(readText(cwsPath));
        for (const s of [...cwsDoc.sections]) {
          if (s.name.toLowerCase() === `custom build config 0001 ${target}`) {
            cwsDoc.removeSection(s.name);
          }
        }
        writeText(cwsPath, cwsDoc.toString());
      } catch {}
    }
  }


  getWorkspaceRunOptions(workspacePath: string, projectIndex: number, mode: CviBuildMode = 'debug'): CviRunOptions {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      return { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' };
    }
    const document = IniDocument.parse(readText(workspacePath));
    const suffix = String(projectIndex).padStart(4, '0');
    const modeSection = document.getSection(`Default Build Config ${suffix} ${modeSuffix(mode)}`);
    const section = document.getSection(`Command Line Args ${suffix}`);
    const dllSection = document.getSection(`DLL Debugging Support ${suffix}`);
    const value = (key: string): string => reconstructValue(modeSection ?? new IniSection('', []), key)
      ?? reconstructValue(section ?? new IniSection('', []), key)
      ?? '';
    return {
      arguments: value('Command Line Args'),
      workingDirectory: value('Working Directory'),
      environmentOptions: value('Environment Options'),
      externalProcessPath: value('External Process Path') || reconstructValue(dllSection ?? new IniSection('', []), 'External Process Path') || ''
    };
  }

  setWorkspaceRunOptions(workspacePath: string, projectIndex: number, mode: CviBuildMode, options: CviRunOptions): void {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      return;
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }
    const projectCount = Number(header.get('Number of Projects') ?? '0');
    if (projectIndex < 1 || projectIndex > projectCount || !header.has(`Project ${workspaceProjectSuffix(projectIndex)}`)) {
      throw new Error(`Refusing to update CVI run settings: project ${projectIndex} is not declared in the workspace.`);
    }
    const version = Number(header.get('Version') ?? '1200');
    ensureWorkspaceProjectSections(document, projectIndex, version);
    const suffix = workspaceProjectSuffix(projectIndex);
    const sectionName = `Default Build Config ${suffix} ${modeSuffix(mode)}`;
    const config = document.getSection(sectionName);
    if (!config) {
      throw new Error(`Unable to initialize CVI run settings: [${sectionName}] is missing.`);
    }
    // CVI persists run options per build configuration in [Default Build Config ....].
    // Do not mirror values into the legacy [Command Line Args ....] or
    // [DLL Debugging Support ....] sections: rewriting those compatibility
    // sections caused some CVI workspaces to become unreadable.
    setPossiblyLongStringValue(config, 'Command Line Args', options.arguments);
    setPossiblyLongRuntimePathValue(config, 'Working Directory', options.workingDirectory);
    setPossiblyLongStringValue(config, 'Environment Options', options.environmentOptions);
    setPossiblyLongRuntimePathValue(config, 'External Process Path', options.externalProcessPath);
    writeText(workspacePath, document.toString());
  }

  inspectWorkspaceCompatibility(workspacePath: string): string[] {
    if (path.extname(workspacePath).toLowerCase() !== '.cws' || !fs.existsSync(workspacePath)) {
      return [];
    }
    const document = IniDocument.parse(readText(workspacePath));
    const issues: string[] = [];
    const header = document.getSection('Workspace Header');
    const version = Number(header?.get('Version') ?? '1200');
    const projectCount = Number(header?.get('Number of Projects') ?? '0');
    for (let projectIndex = 1; projectIndex <= projectCount; projectIndex += 1) {
      for (const sectionName of requiredWorkspaceProjectSectionNames(document, projectIndex, version)) {
        if (!document.getSection(sectionName)) {
          issues.push(`[${sectionName}] is missing for workspace project ${workspaceProjectSuffix(projectIndex)}.`);
        }
      }
    }
    const configuredValues = collectConfiguredRunValues(document);
    for (const section of document.sections) {
      if (/^Default Build Config \d{4} (?:Debug|Release|Debug64|Release64)$/i.test(section.name) || /^DLL Debugging Support \d{4}$/i.test(section.name)) {
        for (const key of ['Working Directory', 'External Process Path']) {
          const value = reconstructValue(section, key);
          if (value && toCviRuntimeStoragePath(value) !== value) {
            issues.push(`[${section.name}] ${key} uses a non-CVI path representation: ${value}`);
          }
        }
      }
      const legacyCommandMatch = section.name.match(/^Command Line Args (\d{4})$/i);
      if (legacyCommandMatch) {
        if (reconstructValue(section, 'External Process Path') !== undefined) {
          issues.push(`[${section.name}] contains an unexpected External Process Path compatibility key.`);
        }
        for (const key of ['Command Line Args', 'Working Directory', 'Environment Options']) {
          const value = reconstructValue(section, key) ?? '';
          if (value && configuredValues.get(legacyCommandMatch[1])?.get(key)?.has(value)) {
            issues.push(`[${section.name}] duplicates per-configuration ${key}.`);
          }
        }
      }
      const legacyDllMatch = section.name.match(/^DLL Debugging Support (\d{4})$/i);
      if (legacyDllMatch) {
        const value = reconstructValue(section, 'External Process Path') ?? '';
        if (value && configuredValues.get(legacyDllMatch[1])?.get('External Process Path')?.has(value)) {
          issues.push(`[${section.name}] duplicates a per-configuration External Process Path.`);
        }
      }
    }
    return issues;
  }

  repairWorkspaceCompatibility(workspacePath: string): { changed: boolean; changes: string[] } {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      throw new Error('Native workspace compatibility repair requires a .cws workspace.');
    }
    const document = IniDocument.parse(readText(workspacePath));
    const changes: string[] = [];
    const normalizePathKey = (section: IniSection, key: string): void => {
      const current = reconstructValue(section, key);
      if (current === undefined) {
        return;
      }
      const normalized = toCviRuntimeStoragePath(current);
      if (normalized !== current) {
        setPossiblyLongStringValue(section, key, normalized);
        changes.push(`[${section.name}] ${key}: ${current} -> ${normalized}`);
      }
    };
    for (const section of document.sections) {
      if (/^Default Build Config \d{4} (?:Debug|Release|Debug64|Release64)$/i.test(section.name)) {
        normalizePathKey(section, 'Working Directory');
        normalizePathKey(section, 'External Process Path');
      }
    }
    const configuredValues = collectConfiguredRunValues(document);
    for (const section of document.sections) {
      const legacyCommandMatch = section.name.match(/^Command Line Args (\d{4})$/i);
      if (legacyCommandMatch) {
        normalizePathKey(section, 'Working Directory');
        if (reconstructValue(section, 'External Process Path') !== undefined) {
          deletePossiblyLongValue(section, 'External Process Path');
          changes.push(`[${section.name}] removed unexpected External Process Path compatibility key.`);
        }
        for (const key of ['Command Line Args', 'Working Directory', 'Environment Options']) {
          const current = reconstructValue(section, key) ?? '';
          if (current && configuredValues.get(legacyCommandMatch[1])?.get(key)?.has(current)) {
            setPossiblyLongStringValue(section, key, '');
            changes.push(`[${section.name}] cleared duplicated legacy ${key}.`);
          }
        }
      }
      const legacyDllMatch = section.name.match(/^DLL Debugging Support (\d{4})$/i);
      if (legacyDllMatch) {
        normalizePathKey(section, 'External Process Path');
        const current = reconstructValue(section, 'External Process Path') ?? '';
        if (current && configuredValues.get(legacyDllMatch[1])?.get('External Process Path')?.has(current)) {
          setPossiblyLongStringValue(section, 'External Process Path', '');
          changes.push(`[${section.name}] cleared duplicated legacy External Process Path.`);
        }
      }
    }
    const header = document.getSection('Workspace Header');
    const version = Number(header?.get('Version') ?? '1200');
    const projectCount = Number(header?.get('Number of Projects') ?? '0');
    for (let projectIndex = 1; projectIndex <= projectCount; projectIndex += 1) {
      changes.push(...ensureWorkspaceProjectSections(document, projectIndex, version));
    }
    if (changes.length > 0) {
      writeText(workspacePath, document.toString());
    }
    return { changed: changes.length > 0, changes };
  }


  getProjectBuildActions(projectPath: string, mode: CviBuildMode): { preBuildActions: string[]; customBuildActions: string[]; postBuildActions: string[]; nativeSectionsPresent: boolean } {
    const document = IniDocument.parse(readText(projectPath));
    const modeName = modeSuffix(mode);
    const readActions = (kind: string): { actions: string[]; present: boolean } => {
      const section = document.getSection(`${modeName} ${kind}`);
      if (!section) {
        return { actions: [], present: false };
      }
      const indices = new Set<number>();
      for (const { key } of section.entries()) {
        const match = key.match(/^Build Action(\d+)(?:\s*Line\d{4})?$/i);
        if (match) {
          indices.add(Number(match[1]));
        }
      }
      const sortedIndices = Array.from(indices).sort((a, b) => a - b);
      const actions = sortedIndices
        .map((index) => reconstructActionValue(section, `Build Action${index}`) ?? '')
        .filter(Boolean);
      return { actions, present: true };
    };
    const pre = readActions('Pre-build Actions');
    const custom = readActions('Custom Build Actions');
    const post = readActions('Post-build Actions');
    return {
      preBuildActions: pre.actions,
      customBuildActions: custom.actions,
      postBuildActions: post.actions,
      nativeSectionsPresent: pre.present || custom.present || post.present
    };
  }

  setProjectBuildActions(projectPath: string, mode: CviBuildMode, actions: { preBuildActions: string[]; customBuildActions: string[]; postBuildActions: string[] }): void {
    const document = IniDocument.parse(readText(projectPath));
    const modeName = modeSuffix(mode);
    const writeActions = (kind: string, values: string[]): void => {
      const sectionName = `${modeName} ${kind}`;
      const normalized = values.map((value) => String(value ?? '')).filter((v) => v.trim().length > 0);
      if (!normalized.length) {
        document.removeSection(sectionName);
        return;
      }
      const section = document.ensureSection(sectionName, 'Signing Info');
      section.deleteMatching(/^\s*Build Action\d+(?:\s*Line\d{4})?\s*=/i);
      normalized.forEach((value, index) => setPossiblyLongActionValue(section, `Build Action${index + 1}`, value));
      if (!section.lines.some((line) => line.trim() === '')) {
        section.lines.push('');
      }
    };
    writeActions('Pre-build Actions', actions.preBuildActions);
    writeActions('Custom Build Actions', actions.customBuildActions);
    writeActions('Post-build Actions', actions.postBuildActions);
    writeText(projectPath, document.toString());
  }

  setTargetType(projectPath: string, targetType: string): void {
    if (!['Executable', 'Dynamic Link Library', 'Static Library'].includes(targetType)) {
      throw new Error(`Unsupported CVI target type: ${targetType}`);
    }
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }
    header.set('Target Type', quote(targetType));
    const target = document.ensureSection('Create Executable');
    const extension = targetType === 'Dynamic Link Library' ? '.dll' : targetType === 'Static Library' ? '.lib' : '.exe';
    for (const mode of ['Debug', 'Release', 'Debug64', 'Release64']) {
      const relKey = `Executable File_${mode} Rel Path`;
      const absoluteKey = `Executable File_${mode}`;
      const currentRelative = unquote(target.get(relKey));
      const currentAbsolute = reconstructValue(target, absoluteKey);
      if (currentRelative) {
        target.set(relKey, quote(replaceExtension(currentRelative, extension)));
      } else {
        target.set(`Executable File_${mode} Is Rel`, 'True');
        target.set(`Executable File_${mode} Rel To`, quote('Project'));
        target.set(relKey, quote(`${path.basename(projectPath, path.extname(projectPath))}${extension}`));
      }
      if (currentAbsolute) {
        setPossiblyLongValue(target, absoluteKey, replaceExtension(currentAbsolute, extension));
      } else {
        setPossiblyLongValue(target, absoluteKey, path.join(path.dirname(projectPath), `${path.basename(projectPath, path.extname(projectPath))}${extension}`));
      }
    }
    writeText(projectPath, document.toString());
  }

  setWorkspaceActiveProject(workspacePath: string, projectIndex: number): void {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      return;
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }
    const projectCount = Number(header.get('Number of Projects') ?? '0');
    if (projectIndex < 1 || projectIndex > projectCount) {
      throw new Error(`Invalid project index ${projectIndex}.`);
    }
    header.set('Active Project', String(projectIndex));
    writeText(workspacePath, document.toString());
  }

  addProjectToWorkspace(workspacePath: string, projectPath: string): number {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      throw new Error('A standalone .prj cannot contain multiple projects. Open or create a .cws workspace first.');
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }

    const workspaceDirectory = path.dirname(workspacePath);
    const relativePath = normalizeRelativePath(workspaceDirectory, projectPath);
    const existing = header.entries().find(({ key, value }) => /^Project \d{4}$/i.test(key) && (unquote(value) ?? '').toLowerCase() === relativePath.toLowerCase());
    if (existing) {
      return Number(existing.key.match(/\d{4}/)?.[0] ?? '1');
    }

    const nextIndex = Number(header.get('Number of Projects') ?? '0') + 1;
    header.set('Number of Projects', String(nextIndex));
    header.set(`Project ${workspaceProjectSuffix(nextIndex)}`, quote(relativePath));
    if (!header.has('Active Project')) {
      header.set('Active Project', '1');
    }
    const version = Number(header.get('Version') ?? '1200');
    ensureWorkspaceProjectSections(document, nextIndex, version);
    writeText(workspacePath, document.toString());
    return nextIndex;
  }

  removeProjectFromWorkspace(workspacePath: string, projectIndex: number): void {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      throw new Error('Cannot remove the only project from a standalone .prj view.');
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }

    const count = Number(header.get('Number of Projects') ?? '0');
    const entries: string[] = [];
    for (let index = 1; index <= count; index += 1) {
      const value = header.get(`Project ${String(index).padStart(4, '0')}`);
      if (value && index !== projectIndex) {
        entries.push(value);
      }
    }

    header.deleteMatching(/^\s*Project \d{4}(?:\s+.*)?\s*=/i);
    header.set('Number of Projects', String(entries.length));
    entries.forEach((value, index) => header.set(`Project ${String(index + 1).padStart(4, '0')}`, value));

    const currentActive = Number(header.get('Active Project') ?? '1');
    const nextActive = entries.length === 0 ? 0 : Math.min(currentActive === projectIndex ? 1 : currentActive > projectIndex ? currentActive - 1 : currentActive, entries.length);
    header.set('Active Project', String(nextActive));
    writeText(workspacePath, document.toString());
  }

  addFilesToProject(projectPath: string, filePaths: string[], folderOverride?: string): number {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }

    const projectDirectory = path.dirname(projectPath);
    const existingFiles = this.parseProject(projectPath).files.map((file) => path.normalize(file.absolutePath).toLowerCase());
    let nextId = document.sections
      .filter((section) => /^File \d{4}$/i.test(section.name))
      .map((section) => Number(section.name.match(/\d{4}/)?.[0] ?? '0'))
      .reduce((max, value) => Math.max(max, value), 0) + 1;
    let added = 0;

    for (const filePath of filePaths) {
      const normalized = path.normalize(filePath).toLowerCase();
      if (existingFiles.includes(normalized)) {
        continue;
      }

      const fileType = fileTypeForPath(filePath);
      const folder = folderOverride !== undefined ? folderOverride.trim() : '';
      const relativePath = normalizeRelativePath(projectDirectory, filePath);
      const sectionName = `File ${String(nextId).padStart(4, '0')}`;
      const section = new IniSection(sectionName, []);
      section.set('File Type', quote(fileType));
      section.set('Res Id', String(nextId));
      section.set('Path Is Rel', 'True');
      section.set('Path Rel To', quote('Project'));
      section.set('Path Rel Path', quote(relativePath));
      setPossiblyLongValue(section, 'Path', filePath);
      section.set('Exclude', 'False');
      if (fileType === 'CSource') {
        section.set('Compile Into Object File', 'False');
      }
      section.set('Project Flags', '0');
      this.setFileFolder(section, document, folder);
      section.lines.push('');
      document.addSection(section, 'Folders');
      existingFiles.push(normalized);
      nextId += 1;
      added += 1;
    }

    header.set('Number of Files', String(Number(header.get('Number of Files') ?? '0') + added));
    writeText(projectPath, document.toString());
    return added;
  }

  removeFileFromProject(projectPath: string, sectionName: string): void {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }
    if (!document.getSection(sectionName)) {
      return;
    }
    document.removeSection(sectionName);
    const remaining = document.sections.filter((section) => /^File \d{4}$/i.test(section.name));
    header.set('Number of Files', String(remaining.length));
    writeText(projectPath, document.toString());
  }


  addFolderToProject(projectPath: string, folder: string): void {
    const normalizedFolder = normalizeLogicalFolder(folder);
    if (!normalizedFolder) {
      throw new Error('A non-empty CVI logical folder name is required.');
    }
    const document = IniDocument.parse(readText(projectPath));
    this.ensureProjectFolder(document, normalizedFolder);
    writeText(projectPath, document.toString());
  }

  renameFolderInProject(projectPath: string, oldFolder: string, newFolder: string): void {
    const oldNormalized = normalizeLogicalFolder(oldFolder);
    const newNormalized = normalizeLogicalFolder(newFolder);
    if (!oldNormalized || !newNormalized) {
      throw new Error('Both CVI logical folder names are required.');
    }
    if (oldNormalized.toLowerCase() === newNormalized.toLowerCase()) {
      return;
    }

    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');

    for (const { key, value } of foldersSection.entries()) {
      const match = key.match(/^Folder (\d+)$/i);
      if (match) {
        const id = match[1];
        const currentPath = normalizeLogicalFolder(unquote(value) ?? '');
        if (isSameOrDescendantFolder(currentPath, oldNormalized)) {
          const updatedPath = replaceFolderPrefix(currentPath, oldNormalized, newNormalized);
          foldersSection.set(`Folder ${id}`, quote(updatedPath));
          const newBasename = updatedPath.includes('/') ? updatedPath.slice(updatedPath.lastIndexOf('/') + 1) : updatedPath;
          foldersSection.set(`FolderEx ${id}`, quote(newBasename));
        }
      }
    }

    for (const section of document.sections.filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      const current = normalizeLogicalFolder(unquote(section.get('Folder')) ?? '');
      if (isSameOrDescendantFolder(current, oldNormalized)) {
        const updatedPath = replaceFolderPrefix(current, oldNormalized, newNormalized);
        section.set('Folder', quote(updatedPath));
      }
    }

    this.ensureProjectFolder(document, newNormalized);
    writeText(projectPath, document.toString());
  }

  removeFolderFromProject(projectPath: string, folder: string, removeFileReferences: boolean): void {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      throw new Error('A CVI logical folder name is required.');
    }

    const document = IniDocument.parse(readText(projectPath));
    const parentFolder = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    for (const section of [...document.sections].filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      const current = normalizeLogicalFolder(unquote(section.get('Folder')) ?? '');
      if (!isSameOrDescendantFolder(current, normalized)) {
        continue;
      }
      if (removeFileReferences) {
        document.removeSection(section.name);
      } else {
        const suffix = current.slice(normalized.length).replace(/^\/+/, '');
        const target = [parentFolder, suffix].filter(Boolean).join('/');
        this.setFileFolder(section, document, target);
      }
    }

    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter((f) => !isSameOrDescendantFolder(f, normalized));

    this.rewriteFoldersSection(document, foldersSection, existing);

    const header = document.getSection('Project Header');
    if (header) {
      header.set('Number of Files', String(document.sections.filter((section) => /^File \d{4}$/i.test(section.name)).length));
    }
    writeText(projectPath, document.toString());
  }

  setFileExcluded(projectPath: string, sectionName: string, excluded: boolean): void {
    const section = this.requireProjectFileSection(projectPath, sectionName);
    section.section.set('Exclude', excluded ? 'True' : 'False');
    writeText(projectPath, section.document.toString());
  }

  synchronizeProjectLibraries(projectPath: string, isDebug: boolean, is64: boolean): LibrarySyncResult {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((section) => /^File \d{4}$/i.test(section.name));

    interface LibEntry {
      section: IniSection;
      fileName: string;
      baseName: string;
      isCandidateDebug: boolean;
      stem: string;
      inLibraryFolder: boolean;
    }

    const libEntries: LibEntry[] = [];
    let changed = false;
    const included: string[] = [];
    const excluded: string[] = [];
    const convertedPaths: Array<{ file: string; from: string; to: string }> = [];

    for (const section of fileSections) {
      const fileType = unquote(section.get('File Type')) ?? 'Other';
      const folder = unquote(section.get('Folder')) ?? defaultFolderForType(fileType);

      const rawRelPath = unquote(section.get('Path Rel Path'));
      const rawAbsPath = reconstructValue(section, 'Path');
      const rawPath = rawRelPath ?? rawAbsPath ?? '';
      const fileName = path.basename(fromCviPath(rawPath));
      const isLib = fileType === 'Library' || /\.lib$/i.test(fileName);
      if (!isLib) {
        continue;
      }

      const inLibraryFolder = folder === 'Library Files' || fileType === 'Library';
      const baseName = fileName.replace(/\.lib$/i, '');
      const isCandidateDebug = /_debug$/i.test(baseName);
      const stem = isCandidateDebug ? baseName.replace(/_debug$/i, '') : baseName;

      libEntries.push({ section, fileName, baseName, isCandidateDebug, stem, inLibraryFolder });

      // Path conversion for 32/64 bit (msvc vs msvc64)
      let pathChanged = false;
      const originalPath = rawRelPath ?? rawAbsPath ?? '';
      if (is64) {
        if (rawRelPath && /(?<=[/\\])msvc(?=[/\\])/i.test(rawRelPath)) {
          const newRel = rawRelPath.replace(/(?<=[/\\])msvc(?=[/\\])/gi, 'msvc64');
          section.set('Path Rel Path', quote(newRel));
          pathChanged = true;
        }
        if (rawAbsPath && /(?<=[/\\])msvc(?=[/\\])/i.test(rawAbsPath)) {
          const newAbs = rawAbsPath.replace(/(?<=[/\\])msvc(?=[/\\])/gi, 'msvc64');
          setPossiblyLongValue(section, 'Path', fromCviPath(newAbs));
          pathChanged = true;
        }
      } else {
        if (rawRelPath && /(?<=[/\\])msvc64(?=[/\\])/i.test(rawRelPath)) {
          const newRel = rawRelPath.replace(/(?<=[/\\])msvc64(?=[/\\])/gi, 'msvc');
          section.set('Path Rel Path', quote(newRel));
          pathChanged = true;
        }
        if (rawAbsPath && /(?<=[/\\])msvc64(?=[/\\])/i.test(rawAbsPath)) {
          const newAbs = rawAbsPath.replace(/(?<=[/\\])msvc64(?=[/\\])/gi, 'msvc');
          setPossiblyLongValue(section, 'Path', fromCviPath(newAbs));
          pathChanged = true;
        }
      }

      if (pathChanged) {
        changed = true;
        const updatedPath = unquote(section.get('Path Rel Path')) ?? reconstructValue(section, 'Path') ?? '';
        convertedPaths.push({ file: fileName, from: originalPath, to: updatedPath });
      }
    }

    const libraryFolderEntries = libEntries.filter((e) => e.inLibraryFolder);
    const stemsWithDebug = new Set(libraryFolderEntries.filter((e) => e.isCandidateDebug).map((e) => e.stem.toLowerCase()));
    const stemsWithRelease = new Set(libraryFolderEntries.filter((e) => !e.isCandidateDebug).map((e) => e.stem.toLowerCase()));
    const pairedStems = new Set([...stemsWithDebug].filter((stem) => stemsWithRelease.has(stem)));

    for (const entry of libraryFolderEntries) {
      if (!pairedStems.has(entry.stem.toLowerCase())) {
        continue;
      }

      const shouldExclude = entry.isCandidateDebug ? !isDebug : isDebug;
      const currentExclude = parseBoolean(entry.section.get('Exclude'));

      if (currentExclude !== shouldExclude) {
        entry.section.set('Exclude', shouldExclude ? 'True' : 'False');
        changed = true;
        if (shouldExclude) {
          excluded.push(entry.fileName);
        } else {
          included.push(entry.fileName);
        }
      }
    }

    if (changed) {
      writeText(projectPath, document.toString());
    }

    return { changed, included, excluded, convertedPaths };
  }

  setDebugLibraryExclusions(projectPath: string, isDebug: boolean, is64 = false): DebugLibrarySwitchResult {
    return this.synchronizeProjectLibraries(projectPath, isDebug, is64);
  }

  setCompileIntoObjectFile(projectPath: string, sectionName: string, enabled: boolean): void {
    const section = this.requireProjectFileSection(projectPath, sectionName);
    const fileType = unquote(section.section.get('File Type')) ?? 'Other';
    if (fileType !== 'CSource') {
      throw new Error('The .Obj option is available only for C source files.');
    }
    section.section.set('Compile Into Object File', enabled ? 'True' : 'False');
    writeText(projectPath, section.document.toString());
  }

  replaceFileInProject(projectPath: string, sectionName: string, replacementPath: string): void {
    const { document, section } = this.requireProjectFileSection(projectPath, sectionName);
    const projectDirectory = path.dirname(projectPath);
    const fileType = fileTypeForPath(replacementPath);
    section.set('File Type', quote(fileType));
    section.set('Path Is Rel', 'True');
    section.set('Path Rel To', quote('Project'));
    section.set('Path Rel Path', quote(normalizeRelativePath(projectDirectory, replacementPath)));
    setPossiblyLongValue(section, 'Path', replacementPath);
    if (fileType === 'CSource') {
      if (!section.has('Compile Into Object File')) {
        section.set('Compile Into Object File', 'False');
      }
    } else {
      section.delete('Compile Into Object File');
    }
    writeText(projectPath, document.toString());
  }

  moveFilesToFolderInProject(projectPath: string, sectionNames: string[], folder: string): number {
    const normalizedFolder = normalizeLogicalFolder(folder);
    const sectionNameSet = new Set(sectionNames.map((name) => name.trim()).filter(Boolean));
    if (sectionNameSet.size === 0) {
      return 0;
    }

    const document = IniDocument.parse(readText(projectPath));
    let moved = 0;
    for (const section of document.sections.filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      if (!sectionNameSet.has(section.name)) {
        continue;
      }
      const rawCurrent = unquote(section.get('Folder'));
      const currentFolder = (!rawCurrent || rawCurrent === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawCurrent);
      const rawFolderId = section.get('Folder Id');
      if (currentFolder.toLowerCase() === normalizedFolder.toLowerCase() && (normalizedFolder ? rawFolderId !== undefined : rawFolderId === undefined)) {
        continue;
      }
      this.setFileFolder(section, document, normalizedFolder);
      moved += 1;
    }

    if (moved > 0) {
      writeText(projectPath, document.toString());
    }
    return moved;
  }

  moveFileBefore(projectPath: string, sectionName: string, targetSectionName?: string, targetFolder?: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const sectionIndex = fileSections.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (sectionIndex < 0) {
      return false;
    }
    const section = fileSections[sectionIndex];
    if (targetFolder !== undefined) {
      this.setFileFolder(section, document, targetFolder);
    }
    fileSections.splice(sectionIndex, 1);
    const targetIndex = targetSectionName
      ? fileSections.findIndex((s) => s.name.toLowerCase() === targetSectionName.toLowerCase())
      : -1;
    if (targetIndex >= 0) {
      fileSections.splice(targetIndex, 0, section);
    } else {
      fileSections.push(section);
    }
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFileUp(projectPath: string, sectionName: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const target = fileSections.find((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (!target) {
      return false;
    }
    const rawTargetFolder = unquote(target.get('Folder'));
    const targetFolder = (!rawTargetFolder || rawTargetFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawTargetFolder);
    const siblings = fileSections.filter((s) => {
      const raw = unquote(s.get('Folder'));
      const f = (!raw || raw === 'Not In A Folder') ? '' : normalizeLogicalFolder(raw);
      return f.toLowerCase() === targetFolder.toLowerCase();
    });
    const siblingIndex = siblings.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (siblingIndex <= 0) {
      return false;
    }
    const prevSibling = siblings[siblingIndex - 1];
    const prevGlobalIndex = fileSections.indexOf(prevSibling);
    const targetGlobalIndex = fileSections.indexOf(target);
    fileSections.splice(targetGlobalIndex, 1);
    fileSections.splice(prevGlobalIndex, 0, target);
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFileDown(projectPath: string, sectionName: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const target = fileSections.find((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (!target) {
      return false;
    }
    const rawTargetFolder = unquote(target.get('Folder'));
    const targetFolder = (!rawTargetFolder || rawTargetFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawTargetFolder);
    const siblings = fileSections.filter((s) => {
      const raw = unquote(s.get('Folder'));
      const f = (!raw || raw === 'Not In A Folder') ? '' : normalizeLogicalFolder(raw);
      return f.toLowerCase() === targetFolder.toLowerCase();
    });
    const siblingIndex = siblings.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (siblingIndex < 0 || siblingIndex >= siblings.length - 1) {
      return false;
    }
    const nextSibling = siblings[siblingIndex + 1];
    const nextGlobalIndex = fileSections.indexOf(nextSibling);
    const targetGlobalIndex = fileSections.indexOf(target);
    fileSections.splice(targetGlobalIndex, 1);
    fileSections.splice(nextGlobalIndex, 0, target);
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderBefore(projectPath: string, folder: string, targetFolder?: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    const normalizedTarget = targetFolder ? normalizeLogicalFolder(targetFolder) : undefined;
    if (!normalized || normalized.toLowerCase() === normalizedTarget?.toLowerCase()) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx >= 0) {
      existing.splice(idx, 1);
    }
    const targetIdx = normalizedTarget ? existing.findIndex((f) => f.toLowerCase() === normalizedTarget.toLowerCase()) : -1;
    if (targetIdx >= 0) {
      existing.splice(targetIdx, 0, normalized);
    } else {
      existing.push(normalized);
    }
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderUp(projectPath: string, folder: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx <= 0) {
      return false;
    }
    const temp = existing[idx - 1];
    existing[idx - 1] = existing[idx];
    existing[idx] = temp;
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderDown(projectPath: string, folder: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx < 0 || idx >= existing.length - 1) {
      return false;
    }
    const temp = existing[idx + 1];
    existing[idx + 1] = existing[idx];
    existing[idx] = temp;
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  private rewriteFoldersSection(document: IniDocument, foldersSection: IniSection, folders: string[]): void {
    const preserved = foldersSection.entries().filter(
      ({ key }) => !/^Folder \d+$/i.test(key) && !/^FolderEx \d+/i.test(key)
    );
    foldersSection.deleteMatching(/^Folder \d+$/i);
    foldersSection.deleteMatching(/^FolderEx \d+/i);
    preserved.forEach(({ key, value }) => foldersSection.set(key, value));

    const pathToId = new Map<string, number>();
    folders.forEach((folder, index) => {
      pathToId.set(folder.toLowerCase(), index);
      const basename = folder.includes('/') ? folder.slice(folder.lastIndexOf('/') + 1) : folder;
      foldersSection.set(`Folder ${index}`, quote(folder));
      foldersSection.set(`FolderEx ${index}`, quote(basename));
    });

    folders.forEach((folder, index) => {
      if (folder.includes('/')) {
        const parentPath = folder.slice(0, folder.lastIndexOf('/')).toLowerCase();
        const parentId = pathToId.get(parentPath);
        if (parentId !== undefined) {
          foldersSection.set(`FolderEx ${index} Parent`, String(parentId));
        }
      }
    });

    for (const section of document.sections.filter((s) => /^File \d{4}$/i.test(s.name))) {
      const rawFolder = unquote(section.get('Folder'));
      const normFolder = (!rawFolder || rawFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawFolder);
      if (normFolder) {
        const newId = pathToId.get(normFolder.toLowerCase());
        if (newId !== undefined) {
          section.set('Folder Id', String(newId));
        }
      } else {
        section.deleteMatching(/^Folder Id$/i);
      }
    }
  }

  private resequenceFileSections(document: IniDocument, fileSections: IniSection[]): void {
    const firstIndex = document.sections.findIndex((s) => /^File \d{4}$/i.test(s.name));
    document.sections.splice(0, document.sections.length, ...document.sections.filter((s) => !/^File \d{4}$/i.test(s.name)));
    fileSections.forEach((section, index) => {
      const newName = `File ${String(index + 1).padStart(4, '0')}`;
      section.name = newName;
      section.set('Res Id', String(index + 1));
    });
    if (firstIndex >= 0) {
      document.sections.splice(firstIndex, 0, ...fileSections);
    } else {
      const foldersIndex = document.sections.findIndex((s) => s.name.toLowerCase() === 'folders');
      if (foldersIndex >= 0) {
        document.sections.splice(foldersIndex, 0, ...fileSections);
      } else {
        document.sections.push(...fileSections);
      }
    }
    const header = document.getSection('Project Header');
    if (header) {
      header.set('Number of Files', String(fileSections.length));
    }
  }

  createWorkspaceAndProject(rootDirectory: string, workspaceName: string, projectName: string, targetType: string, cviDir: string | undefined, formatVersion: number): { workspacePath: string; projectPath: string } {
    fs.mkdirSync(rootDirectory, { recursive: true });
    const projectPath = path.join(rootDirectory, `${projectName}.prj`);
    const workspacePath = path.join(rootDirectory, `${workspaceName}.cws`);
    if (fs.existsSync(projectPath) || fs.existsSync(workspacePath)) {
      throw new Error('The target workspace or project file already exists.');
    }

    writeText(projectPath, this.createMinimalProjectText(projectPath, projectName, targetType, cviDir, formatVersion));
    writeText(workspacePath, this.createMinimalWorkspaceText(workspacePath, path.basename(projectPath), cviDir, formatVersion));
    return { workspacePath, projectPath };
  }

  createProject(projectDirectory: string, projectName: string, targetType: string, cviDir: string | undefined, formatVersion: number): string {
    fs.mkdirSync(projectDirectory, { recursive: true });
    const projectPath = path.join(projectDirectory, `${projectName}.prj`);
    if (fs.existsSync(projectPath)) {
      throw new Error(`The CVI project already exists: ${projectPath}`);
    }
    writeText(projectPath, this.createMinimalProjectText(projectPath, projectName, targetType, cviDir, formatVersion));
    return projectPath;
  }

  private findFolderIdByPath(foldersSection: IniSection, folderPath: string): number | undefined {
    const norm = normalizeLogicalFolder(folderPath).toLowerCase();
    for (const { key, value } of foldersSection.entries()) {
      const match = key.match(/^Folder (\d+)$/i);
      if (match) {
        const pathValue = normalizeLogicalFolder(unquote(value) ?? '').toLowerCase();
        if (pathValue === norm) {
          return Number(match[1]);
        }
      }
    }
    return undefined;
  }

  private ensureProjectFolder(document: IniDocument, folder: string): number {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      throw new Error('A non-empty CVI folder name is required.');
    }
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existingId = this.findFolderIdByPath(foldersSection, normalized);
    if (existingId !== undefined) {
      return existingId;
    }

    let parentId: number | undefined;
    if (normalized.includes('/')) {
      const parentPath = normalized.slice(0, normalized.lastIndexOf('/'));
      parentId = this.ensureProjectFolder(document, parentPath);
    }

    const existingIds = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ key }) => Number(key.match(/\d+/)?.[0] ?? '0'));
    const nextId = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 0;

    const basename = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    foldersSection.set(`Folder ${nextId}`, quote(normalized));
    foldersSection.set(`FolderEx ${nextId}`, quote(basename));
    if (parentId !== undefined) {
      foldersSection.set(`FolderEx ${nextId} Parent`, String(parentId));
    }

    const lower = normalized.toLowerCase();
    if (lower === 'source files') foldersSection.deleteMatching(/^Source Files Folder Not Added Yet$/i);
    if (lower === 'include files') foldersSection.deleteMatching(/^Include Files Folder Not Added Yet$/i);
    if (lower === 'user interface files') foldersSection.deleteMatching(/^User Interface Files Folder Not Added Yet$/i);
    if (lower === 'library files') foldersSection.deleteMatching(/^Library Files Folder Not Added Yet$/i);
    if (lower === 'instrument files') foldersSection.deleteMatching(/^Instrument Files Folder Not Added Yet$/i);

    return nextId;
  }

  private setFileFolder(fileSection: IniSection, document: IniDocument, folderPath: string | undefined): void {
    const normalized = folderPath ? normalizeLogicalFolder(folderPath) : '';
    if (normalized && normalized.toLowerCase() !== 'not in a folder') {
      const folderId = this.ensureProjectFolder(document, normalized);
      fileSection.set('Folder', quote(normalized));
      fileSection.set('Folder Id', String(folderId));
    } else {
      fileSection.set('Folder', quote('Not In A Folder'));
      fileSection.delete('Folder Id');
    }
  }

  private requireProjectFileSection(projectPath: string, sectionName: string): { document: IniDocument; section: IniSection } {
    const document = IniDocument.parse(readText(projectPath));
    const section = document.getSection(sectionName);
    if (!section || !/^File \d{4}$/i.test(section.name)) {
      throw new Error(`CVI project file entry not found: ${sectionName}`);
    }
    return { document, section };
  }

  private createMinimalWorkspaceText(workspacePath: string, projectFileName: string, cviDir: string | undefined, version: number): string {
    const document = new IniDocument();
    const header = new IniSection('Workspace Header', []);
    header.set('Version', String(version));
    setPossiblyLongValue(header, 'Pathname', workspacePath);
    if (cviDir) {
      setPossiblyLongValue(header, 'CVI Dir', cviDir);
    }
    header.set('Number of Projects', '1');
    header.set('Active Project', '1');
    header.set('Project 0001', quote(projectFileName));
    header.set('Save Changes Before Running', quote('Always'));
    header.set('Save Changes Before Compiling', quote('Always'));
    header.set('Sort Type', quote('File Name'));
    header.lines.push('');
    document.addSection(header);

    ensureWorkspaceProjectSections(document, 1, version);
    return document.toString();
  }

  private createMinimalProjectText(projectPath: string, projectName: string, targetType: string, cviDir: string | undefined, version: number): string {
    const document = new IniDocument();
    const header = new IniSection('Project Header', []);
    header.set('Version', String(version));
    setPossiblyLongValue(header, 'Pathname', projectPath);
    if (cviDir) {
      setPossiblyLongValue(header, 'CVI Dir', cviDir);
    }
    header.set('Number of Files', '0');
    header.set('Target Type', quote(targetType));
    header.set('Flags', targetType === 'Executable' ? '2064' : '0');
    header.set('Copied From Locked InstrDrv Directory', 'False');
    header.set('Copied from VXIPNP Directory', 'False');
    header.set('Locked InstrDrv Name', quote(''));
    header.set("Don't Display Deploy InstrDrv Dialog", 'False');
    header.lines.push('');
    document.addSection(header);

    const folders = new IniSection('Folders', []);
    folders.set('Instrument Files Folder Not Added Yet', 'True');
    folders.set('Library Files Folder Not Added Yet', 'True');
    folders.lines.push('');
    document.addSection(folders);

    const custom = new IniSection('Custom Build Configs', []);
    custom.set('Num Custom Build Configs', '0');
    custom.lines.push('');
    document.addSection(custom);

    for (const mode of ['Debug', 'Release', 'Debug64', 'Release64']) {
      const config = new IniSection(`Default Build Config ${mode}`, []);
      config.set('Config Name', quote(mode));
      config.set('Is 64-Bit', mode.endsWith('64') ? 'True' : 'False');
      config.set('Is Release', mode.startsWith('Release') ? 'True' : 'False');
      config.set('Default Calling Convention', quote('cdecl'));
      config.set('Require Prototypes', 'True');
      config.set('Require Return Values', 'True');
      config.set('Enable C99 Extensions', 'True');
      config.set('Stack Size', '250000');
      config.set('Runtime Support', quote('Full Runtime Support'));
      config.set('Runtime Binding', quote('Shared'));
      config.lines.push('');
      document.addSection(config);
    }

    const createExecutable = new IniSection('Create Executable', []);
    const extension = targetType === 'Dynamic Link Library' ? '.dll' : targetType === 'Static Library' ? '.lib' : '.exe';
    for (const mode of ['Debug', 'Release', 'Debug64', 'Release64']) {
      createExecutable.set(`Executable File_${mode} Is Rel`, 'True');
      createExecutable.set(`Executable File_${mode} Rel To`, quote('Project'));
      createExecutable.set(`Executable File_${mode} Rel Path`, quote(`${projectName}${extension}`));
      setPossiblyLongValue(createExecutable, `Executable File_${mode}`, path.join(path.dirname(projectPath), `${projectName}${extension}`));
    }
    createExecutable.set('Runtime Support', quote('Full Runtime Support'));
    createExecutable.lines.push('');
    document.addSection(createExecutable);

    for (const name of ['Compiler Options', 'Run Options', 'Compiler Defines', 'External Compiler Support', 'ActiveX Server Options', 'Signing Info', 'Manifest Info', 'tpcSection']) {
      document.addSection(new IniSection(name, ['']));
    }
    return document.toString();
  }
}
