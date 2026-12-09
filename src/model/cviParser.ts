import * as fs from 'fs';
import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import {
  CviBuildMode,
  CviProject,
  CviProjectFile,
  CviRunOptions,
  CviWorkspace,
  CviWorkspaceProjectRef
} from './types';
import { fromCviPath, normalizeRelativePath, quote, unquote } from '../utils/pathUtils';
import {
  readText,
  writeText,
  deletePossiblyLongValue,
  reconstructValue,
  setPossiblyLongValue,
  setPossiblyLongStringValue,
  reconstructActionValue,
  setPossiblyLongActionValue,
  configSuffix,
  getProjectModeSection,
  parseIncludePaths,
  resolveStoredPath,
  collectConfiguredRunValues,
  parseBoolean,
  resolveProjectFilePath,
  modeSuffix,
  replaceExtension,
  workspaceProjectSuffix,
  requiredWorkspaceProjectSectionNames,
  ensureWorkspaceProjectSections,
  defaultFolderForType,
  toCviRuntimeStoragePath
} from './cviIniUtils';
import {
  CviNativeTargetSettings,
  CviSigningSettings,
  CviVersionInfoSettings,
  expandCviVersionMacros,
  hasAnyVersionInfo,
  parseNativeTargetSettings,
  writeNativeTargetSettings
} from './cviTargetSettings';
import {
  CviBuildOptions,
  CviCustomBuildConfig,
  parseNativeBuildOptions,
  writeNativeBuildOptions,
  parseCustomBuildConfigs,
  addCustomBuildConfig,
  duplicateCustomBuildConfig,
  renameCustomBuildConfig,
  removeCustomBuildConfig
} from './cviBuildOptionsModel';
import {
  DebugLibrarySwitchResult,
  LibrarySyncResult,
  synchronizeProjectLibraries,
  setDebugLibraryExclusions
} from './cviLibrarySync';
import { CviFolderManager } from './cviFolderManager';

export {
  defaultFolderForType,
  expandCviVersionMacros,
  hasAnyVersionInfo,
  CviNativeTargetSettings,
  CviSigningSettings,
  CviVersionInfoSettings,
  CviBuildOptions,
  CviCustomBuildConfig,
  DebugLibrarySwitchResult,
  LibrarySyncResult
};

export class CviParser {
  private readonly folderManager = new CviFolderManager();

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

    const rawVersion = unquote(header.get('Version'));
    const formatVersion = rawVersion && /^\d+$/.test(rawVersion) ? Number(rawVersion) : undefined;

    return {
      path: workspacePath,
      name: path.basename(workspacePath, path.extname(workspacePath)),
      activeProjectIndex,
      projects,
      cviDir: reconstructValue(header, 'CVI Dir') ? fromCviPath(reconstructValue(header, 'CVI Dir')!) : undefined,
      formatVersion
    };
  }

  parseStandaloneProject(projectPath: string): CviWorkspace {
    let project: CviProject | undefined;
    try {
      if (fs.existsSync(projectPath)) {
        project = this.parseProject(projectPath);
      }
    } catch {
      project = undefined;
    }
    return {
      path: projectPath,
      name: path.basename(projectPath, path.extname(projectPath)),
      activeProjectIndex: 1,
      projects: [{
        index: 1,
        relativePath: path.basename(projectPath),
        absolutePath: projectPath,
        name: project?.name ?? path.basename(projectPath, path.extname(projectPath)),
        exists: fs.existsSync(projectPath)
      }],
      cviDir: project?.cviDir,
      formatVersion: project?.formatVersion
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

    const rawVersion = unquote(header.get('Version'));
    const formatVersion = rawVersion && /^\d+$/.test(rawVersion) ? Number(rawVersion) : undefined;

    return {
      path: projectPath,
      name: path.basename(projectPath, path.extname(projectPath)),
      targetType: unquote(header.get('Target Type')) ?? 'Unknown',
      cviDir: reconstructValue(header, 'CVI Dir') ? fromCviPath(reconstructValue(header, 'CVI Dir')!) : undefined,
      formatVersion,
      folders,
      files,
      includePaths
    };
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

  expandVersionMacros(
    projectPath: string,
    mode: CviBuildMode | string,
    text: string,
    macroOverrides?: { cviVer?: string; companyName?: string }
  ): string {
    const document = IniDocument.parse(readText(projectPath));
    const config = getProjectModeSection(document, mode);
    const createExec = document.getSection('Create Executable');
    const header = document.getSection('Project Header');
    const versionNum = unquote(header?.get('Version')) ?? '2000';
    const parsedVersionNum = parseInt(versionNum, 10);
    const cviYear = !Number.isNaN(parsedVersionNum) && parsedVersionNum >= 1300
      ? String(2000 + Math.floor(parsedVersionNum / 100))
      : '2020';
    const fallbackCviVer = versionNum === '2000'
      ? '20.0.0.0'
      : `${Math.floor(parseInt(versionNum, 10) / 100)}.${Math.floor((parseInt(versionNum, 10) % 100) / 10)}.${parseInt(versionNum, 10) % 10}.0`;
    const cviVer = macroOverrides?.cviVer || fallbackCviVer;
    const outputKey = `Executable File_${configSuffix(mode)}`;
    const outputPath = resolveStoredPath(createExec ?? new IniSection('Create Executable', []), outputKey);
    const applicationTitle = unquote(config.get('Application Title')) ?? '';
    const numericFileVersion = unquote(config.get('Numeric File Version')) ?? '1,0,0,0';
    const numericProductVersion = unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0';
    const companyName = macroOverrides?.companyName ?? unquote(config.get('Company Name')) ?? '';

    const is64Bit = parseBoolean(config.get('Is 64-Bit'), String(mode).toLowerCase().endsWith('64'));
    const isRelease = parseBoolean(config.get('Is Release'), String(mode).toLowerCase().startsWith('release'));

    return expandCviVersionMacros(text, {
      mode,
      outputPath,
      applicationTitle,
      numericFileVersion,
      numericProductVersion,
      companyName,
      configName: unquote(config.get('Config Name')) ?? configSuffix(mode),
      is64Bit,
      isRelease,
      cviYear,
      cviVer
    });
  }

  /**
   * Reads per-configuration run/debug options from `.cws` (`[Default Build Config xxxx <mode>]`
   * for standard modes or `[Custom Build Config xxxx <name>]` for custom configurations),
   * falling back to legacy shared `.cws` sections only when per-config keys are absent.
   */
  getWorkspaceRunOptions(workspacePath: string, projectIndex: number, mode: CviBuildMode | string = 'debug'): CviRunOptions {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      return { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' };
    }
    const document = IniDocument.parse(readText(workspacePath));
    const suffix = String(projectIndex).padStart(4, '0');
    const cfgSuffix = modeSuffix(mode);
    const isStandard = cfgSuffix === 'Debug' || cfgSuffix === 'Release' || cfgSuffix === 'Debug64' || cfgSuffix === 'Release64';
    const expectedSectionName = isStandard
      ? `Default Build Config ${suffix} ${cfgSuffix}`
      : `Custom Build Config ${suffix} ${cfgSuffix}`;
    const modeSection = document.getSection(expectedSectionName)
      ?? document.sections.find((s) => s.name.toLowerCase() === expectedSectionName.toLowerCase());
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

  /**
   * Writes per-configuration run/debug options strictly to that configuration's `.cws` section
   * (`[Default Build Config xxxx <mode>]` or `[Custom Build Config xxxx <name>]`) without
   * polluting shared legacy `[Command Line Args]` / `[DLL Debugging Support]` sections.
   */
  setWorkspaceRunOptions(workspacePath: string, projectIndex: number, mode: CviBuildMode | string, options: CviRunOptions): void {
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

    const suffix = workspaceProjectSuffix(projectIndex);
    const cfgSuffix = modeSuffix(mode);
    const isStandard = cfgSuffix === 'Debug' || cfgSuffix === 'Release' || cfgSuffix === 'Debug64' || cfgSuffix === 'Release64';
    const expectedSectionName = isStandard
      ? `Default Build Config ${suffix} ${cfgSuffix}`
      : `Custom Build Config ${suffix} ${cfgSuffix}`;
    const existingSection = document.sections.find((s) => s.name.toLowerCase() === expectedSectionName.toLowerCase());
    const modeSection = existingSection ?? document.ensureSection(expectedSectionName);
    setPossiblyLongStringValue(modeSection, 'Command Line Args', options.arguments);
    setPossiblyLongStringValue(modeSection, 'Working Directory', options.workingDirectory);
    setPossiblyLongStringValue(modeSection, 'Environment Options', options.environmentOptions);
    setPossiblyLongStringValue(modeSection, 'External Process Path', options.externalProcessPath);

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

  normalizeWorkspaceStructure(workspacePath: string): { changed: boolean; changes: string[] } {
    return this.repairWorkspaceCompatibility(workspacePath);
  }

  /**
   * Reads pre-build, custom-build, and post-build actions for a standard or custom configuration.
   */
  getProjectBuildActions(projectPath: string, mode: CviBuildMode | string): { preBuildActions: string[]; customBuildActions: string[]; postBuildActions: string[]; nativeSectionsPresent: boolean } {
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

  /**
   * Writes pre-build, custom-build, and post-build actions for a standard or custom configuration.
   */
  setProjectBuildActions(projectPath: string, mode: CviBuildMode | string, actions: { preBuildActions: string[]; customBuildActions: string[]; postBuildActions: string[] }): void {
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

  /**
   * Reads native project build dependencies from `[Build Dependencies xxxx]` in a `.cws` workspace.
   * Returns 1-based project indices referenced by `Dependency 0001 = <idx>` (bounded by `Number of Dependencies`).
   */
  getWorkspaceBuildDependencies(workspacePath: string, projectIndex: number): number[] {
    if (path.extname(workspacePath).toLowerCase() !== '.cws' || projectIndex < 1) {
      return [];
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    const projectCount = Math.max(0, Number(header?.get('Number of Projects') ?? '0') || 0);
    const section = document.getSection(`Build Dependencies ${workspaceProjectSuffix(projectIndex)}`);
    if (!section) {
      return [];
    }
    return readBuildDependencyIndicesFromSection(section, projectIndex, projectCount);
  }

  /**
   * Writes native project build dependencies into `[Build Dependencies xxxx]` in a `.cws` workspace
   * (`Number of Dependencies = y` followed by `Dependency 0001 = <projectIndex>`).
   */
  setWorkspaceBuildDependencies(workspacePath: string, projectIndex: number, dependencyIndices: number[]): void {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      return;
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }
    const projectCount = Math.max(0, Number(header.get('Number of Projects') ?? '0') || 0);
    if (projectIndex < 1 || (projectCount > 0 && projectIndex > projectCount)) {
      throw new Error(`Invalid project index ${projectIndex}.`);
    }
    const version = Number(unquote(header.get('Version')) ?? header.get('Version') ?? '2000');
    ensureWorkspaceProjectSections(document, projectIndex, Number.isFinite(version) ? version : 2000);
    const suffix = workspaceProjectSuffix(projectIndex);
    let section = document.getSection(`Build Dependencies ${suffix}`);
    if (!section) {
      section = new IniSection(`Build Dependencies ${suffix}`, []);
      document.sections.push(section);
    }

    const validDeps: number[] = [];
    const seen = new Set<number>();
    for (const depIndex of dependencyIndices) {
      const n = Math.trunc(Number(depIndex));
      if (!Number.isFinite(n) || n < 1 || n === projectIndex) {
        continue;
      }
      if (projectCount > 0 && n > projectCount) {
        continue;
      }
      if (!seen.has(n)) {
        seen.add(n);
        validDeps.push(n);
      }
    }

    writeBuildDependencyIndicesToSection(section, validDeps);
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

    const existingMax = header.entries()
      .map(({ key }) => key.match(/^Project (\d{4})$/i)?.[1])
      .filter((v): v is string => !!v)
      .reduce((max, suffix) => Math.max(max, Number(suffix)), 0);
    const nextIndex = Math.max(Number(header.get('Number of Projects') ?? '0') || 0, existingMax) + 1;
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

    const count = getWorkspaceProjectCount(header);
    if (projectIndex < 1 || projectIndex > count) {
      return;
    }

    const oldToNew = new Map<number, number>();
    let nextIndex = 0;
    for (let index = 1; index <= count; index += 1) {
      if (index !== projectIndex) {
        nextIndex += 1;
        oldToNew.set(index, nextIndex);
      }
    }

    remapWorkspaceProjectIndices(document, header, count, oldToNew, nextIndex);
    writeText(workspacePath, document.toString());
  }

  moveProjectBefore(workspacePath: string, sourceIndex: number, targetIndex?: number): boolean {
    if (path.extname(workspacePath).toLowerCase() !== '.cws') {
      throw new Error('Only .cws workspaces support reordering multiple projects.');
    }
    const document = IniDocument.parse(readText(workspacePath));
    const header = document.getSection('Workspace Header');
    if (!header) {
      throw new Error('Invalid CVI workspace: missing [Workspace Header].');
    }

    const count = getWorkspaceProjectCount(header);
    if (count < 2 || sourceIndex < 1 || sourceIndex > count) {
      return false;
    }
    if (targetIndex !== undefined && (targetIndex < 1 || targetIndex > count || targetIndex === sourceIndex)) {
      return false;
    }

    const order = Array.from({ length: count }, (_, idx) => idx + 1).filter((idx) => idx !== sourceIndex);
    if (targetIndex === undefined) {
      order.push(sourceIndex);
    } else {
      const insertAt = order.indexOf(targetIndex);
      if (insertAt < 0) {
        return false;
      }
      order.splice(insertAt, 0, sourceIndex);
    }

    const unchanged = order.every((oldIdx, idx) => oldIdx === idx + 1);
    if (unchanged) {
      return false;
    }

    const oldToNew = new Map<number, number>();
    order.forEach((oldIdx, idx) => {
      oldToNew.set(oldIdx, idx + 1);
    });

    remapWorkspaceProjectIndices(document, header, count, oldToNew, count);
    writeText(workspacePath, document.toString());
    return true;
  }

  createWorkspaceAndProject(
    rootDirectory: string,
    workspaceName: string,
    projectName: string,
    targetType: string,
    cviDir: string | undefined,
    formatVersion: number
  ): { workspacePath: string; projectPath: string } {
    const workspacePath = path.join(rootDirectory, `${workspaceName}.cws`);
    const projectPath = path.join(rootDirectory, `${projectName}.prj`);
    if (fs.existsSync(projectPath) || fs.existsSync(workspacePath)) {
      throw new Error('Cannot create workspace or project: target files already exist.');
    }

    writeText(projectPath, this.createMinimalProjectText(projectPath, projectName, targetType, cviDir, formatVersion));
    writeText(workspacePath, this.createMinimalWorkspaceText(workspacePath, path.basename(projectPath), cviDir, formatVersion));
    return { workspacePath, projectPath };
  }

  createProject(projectDirectory: string, projectName: string, targetType: string, cviDir: string | undefined, formatVersion: number): string {
    const projectPath = path.join(projectDirectory, `${projectName}.prj`);
    if (fs.existsSync(projectPath)) {
      throw new Error('Cannot create project: target file already exists.');
    }
    writeText(projectPath, this.createMinimalProjectText(projectPath, projectName, targetType, cviDir, formatVersion));
    return projectPath;
  }

  // --- Target Settings Delegation ---
  getNativeTargetSettings(projectPath: string, mode: CviBuildMode | string): CviNativeTargetSettings {
    return parseNativeTargetSettings(projectPath, mode);
  }

  setNativeTargetSettings(
    projectPath: string,
    mode: CviBuildMode | string,
    settings: CviNativeTargetSettings,
    macroOverrides?: { cviVer?: string; companyName?: string }
  ): void {
    writeNativeTargetSettings(projectPath, mode, settings, macroOverrides);
  }

  // --- Build Options Delegation ---
  getNativeBuildOptions(projectPath: string, workspacePath: string | undefined, mode: CviBuildMode | string): CviBuildOptions {
    return parseNativeBuildOptions(projectPath, workspacePath, mode);
  }

  setNativeBuildOptions(projectPath: string, workspacePath: string | undefined, mode: CviBuildMode | string, options: CviBuildOptions): void {
    writeNativeBuildOptions(projectPath, workspacePath, mode, options);
  }

  getCustomConfigurations(projectPath: string, _workspacePath?: string): CviCustomBuildConfig[] {
    return parseCustomBuildConfigs(projectPath);
  }

  addCustomConfiguration(projectPath: string, name: string, baseConfigName?: string, is64Bit?: boolean, isRelease?: boolean, workspacePath?: string): void {
    addCustomBuildConfig(projectPath, name, baseConfigName, is64Bit, isRelease, workspacePath);
  }

  duplicateConfiguration(projectPath: string, sourceName: string, targetName: string, workspacePath?: string): void {
    duplicateCustomBuildConfig(projectPath, sourceName, targetName, workspacePath);
  }

  renameCustomConfiguration(projectPath: string, oldName: string, newName: string, workspacePath?: string): void {
    renameCustomBuildConfig(projectPath, oldName, newName, workspacePath);
  }

  removeCustomConfiguration(projectPath: string, configName: string, workspacePath?: string): void {
    removeCustomBuildConfig(projectPath, configName, workspacePath);
  }

  // --- Library Sync Delegation ---
  synchronizeProjectLibraries(projectPath: string, isDebug: boolean, is64: boolean): LibrarySyncResult {
    return synchronizeProjectLibraries(projectPath, isDebug, is64);
  }

  setDebugLibraryExclusions(projectPath: string, isDebug: boolean, is64 = false): DebugLibrarySwitchResult {
    return setDebugLibraryExclusions(projectPath, isDebug, is64);
  }

  // --- Folder & File Management Delegation ---
  addFilesToProject(projectPath: string, filePaths: string[], folderOverride?: string): number {
    return this.folderManager.addFilesToProject(projectPath, filePaths, folderOverride, (p) => this.parseProject(p));
  }

  removeFileFromProject(projectPath: string, sectionName: string): void {
    this.folderManager.removeFileFromProject(projectPath, sectionName);
  }

  setFileExcluded(projectPath: string, sectionName: string, excluded: boolean): void {
    this.folderManager.setFileExcluded(projectPath, sectionName, excluded);
  }

  setCompileIntoObjectFile(projectPath: string, sectionName: string, enabled: boolean): void {
    this.folderManager.setCompileIntoObjectFile(projectPath, sectionName, enabled);
  }

  replaceFileInProject(projectPath: string, sectionName: string, replacementPath: string): void {
    this.folderManager.replaceFileInProject(projectPath, sectionName, replacementPath);
  }

  addFolderToProject(projectPath: string, folder: string): void {
    this.folderManager.addFolderToProject(projectPath, folder);
  }

  renameFolderInProject(projectPath: string, oldFolder: string, newFolder: string): void {
    this.folderManager.renameFolderInProject(projectPath, oldFolder, newFolder);
  }

  removeFolderFromProject(projectPath: string, folder: string, removeFileReferences: boolean): void {
    this.folderManager.removeFolderFromProject(projectPath, folder, removeFileReferences);
  }

  moveFilesToFolderInProject(projectPath: string, sectionNames: string[], folder: string): number {
    return this.folderManager.moveFilesToFolderInProject(projectPath, sectionNames, folder);
  }

  moveFileBefore(projectPath: string, sectionName: string, targetSectionName?: string, targetFolder?: string): boolean {
    return this.folderManager.moveFileBefore(projectPath, sectionName, targetSectionName, targetFolder);
  }

  moveFileUp(projectPath: string, sectionName: string): boolean {
    return this.folderManager.moveFileUp(projectPath, sectionName);
  }

  moveFileDown(projectPath: string, sectionName: string): boolean {
    return this.folderManager.moveFileDown(projectPath, sectionName);
  }

  moveFolderBefore(projectPath: string, folder: string, targetFolder?: string): boolean {
    return this.folderManager.moveFolderBefore(projectPath, folder, targetFolder);
  }

  moveFolderUp(projectPath: string, folder: string): boolean {
    return this.folderManager.moveFolderUp(projectPath, folder);
  }

  moveFolderDown(projectPath: string, folder: string): boolean {
    return this.folderManager.moveFolderDown(projectPath, folder);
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

function readBuildDependencyIndicesFromSection(section: IniSection, ownerIndex: number, projectCount: number): number[] {
  const declaredCountRaw = section.get('Number of Dependencies');
  const declaredCount = declaredCountRaw !== undefined ? Number(unquote(declaredCountRaw) ?? declaredCountRaw) : undefined;
  const entries = section.entries()
    .map(({ key, value }) => {
      const match = key.match(/^Dependency\s*(\d{1,4})$/i);
      if (!match) {
        return undefined;
      }
      const order = Number(match[1]);
      const depIdx = Number(unquote(value) ?? value);
      return Number.isFinite(order) && Number.isFinite(depIdx) ? { order, depIdx: Math.trunc(depIdx) } : undefined;
    })
    .filter((entry): entry is { order: number; depIdx: number } => entry !== undefined)
    .sort((a, b) => a.order - b.order);

  const bounded = declaredCount !== undefined && Number.isFinite(declaredCount) && declaredCount >= 0
    ? entries.slice(0, declaredCount)
    : entries;

  const result: number[] = [];
  const seen = new Set<number>();
  for (const entry of bounded) {
    if (entry.depIdx < 1 || entry.depIdx === ownerIndex) {
      continue;
    }
    if (projectCount > 0 && entry.depIdx > projectCount) {
      continue;
    }
    if (!seen.has(entry.depIdx)) {
      seen.add(entry.depIdx);
      result.push(entry.depIdx);
    }
  }
  return result;
}

function writeBuildDependencyIndicesToSection(section: IniSection, dependencyIndices: number[]): void {
  section.deleteMatching(/^\s*Dependency\s*\d{1,4}\s*=/i);
  section.set('Number of Dependencies', String(dependencyIndices.length));
  dependencyIndices.forEach((depIdx, idx) => {
    section.set(`Dependency ${workspaceProjectSuffix(idx + 1)}`, String(depIdx));
  });
}

function getWorkspaceProjectCount(header: IniSection): number {
  const declared = Number(header.get('Number of Projects') ?? '0') || 0;
  const maxKey = header.entries()
    .map(({ key }) => key.match(/^Project (\d{4})$/i)?.[1])
    .filter((suffix): suffix is string => !!suffix)
    .reduce((max, suffix) => Math.max(max, Number(suffix)), 0);
  return Math.max(declared, maxKey);
}

function parseWorkspaceProjectSectionName(name: string): { prefix: string; index: number; suffix: string } | undefined {
  const fixedMatch = name.match(/^(Project Header|Build Dependencies|Build Options|Execution Target|SCC Options|DLL Debugging Support|Command Line Args)\s+(\d{4})$/i);
  if (fixedMatch) {
    return { prefix: fixedMatch[1], index: Number(fixedMatch[2]), suffix: '' };
  }
  const configMatch = name.match(/^(Default Build Config|Custom Build Config(?:\s+\d+)?)\s+(\d{4})(\s+.*)?$/i);
  if (configMatch) {
    return { prefix: configMatch[1], index: Number(configMatch[2]), suffix: configMatch[3] ?? '' };
  }
  return undefined;
}

function remapWorkspaceProjectIndices(
  document: IniDocument,
  header: IniSection,
  oldCount: number,
  oldToNew: Map<number, number>,
  nextCount: number
): void {
  const nonProjectLines: string[] = [];
  const projectLinesByOldIndex = new Map<number, string[]>();
  let firstProjectLinePos: number | undefined;

  for (const line of header.lines) {
    const match = line.match(/^\s*Project\s+(\d{4})((?:\s+.*?)?\s*=.*)$/i);
    if (match) {
      if (firstProjectLinePos === undefined) {
        firstProjectLinePos = nonProjectLines.length;
      }
      const oldIdx = Number(match[1]);
      const list = projectLinesByOldIndex.get(oldIdx) ?? [];
      list.push(match[2]);
      projectLinesByOldIndex.set(oldIdx, list);
    } else {
      nonProjectLines.push(line);
    }
  }

  const orderedPairs = Array.from(oldToNew.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([oldIdx, newIdx]) => ({ oldIdx, newIdx }));

  const rebuiltProjectLines: string[] = [];
  for (const { oldIdx, newIdx } of orderedPairs) {
    const suffix = workspaceProjectSuffix(newIdx);
    for (const rest of projectLinesByOldIndex.get(oldIdx) ?? []) {
      rebuiltProjectLines.push(`Project ${suffix}${rest}`);
    }
  }

  const insertPos = firstProjectLinePos ?? nonProjectLines.length;
  header.lines = [
    ...nonProjectLines.slice(0, insertPos),
    ...rebuiltProjectLines,
    ...nonProjectLines.slice(insertPos)
  ];
  header.set('Number of Projects', String(nextCount));

  const currentActive = Number(header.get('Active Project') ?? '1');
  const nextActive = nextCount === 0 ? 0 : (oldToNew.get(currentActive) ?? 1);
  header.set('Active Project', String(nextActive));

  const beforeSections: IniSection[] = [];
  const afterSections: IniSection[] = [];
  const sectionsByNewIndex = new Map<number, IniSection[]>();
  let seenProjectSection = false;

  for (const section of document.sections) {
    const parsed = parseWorkspaceProjectSectionName(section.name);
    if (!parsed) {
      if (seenProjectSection) {
        afterSections.push(section);
      } else {
        beforeSections.push(section);
      }
      continue;
    }

    seenProjectSection = true;
    const newIndex = oldToNew.get(parsed.index);
    if (!newIndex) {
      continue;
    }

    if (/^Build Dependencies$/i.test(parsed.prefix)) {
      const existingDeps = readBuildDependencyIndicesFromSection(section, parsed.index, oldCount);
      const remappedDeps = existingDeps
        .map((dep) => oldToNew.get(dep))
        .filter((dep): dep is number => dep !== undefined);
      if (remappedDeps.length !== existingDeps.length || remappedDeps.some((v, i) => v !== existingDeps[i])) {
        writeBuildDependencyIndicesToSection(section, remappedDeps);
      }
    }

    section.name = `${parsed.prefix} ${workspaceProjectSuffix(newIndex)}${parsed.suffix}`;
    const bucket = sectionsByNewIndex.get(newIndex) ?? [];
    bucket.push(section);
    sectionsByNewIndex.set(newIndex, bucket);
  }

  const reorderedProjectSections: IniSection[] = [];
  for (const { newIdx } of orderedPairs) {
    const bucket = sectionsByNewIndex.get(newIdx);
    if (bucket) {
      reorderedProjectSections.push(...bucket);
    }
  }

  document.sections.splice(
    0,
    document.sections.length,
    ...beforeSections,
    ...reorderedProjectSections,
    ...afterSections
  );
}
