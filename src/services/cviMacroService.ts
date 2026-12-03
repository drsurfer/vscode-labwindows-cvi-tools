import * as path from 'path';
import { CviNativeTargetSettings } from '../model/cviTargetSettings';

/**
 * Represents the complete set of LabWindows/CVI environment variables injected
 * into custom, pre-build, and post-build action scripts (`%CVI...%`).
 */
export interface CviMacroContext {
  cviDir: string;
  projectDir: string;
  projectName: string;
  projectPath: string;
  targetDir: string;
  targetName: string;
  targetPath: string;
  buildConfig: string;
  buildEngine?: 'NINJA' | 'LEGACY';
  vxiPnpDir?: string;
  iviDir?: string;
  winDir?: string;
  sysDir?: string;
  pubDocsDir?: string;
  sharedDir?: string;
  targetFileVer?: string;
  targetProdVer?: string;
}

/**
 * High-level inputs required by build engines to construct a consistent
 * {@link CviMacroContext} from parsed project/target metadata.
 */
export interface ProjectMacroContextOptions {
  cviDir: string;
  projectPath: string;
  targetPath: string;
  buildConfig: string;
  buildEngine?: 'NINJA' | 'LEGACY';
  is64Bit?: boolean;
  targetSettings?: Pick<CviNativeTargetSettings, 'versionInfo'>;
}

/** Normalizes POSIX forward slashes into Windows backslashes expected by `cmd.exe` build steps. */
function toWinPath(p: string): string {
  return p.replace(/\//g, '\\');
}

/**
 * Ensures a project or target filename preserves its extension (e.g. `.prj`, `.exe`, `.dll`, `.lib`),
 * matching NI LabWindows/CVI's native `@set CVIPROJNAME` and `@set CVITARGETNAME` semantics.
 */
export function ensureFilenameWithExtension(
  rawName: string | undefined,
  fullPath: string,
  fallbackExtension = ''
): string {
  const normFullPath = toWinPath(fullPath);
  const fullBasename = path.win32.basename(normFullPath);
  const expectedExt = path.win32.extname(fullBasename) || fallbackExtension;
  const candidate = rawName?.trim() || fullBasename;
  if (!expectedExt) {
    return candidate;
  }
  if (candidate.toLowerCase().endsWith(expectedExt.toLowerCase())) {
    return candidate;
  }
  return path.win32.extname(candidate) ? candidate : `${candidate}${expectedExt}`;
}

/**
 * Resolves all default paths and normalized macro values (including full extensions on
 * `projectName` and `targetName`) to form a complete {@link CviMacroContext}.
 */
export function getDefaultMacroContext(partial: {
  cviDir: string;
  projectPath: string;
  targetPath: string;
  buildConfig: string;
  buildEngine?: 'NINJA' | 'LEGACY';
  is64Bit?: boolean;
  projectDir?: string;
  projectName?: string;
  targetDir?: string;
  targetName?: string;
  vxiPnpDir?: string;
  iviDir?: string;
  winDir?: string;
  sysDir?: string;
  pubDocsDir?: string;
  sharedDir?: string;
  targetFileVer?: string;
  targetProdVer?: string;
}): CviMacroContext {
  const normProjectPath = toWinPath(partial.projectPath);
  const normTargetPath = toWinPath(partial.targetPath);
  const projectDir = partial.projectDir ? toWinPath(partial.projectDir) : path.win32.dirname(normProjectPath);
  const projectName = ensureFilenameWithExtension(partial.projectName, normProjectPath, '.prj');
  const targetDir = partial.targetDir ? toWinPath(partial.targetDir) : path.win32.dirname(normTargetPath);
  const targetName = ensureFilenameWithExtension(partial.targetName, normTargetPath);

  const winDir = toWinPath(partial.winDir || process.env.SystemRoot || process.env.windir || 'C:\\Windows');
  const sysDir = toWinPath(partial.sysDir || path.win32.join(winDir, 'System32'));
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const publicDir = process.env.PUBLIC || 'C:\\Users\\Public';

  const defaultVxiPnp = partial.is64Bit
    ? path.win32.join(programFiles, 'IVI Foundation', 'VISA', 'win64')
    : path.win32.join(programFilesX86, 'IVI Foundation', 'VISA', 'WinNT');
  const vxiPnpDir = toWinPath(
    partial.vxiPnpDir
    || (partial.is64Bit ? process.env.VXIPNPPATH64 : undefined)
    || process.env.VXIPNPPATH
    || defaultVxiPnp
  );
  const iviDir = toWinPath(partial.iviDir || process.env.IviPath || path.win32.join(programFiles, 'IVI Foundation', 'IVI'));
  const pubDocsDir = toWinPath(partial.pubDocsDir || path.win32.join(publicDir, 'Documents', 'National Instruments', 'CVI'));
  const sharedDir = toWinPath(partial.sharedDir || path.win32.join(programFilesX86, 'National Instruments', 'Shared', 'CVI'));

  return {
    cviDir: toWinPath(partial.cviDir),
    projectDir,
    projectName,
    projectPath: normProjectPath,
    targetDir,
    targetName,
    targetPath: normTargetPath,
    buildConfig: partial.buildConfig,
    buildEngine: partial.buildEngine || 'NINJA',
    vxiPnpDir,
    iviDir,
    winDir,
    sysDir,
    pubDocsDir,
    sharedDir,
    targetFileVer: partial.targetFileVer || '1.0.0.0',
    targetProdVer: partial.targetProdVer || '1.0.0.0'
  };
}

/**
 * Centralized factory used by the build engines to derive a {@link CviMacroContext}
 * directly from parsed project/target version info and configuration flags.
 */
export function createProjectMacroContext(options: ProjectMacroContextOptions): CviMacroContext {
  const versionInfo = options.targetSettings?.versionInfo;
  return getDefaultMacroContext({
    cviDir: options.cviDir,
    projectPath: options.projectPath,
    targetPath: options.targetPath,
    buildConfig: options.buildConfig,
    buildEngine: options.buildEngine,
    is64Bit: options.is64Bit,
    targetFileVer: versionInfo?.fileVersion || versionInfo?.numericFileVersion?.replace(/,/g, '.'),
    targetProdVer: versionInfo?.productVersion || versionInfo?.numericProductVersion?.replace(/,/g, '.')
  });
}

/**
 * Builds the complete environment variable map to inject into the execution process
 * so that `cmd.exe` and any nested scripts natively expand `%CVI...%` variables.
 */
export function buildCviProcessEnv(context: CviMacroContext): Record<string, string> {
  return {
    CVIDIR: context.cviDir,
    CVIPROJDIR: context.projectDir,
    CVIPROJNAME: ensureFilenameWithExtension(context.projectName, context.projectPath, '.prj'),
    CVIPROJPATH: context.projectPath,
    CVITARGETDIR: context.targetDir,
    CVITARGETNAME: ensureFilenameWithExtension(context.targetName, context.targetPath),
    CVITARGETPATH: context.targetPath,
    CVIBUILDCONFIG: context.buildConfig,
    CVIBUILDENGINE: context.buildEngine || 'NINJA',
    CVIVXIPNPDIR: context.vxiPnpDir || '',
    CVIIVIDIR: context.iviDir || '',
    CVIWINDIR: context.winDir || '',
    CVISYSDIR: context.sysDir || '',
    CVIPUBDOCSDIR: context.pubDocsDir || '',
    CVISHAREDDIR: context.sharedDir || '',
    CVITARGETFILEVER: context.targetFileVer || '1.0.0.0',
    CVITARGETPRODVER: context.targetProdVer || '1.0.0.0'
  };
}
