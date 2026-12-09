import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviBuildMode } from './types';
import { quote, unquote, toCviPath } from '../utils/pathUtils';
import { CviWarningLevel, formatWarningIdList, parseWarningIdList } from './cviWarningCatalog';
import {
  readText,
  writeText,
  reconstructValue,
  setPossiblyLongStringValue,
  getProjectModeSection,
  resolveStoredPath,
  setProjectReferencedPath,
  configSuffix,
  parseBoolean,
  setBoolean,
  replaceExtension
} from './cviIniUtils';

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

function resolveCwsFile(projectPath: string, workspacePath?: string): string | undefined {
  if (workspacePath && fs.existsSync(workspacePath) && path.extname(workspacePath).toLowerCase() === '.cws') {
    return workspacePath;
  }
  const sibling = replaceExtension(projectPath, '.cws');
  return fs.existsSync(sibling) ? sibling : undefined;
}

function resolveCwsProjectSuffix(cwsDoc: IniDocument, workspaceFile: string, projectPath: string): string {
  const cwsHeader = cwsDoc.getSection('Workspace Header');
  const projectCount = Number(cwsHeader?.get('Number of Projects') ?? '1');
  let projectIndex = 1;
  const normPrj = path.normalize(projectPath).toLowerCase();
  for (let i = 1; i <= projectCount; i++) {
    const key = `Project ${String(i).padStart(4, '0')}`;
    const val = unquote(cwsHeader?.get(key));
    if (val) {
      const resolved = path.isAbsolute(val) ? val : path.resolve(path.dirname(workspaceFile), val);
      if (path.normalize(resolved).toLowerCase() === normPrj) {
        projectIndex = i;
        break;
      }
    }
  }
  return String(projectIndex).padStart(4, '0');
}

export function parseNativeBuildOptions(
  projectPath: string,
  workspacePath: string | undefined,
  mode: CviBuildMode | string
): CviBuildOptions {
  const document = IniDocument.parse(readText(projectPath));
  const config = getProjectModeSection(document, mode);

  let debuggingLevel = 'Standard';
  let profiling = 'Disabled';
  let uninitializedLocals = true;
  if (workspacePath && fs.existsSync(workspacePath) && path.extname(workspacePath).toLowerCase() === '.cws') {
    try {
      const cwsDoc = IniDocument.parse(readText(workspacePath));
      const suffix = resolveCwsProjectSuffix(cwsDoc, workspacePath, projectPath);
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
  const warningListStr = reconstructValue(config, `Warning List ${selectedLevel}`) ?? '';
  const errorListStr = reconstructValue(config, `Error List ${selectedLevel}`) ?? '';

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
  const topDefinesSection = document.getSection('Compiler Defines');
  const compilerDefines =
    reconstructValue(config, 'Compiler Defines') ??
    (topDefinesSection ? reconstructValue(topDefinesSection, 'Compiler Defines') : undefined) ??
    '';

  return {
    callingConvention: reconstructValue(config, 'Default Calling Convention') ?? 'cdecl',
    stackReserve: Number(config.get('Stack Reserve') ?? config.get('Stack Size') ?? '1048576'),
    stackCommit: Number(config.get('Stack Commit') ?? '4096'),
    imageBaseAddress: hexBaseAddr,
    optimizationLevel: reconstructValue(config, 'Optimization Level') ?? 'Optimize for speed (level 2)',
    profiling,
    debuggingLevel,
    detectUninitializedLocalsRuntime: uninitializedLocals,
    compilerDefines,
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

export function writeNativeBuildOptions(
  projectPath: string,
  workspacePath: string | undefined,
  mode: CviBuildMode | string,
  options: CviBuildOptions
): void {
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
  if (options.compilerDefines.trim() || reconstructValue(config, 'Compiler Defines') !== undefined) {
    setPossiblyLongStringValue(config, 'Compiler Defines', options.compilerDefines);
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
  if (warningListStr || reconstructValue(config, warningKey) !== undefined) {
    setPossiblyLongStringValue(config, warningKey, warningListStr);
  }
  if (errorListStr || reconstructValue(config, errorKey) !== undefined) {
    setPossiblyLongStringValue(config, errorKey, errorListStr);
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
      const suffix = resolveCwsProjectSuffix(cwsDoc, workspacePath, projectPath);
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

export function parseCustomBuildConfigs(projectPath: string): CviCustomBuildConfig[] {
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

export function addCustomBuildConfig(
  projectPath: string,
  name: string,
  baseConfigName?: string,
  is64Bit?: boolean,
  isRelease?: boolean,
  workspacePath?: string
): void {
  const document = IniDocument.parse(readText(projectPath));
  const cleanName = name.trim();
  if (!cleanName) {
    throw new Error('Configuration name cannot be empty.');
  }
  const existing = parseCustomBuildConfigs(projectPath);
  if (existing.some((c) => c.name.toLowerCase() === cleanName.toLowerCase()) || ['debug', 'release', 'debug64', 'release64'].includes(cleanName.toLowerCase())) {
    throw new Error(`A configuration named "${cleanName}" already exists.`);
  }

  const header = document.getSection('Project Header');
  const targetType = unquote(header?.get('Target Type')) ?? 'Executable';
  const ext = targetType === 'Dynamic Link Library' ? '.dll' : targetType === 'Static Library' ? '.lib' : '.exe';
  const baseName = path.basename(projectPath, path.extname(projectPath));
  const defaultOutputFileName = `${baseName}${ext}`;

  const matchedBaseCustom = baseConfigName
    ? existing.find((c) => c.name.toLowerCase() === baseConfigName.trim().toLowerCase())
    : undefined;
  const effective64 = is64Bit !== undefined
    ? is64Bit
    : (matchedBaseCustom ? matchedBaseCustom.is64Bit : (baseConfigName ? baseConfigName.toLowerCase().endsWith('64') : true));
  const effectiveRelease = isRelease !== undefined
    ? isRelease
    : (matchedBaseCustom ? matchedBaseCustom.isRelease : (baseConfigName ? baseConfigName.toLowerCase().includes('release') : false));
  const standardMode = standardModeFromFlags(effective64, effectiveRelease);
  const effectiveBaseName = baseConfigName?.trim() || standardMode;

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

  let baseSection: IniSection | undefined;
  try {
    baseSection = getProjectModeSection(document, effectiveBaseName, false);
  } catch {
    try {
      baseSection = getProjectModeSection(document, standardMode, false);
    } catch {
      baseSection = undefined;
    }
  }

  if (baseSection) {
    for (const entry of baseSection.entries()) {
      newSection.set(entry.key, entry.value);
    }
  } else {
    // Fallback compiler and linker settings only if the .prj lacks the corresponding standard config section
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

  // Copy per-config build actions from the matching base/standard configuration
  const baseActionsSuffix = configSuffix(effectiveBaseName);
  for (const kind of ['Custom Build Actions', 'Pre-build Actions', 'Post-build Actions']) {
    const srcActions = document.getSection(`${baseActionsSuffix} ${kind}`)
      ?? document.getSection(`${configSuffix(standardMode)} ${kind}`);
    if (srcActions) {
      const targetSecName = `${cleanName} ${kind}`;
      if (!document.getSection(targetSecName)) {
        const cloned = document.ensureSection(targetSecName, 'Signing Info');
        for (const entry of srcActions.entries()) {
          cloned.set(entry.key, entry.value);
        }
        if (!cloned.lines.some((line) => line.trim() === '')) {
          cloned.lines.push('');
        }
      }
    }
  }

  // Set or replicate executable file entries in [Create Executable]
  const createExec = document.getSection('Create Executable');
  if (createExec) {
    let copiedAny = false;
    const baseKey = `Executable File_${configSuffix(effectiveBaseName)}`;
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
    if (!copiedAny) {
      createExec.set(`Executable File_${cleanName} Is Rel`, 'True');
      createExec.set(`Executable File_${cleanName} Rel To`, quote('Project'));
      createExec.set(`Executable File_${cleanName} Rel Path`, quote(defaultOutputFileName));
      createExec.set(`Executable File_${cleanName}`, quote(toCviPath(path.join(path.dirname(projectPath), defaultOutputFileName))));
    }
  }

  writeText(projectPath, document.toString());

  // Update active workspace .cws file if present, copying settings from the matching standard/base config
  const cwsFile = resolveCwsFile(projectPath, workspacePath);
  if (cwsFile) {
    try {
      const cwsDoc = IniDocument.parse(readText(cwsFile));
      const projSuffix = resolveCwsProjectSuffix(cwsDoc, cwsFile, projectPath);
      const cwsSectionName = `Custom Build Config ${projSuffix} ${cleanName}`;
      if (!cwsDoc.getSection(cwsSectionName)) {
        const cwsSection = new IniSection(cwsSectionName, []);
        const baseCwsSuffix = configSuffix(effectiveBaseName);
        const stdCwsSuffix = configSuffix(standardMode);
        const srcCwsSection =
          cwsDoc.getSection(`Default Build Config ${projSuffix} ${baseCwsSuffix}`) ??
          cwsDoc.getSection(`Custom Build Config ${projSuffix} ${baseCwsSuffix}`) ??
          cwsDoc.getSection(`Default Build Config ${projSuffix} ${stdCwsSuffix}`);

        if (srcCwsSection) {
          for (const entry of srcCwsSection.entries()) {
            cwsSection.set(entry.key, entry.value);
          }
          if (!cwsSection.lines.some((line) => line.trim() === '')) {
            cwsSection.lines.push('');
          }
        } else {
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
        }

        const depIdx = cwsDoc.sections.findIndex((s) => s.name.toLowerCase().startsWith(`build dependencies ${projSuffix}`));
        const fallbackDepIdx = depIdx >= 0 ? depIdx : cwsDoc.sections.findIndex((s) => s.name.startsWith('Build Dependencies'));
        if (fallbackDepIdx >= 0) {
          cwsDoc.sections.splice(fallbackDepIdx, 0, cwsSection);
        } else {
          cwsDoc.sections.push(cwsSection);
        }
        writeText(cwsFile, cwsDoc.toString());
      }
    } catch {
      // Ignore workspace update error
    }
  }
}

export function duplicateCustomBuildConfig(projectPath: string, sourceName: string, targetName: string, workspacePath?: string): void {
  const existing = parseCustomBuildConfigs(projectPath);
  const sourceCustom = existing.find((c) => c.name.toLowerCase() === sourceName.trim().toLowerCase());
  const is64 = sourceCustom ? sourceCustom.is64Bit : sourceName.toLowerCase().endsWith('64');
  const isRel = sourceCustom ? sourceCustom.isRelease : sourceName.toLowerCase().includes('release');
  addCustomBuildConfig(projectPath, targetName, sourceName, is64, isRel, workspacePath);
}

export function renameCustomBuildConfig(projectPath: string, oldName: string, newName: string, workspacePath?: string): void {
  const document = IniDocument.parse(readText(projectPath));
  const cleanOld = oldName.trim();
  const cleanNew = newName.trim();
  if (!cleanNew) {
    throw new Error('Configuration name cannot be empty.');
  }
  const existing = parseCustomBuildConfigs(projectPath);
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

  for (const kind of ['Custom Build Actions', 'Pre-build Actions', 'Post-build Actions']) {
    const actionSec = document.getSection(`${cleanOld} ${kind}`);
    if (actionSec) {
      actionSec.name = `${cleanNew} ${kind}`;
    }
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
  const cwsFile = resolveCwsFile(projectPath, workspacePath);
  if (cwsFile) {
    try {
      const cwsDoc = IniDocument.parse(readText(cwsFile));
      const projSuffix = resolveCwsProjectSuffix(cwsDoc, cwsFile, projectPath);
      for (const s of cwsDoc.sections) {
        if (s.name.toLowerCase() === `custom build config ${projSuffix} ${cleanOld.toLowerCase()}`) {
          s.name = `Custom Build Config ${projSuffix} ${cleanNew}`;
        }
      }
      writeText(cwsFile, cwsDoc.toString());
    } catch {}
  }
}

export function removeCustomBuildConfig(projectPath: string, configName: string, workspacePath?: string): void {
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
    } else if (
      section.name.toLowerCase() === `${target} pre-build actions` ||
      section.name.toLowerCase() === `${target} custom build actions` ||
      section.name.toLowerCase() === `${target} post-build actions`
    ) {
      continue;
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
  const cwsFile = resolveCwsFile(projectPath, workspacePath);
  if (cwsFile) {
    try {
      const cwsDoc = IniDocument.parse(readText(cwsFile));
      const projSuffix = resolveCwsProjectSuffix(cwsDoc, cwsFile, projectPath);
      for (const s of [...cwsDoc.sections]) {
        if (s.name.toLowerCase() === `custom build config ${projSuffix} ${target}`) {
          cwsDoc.removeSection(s.name);
        }
      }
      writeText(cwsFile, cwsDoc.toString());
    } catch {}
  }
}

/**
 * Resolved build configuration descriptor for a primary or dependency CVI project.
 */
export interface EffectiveDependencyBuildConfig {
  mode: CviBuildMode;
  customName?: string;
  isCustom: boolean;
  is64Bit: boolean;
  isRelease: boolean;
  isFallbackStandard: boolean;
}

/**
 * Converts bitness and Debug/Release booleans into the corresponding standard `CviBuildMode`.
 */
export function standardModeFromFlags(is64Bit: boolean, isRelease: boolean): CviBuildMode {
  if (is64Bit) {
    return isRelease ? 'release64' : 'debug64';
  }
  return isRelease ? 'release' : 'debug';
}

/**
 * Resolves `{ isDebug, is64 }` from a base build mode and optional custom CVI configuration name.
 */
export function resolveBuildConfigFlags(
  projectPath: string,
  mode: string,
  customConfig?: string
): { isDebug: boolean; is64: boolean } {
  let isDebug = mode === 'debug' || mode === 'debug64';
  let is64 = mode === 'debug64' || mode === 'release64';
  const trimmedCustom = customConfig?.trim();
  if (trimmedCustom) {
    const customConfigs = parseCustomBuildConfigs(projectPath);
    const match = customConfigs.find((c) => c.name.toLowerCase() === trimmedCustom.toLowerCase());
    if (match) {
      isDebug = !match.isRelease;
      is64 = Boolean(match.is64Bit);
    }
  }
  return { isDebug, is64 };
}

/**
 * Resolves the effective build configuration for a project in a dependency chain:
 * - Primary project uses the requested/active custom or standard configuration directly.
 * - Dependency projects built under an active custom configuration search their own `.prj` for
 *   a custom configuration matching the same name (case-insensitive), bitness (`is64Bit`), and
 *   release mode (`isRelease`). If none matches, they fall back to the standard configuration
 *   with the same bitness and Debug/Release mode.
 */
export function resolveDependencyBuildConfiguration(params: {
  projectPath: string;
  isPrimaryProject: boolean;
  baseMode: CviBuildMode;
  customConfig?: string;
  is64Bit?: boolean;
  isRelease?: boolean;
  customConfigsOverride?: CviCustomBuildConfig[];
}): EffectiveDependencyBuildConfig {
  const is64Bit = params.is64Bit ?? params.baseMode.toLowerCase().endsWith('64');
  const isRelease = params.isRelease ?? params.baseMode.toLowerCase().startsWith('release');
  const standardMode = standardModeFromFlags(is64Bit, isRelease);
  const trimmedCustom = params.customConfig?.trim() ?? '';

  if (!trimmedCustom) {
    return {
      mode: standardMode,
      isCustom: false,
      is64Bit,
      isRelease,
      isFallbackStandard: false
    };
  }

  if (params.isPrimaryProject) {
    return {
      mode: standardMode,
      customName: trimmedCustom,
      isCustom: true,
      is64Bit,
      isRelease,
      isFallbackStandard: false
    };
  }

  try {
    const customs = params.customConfigsOverride ?? parseCustomBuildConfigs(params.projectPath);
    const matching = customs.find(
      (c) =>
        c.name.toLowerCase() === trimmedCustom.toLowerCase() &&
        Boolean(c.is64Bit) === is64Bit &&
        Boolean(c.isRelease) === isRelease
    );
    if (matching) {
      return {
        mode: standardMode,
        customName: matching.name,
        isCustom: true,
        is64Bit,
        isRelease,
        isFallbackStandard: false
      };
    }
  } catch {
    // Fall back to standard matching configuration if dependency .prj cannot be inspected.
  }

  return {
    mode: standardMode,
    isCustom: false,
    is64Bit,
    isRelease,
    isFallbackStandard: true
  };
}
