import * as fs from 'fs';
import * as path from 'path';
import { CviBuildMode, CviInstallation } from '../model/types';
import { resolveBuildConfigFlags } from '../model/cviBuildOptionsModel';
import { CviParser } from '../model/cviParser';
import { resolveCviVersionProfile } from '../model/cviVersionProfile';
import { CviNinjaGenerator, resolveCviVersionMacro } from '../services/cviNinjaGenerator';
import { resolveBundledToolchainBinary } from './cviInstallationDiscovery';

export interface SanitizedToolchainInfo {
  buildEngine: 'ninja' | 'legacy';
  configuration: string;
  customConfiguration?: string;
  is64Bit: boolean;
  isRelease: boolean;
  installation?: {
    label: string;
    version?: string;
    cviMacroVersion?: string;
    profileName: string;
    root: string;
    clangExe?: string;
    compileExe?: string;
    cvilinkExe?: string;
    rcExe?: string;
    sdkHeaderPath?: string;
  };
  bundledTools: {
    ninjaExe?: string;
    objcopyExe?: string;
    gdbExe?: string;
  };
  cli?: {
    command: string;
    compileExample: string;
    buildExample: string;
  };
  workspace?: {
    path?: string;
    projects: Array<{ name: string; path: string; targetType?: string }>;
    activeProject?: string;
  };
  project?: {
    name: string;
    path: string;
    targetType: string;
    targetPath?: string;
    defines: string[];
    predefinedMacros: string[];
    includePaths: string[];
    libraries: string[];
    sourceFilesCount: number;
  };
}

export interface BuildSanitizedToolchainParams {
  parser: CviParser;
  extensionRoot?: string;
  installation?: CviInstallation;
  buildEngine: 'ninja' | 'legacy';
  buildMode: CviBuildMode;
  customConfig?: string;
  workspacePath?: string;
  activeProjectPath?: string;
  workspaceProjects?: Array<{ name: string; absolutePath: string; targetType?: string; exists: boolean }>;
  projectPath?: string;
  ninjaExe?: string;
}

/**
 * Produces an explicitly allow-listed toolchain summary for AI assistants and CLI `--json` output.
 * Never exposes `process.env` or build-step credential/environment variables.
 */
export function buildSanitizedToolchainInfo(params: BuildSanitizedToolchainParams): SanitizedToolchainInfo {
  const {
    parser,
    extensionRoot,
    installation,
    buildEngine,
    buildMode,
    customConfig,
    workspacePath,
    activeProjectPath,
    workspaceProjects,
    projectPath,
    ninjaExe
  } = params;

  const targetPrjPath = projectPath ?? activeProjectPath;
  const trimmedCustom = customConfig?.trim() || undefined;
  const effectiveFlags = targetPrjPath && fs.existsSync(targetPrjPath)
    ? resolveBuildConfigFlags(targetPrjPath, buildMode, trimmedCustom)
    : {
        isDebug: buildMode === 'debug' || buildMode === 'debug64',
        is64: buildMode === 'debug64' || buildMode === 'release64'
      };
  const resolvedMode: CviBuildMode = effectiveFlags.is64
    ? (effectiveFlags.isDebug ? 'debug64' : 'release64')
    : (effectiveFlags.isDebug ? 'debug' : 'release');

  let parsedProject = undefined as ReturnType<CviParser['parseProject']> | undefined;
  if (targetPrjPath && fs.existsSync(targetPrjPath)) {
    try {
      parsedProject = parser.parseProject(targetPrjPath);
    } catch { /* ignored */ }
  }

  const versionProfile = resolveCviVersionProfile({
    installation,
    formatVersion: parsedProject?.formatVersion,
    cviDir: parsedProject?.cviDir
  }).profile;

  const resolvedNinjaExe = ninjaExe ?? (extensionRoot ? resolveBundledToolchainBinary(extensionRoot, 'ninja.exe') : undefined);
  const info: SanitizedToolchainInfo = {
    buildEngine,
    configuration: trimmedCustom ? `${trimmedCustom} (${resolvedMode})` : resolvedMode,
    customConfiguration: trimmedCustom,
    is64Bit: effectiveFlags.is64,
    isRelease: !effectiveFlags.isDebug,
    installation: installation
      ? {
          label: installation.label,
          version: installation.version,
          cviMacroVersion: resolveCviVersionMacro(installation, parsedProject?.formatVersion),
          profileName: versionProfile.displayName,
          root: installation.root,
          clangExe: installation.clangExe,
          compileExe: installation.compileExe,
          cvilinkExe: installation.cvilinkExe,
          rcExe: installation.rcExe,
          sdkHeaderPath: installation.sdkHeaderPath
        }
      : undefined,
    bundledTools: {
      ninjaExe: resolvedNinjaExe,
      objcopyExe: extensionRoot ? resolveBundledToolchainBinary(extensionRoot, 'objcopy.exe') : undefined,
      gdbExe: extensionRoot ? resolveBundledToolchainBinary(extensionRoot, 'gdb.exe') : undefined
    },
    cli: extensionRoot
      ? {
          command: 'cvi-build',
          compileExample: 'cvi-build compile <relative/file.c> --json',
          buildExample: 'cvi-build build --json'
        }
      : undefined
  };

  if (workspacePath || (workspaceProjects && workspaceProjects.length > 0)) {
    info.workspace = {
      path: workspacePath,
      activeProject: activeProjectPath,
      projects: (workspaceProjects ?? [])
        .filter((p) => p.exists)
        .map((p) => ({ name: p.name, path: p.absolutePath, targetType: p.targetType }))
    };
  }

  if (parsedProject && targetPrjPath && installation) {
    const configScope = trimmedCustom || resolvedMode;
    let buildOptions: ReturnType<CviParser['getNativeBuildOptions']> | undefined;
    try {
      buildOptions = parser.getNativeBuildOptions(targetPrjPath, workspacePath, configScope);
    } catch { /* fallback below when config section is absent */ }
    let targetSettings: ReturnType<CviParser['getNativeTargetSettings']> | undefined;
    try {
      targetSettings = parser.getNativeTargetSettings(targetPrjPath, configScope);
    } catch { /* ignored */ }
    const ninjaGen = new CviNinjaGenerator(parser);
    const projectRef = {
      index: 0,
      name: parsedProject.name,
      relativePath: path.basename(targetPrjPath),
      absolutePath: targetPrjPath,
      exists: true
    };
    const genOpts = {
      projectRef,
      project: parsedProject,
      installation,
      buildMode: resolvedMode,
      effectiveConfig: {
        mode: resolvedMode,
        customName: trimmedCustom,
        displayLabel: trimmedCustom || resolvedMode,
        is64Bit: effectiveFlags.is64,
        isRelease: !effectiveFlags.isDebug
      },
      outputDir: path.join(path.dirname(targetPrjPath), '.build', (trimmedCustom || resolvedMode).replace(/[^a-zA-Z0-9_\-]/g, '_')),
      finalTargetPath: parser.getTargetPath(targetPrjPath, configScope) || path.join(path.dirname(targetPrjPath), `${parsedProject.name}.exe`),
      compilerDefines: buildOptions?.compilerDefines ?? '',
      buildOptions,
      targetSettings
    };
    const predefinedMacros = ninjaGen.generatePredefinedMacros(genOpts);
    const fpInfo = ninjaGen.resolveFunctionPanels(genOpts);
    const includeSet = new Set<string>([
      path.dirname(targetPrjPath),
      ...(parsedProject.includePaths ?? []),
      ...fpInfo.includeDirs
    ]);
    const libSet = new Set<string>([
      ...parsedProject.files.filter((f) => !f.excluded && (f.type === 'Library' || f.type === 'Object')).map((f) => f.absolutePath),
      ...fpInfo.objectsAndLibs
    ]);

    info.project = {
      name: parsedProject.name,
      path: targetPrjPath,
      targetType: parsedProject.targetType,
      targetPath: genOpts.finalTargetPath,
      defines: (buildOptions?.compilerDefines ?? '')
        .split(/[;\r\n]+/)
        .map((d) => d.trim())
        .filter((d) => d.length > 0),
      predefinedMacros,
      includePaths: Array.from(includeSet),
      libraries: Array.from(libSet),
      sourceFilesCount: parsedProject.files.filter((f) => !f.excluded && f.type === 'CSource').length
    };
  }

  return info;
}
