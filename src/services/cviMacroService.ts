import * as path from 'path';

export interface CviMacroContext {
  cviDir: string;
  projectDir: string;
  projectName: string;
  projectPath: string;
  targetDir: string;
  targetName: string;
  targetPath: string;
  buildConfig: string;
  vxiPnpDir?: string;
  iviDir?: string;
  winDir?: string;
  sysDir?: string;
  pubDocsDir?: string;
  sharedDir?: string;
  targetFileVer?: string;
  targetProdVer?: string;
}

function toWinPath(p: string): string {
  return p.replace(/\//g, '\\');
}

export function getDefaultMacroContext(partial: {
  cviDir: string;
  projectPath: string;
  targetPath: string;
  buildConfig: string;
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
  const projectName = partial.projectName || path.win32.basename(normProjectPath, path.win32.extname(normProjectPath));
  const targetDir = partial.targetDir ? toWinPath(partial.targetDir) : path.win32.dirname(normTargetPath);
  const targetName = partial.targetName || path.win32.basename(normTargetPath, path.win32.extname(normTargetPath));

  const winDir = toWinPath(partial.winDir || process.env.SystemRoot || process.env.windir || 'C:\\Windows');
  const sysDir = toWinPath(partial.sysDir || path.win32.join(winDir, 'System32'));
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const publicDir = process.env.PUBLIC || 'C:\\Users\\Public';

  const vxiPnpDir = toWinPath(partial.vxiPnpDir || process.env.VXIPNPPATH || path.win32.join(programFilesX86, 'IVI Foundation', 'VISA', 'WinNT'));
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

export function expandCviMacros(command: string, context: CviMacroContext): string {
  if (!command || !command.includes('%')) {
    return command;
  }

  // Definition of the 16 exact CVI special variables, sorted by length descending to prevent prefix collisions
  const macroMap: Array<[string, string]> = [
    ['%CVITARGETFILEVER%', context.targetFileVer || '1.0.0.0'],
    ['%CVITARGETPRODVER%', context.targetProdVer || '1.0.0.0'],
    ['%CVIBUILDCONFIG%', context.buildConfig],
    ['%CVITARGETPATH%', context.targetPath],
    ['%CVITARGETNAME%', context.targetName],
    ['%CVITARGETDIR%', context.targetDir],
    ['%CVIPUBDOCSDIR%', context.pubDocsDir || ''],
    ['%CVISHAREDDIR%', context.sharedDir || ''],
    ['%CVIVXIPNPDIR%', context.vxiPnpDir || ''],
    ['%CVIPROJPATH%', context.projectPath],
    ['%CVIPROJNAME%', context.projectName],
    ['%CVIPROJDIR%', context.projectDir],
    ['%CVIIVIDIR%', context.iviDir || ''],
    ['%CVIWINDIR%', context.winDir || ''],
    ['%CVISYSDIR%', context.sysDir || ''],
    ['%CVIDIR%', context.cviDir]
  ];

  let result = command;
  for (const [macro, value] of macroMap) {
    const escaped = macro.replace(/%/g, '\\%');
    result = result.replace(new RegExp(escaped, 'gi'), value);
  }

  return result;
}
