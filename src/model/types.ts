export type CviBuildMode = 'debug' | 'release' | 'debug64' | 'release64';

export function modeDescription(mode: CviBuildMode): string {
  switch (mode) {
    case 'release': return 'Release x86';
    case 'debug64': return 'Debug x64';
    case 'release64': return 'Release x64';
    default: return 'Debug x86';
  }
}

export interface CviRunOptions {
  arguments: string;
  workingDirectory: string;
  environmentOptions: string;
  externalProcessPath: string;
}

export interface CviWorkspaceProjectRef {
  index: number;
  relativePath: string;
  absolutePath: string;
  name: string;
  exists: boolean;
}

export interface CviWorkspace {
  path: string;
  name: string;
  activeProjectIndex: number;
  projects: CviWorkspaceProjectRef[];
  cviDir?: string;
  formatVersion?: number;
}

export interface CviProjectFile {
  sectionName: string;
  id: number;
  type: string;
  folder: string;
  folderId?: number;
  relativePath?: string;
  absolutePath: string;
  excluded: boolean;
  compileIntoObjectFile: boolean;
  exists: boolean;
}

export interface CviProject {
  path: string;
  name: string;
  targetType: string;
  cviDir?: string;
  formatVersion?: number;
  folders: string[];
  files: CviProjectFile[];
  includePaths?: string[];
}

export interface CviInstallation {
  root: string;
  label: string;
  version?: string;
  cviFileVersion?: string;
  companyName?: string;
  compileExe?: string;
  ideExe?: string;
  clangCcExe?: string;
  clangExe?: string;
  cvilinkExe?: string;
  cviprelinkExe?: string;
  rcExe?: string;
  sdkHeaderPath?: string;
  windowsSdkLibPath32?: string;
  windowsSdkLibPath64?: string;
  source: 'configured' | 'workspace' | 'scan' | 'manual';
}

export interface CviRecentItem {
  path: string;
  name: string;
  type: 'workspace' | 'project';
  lastOpened: number;
}
