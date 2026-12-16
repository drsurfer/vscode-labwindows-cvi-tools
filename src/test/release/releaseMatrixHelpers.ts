import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { mockVscode } from '../setup';
import { CviBuildMode, CviInstallation } from '../../model/types';
import { CviParser } from '../../model/cviParser';
import { CviVersionId } from '../../model/cviVersionProfile';
import { CviInstallationService } from '../../services/cviInstallationService';
import { CviTemplateService } from '../../services/cviTemplateService';
import { CviWorkspaceService } from '../../services/cviWorkspaceService';
import { CviProjectSettingsService } from '../../services/cviProjectSettingsService';
import { CviGdbDebugService } from '../../services/cviGdbDebugService';
import { CviPrerequisitesService } from '../../services/cviPrerequisitesService';
import { CviDiscreteBuildService } from '../../services/cviDiscreteBuildService';
import { CviBuildService } from '../../services/cviBuildService';
import { CviCppToolsService } from '../../services/cviCppToolsService';
import { CviDebugLauncherService } from '../../services/cviDebugLauncherService';
import { IniDocument } from '../../model/iniDocument';
import { setPossiblyLongValue } from '../../model/cviIniUtils';
import { readCviTextFile, toCviPath, writeCviTextFile } from '../../utils/pathUtils';
import { MockDisposable, MockOutputChannel } from '../mockVscode';

export interface VersionFixtureSpec {
  readonly versionId: CviVersionId;
  readonly numericVersion: number;
  readonly sourceDir: string;
  readonly conSourceDir: string;
  readonly dllSourceDirs: readonly string[];
  readonly libSourceDirs: readonly string[];
  readonly cwsName: string;
  readonly prjName: string;
  readonly cFileName: string;
  readonly hFileName: string;
  readonly uirFileName: string;
}

export const VERSION_FIXTURE_SPECS: readonly VersionFixtureSpec[] = [
  {
    versionId: '2015',
    numericVersion: 1501,
    sourceDir: 'test-fixtures/exe_2015',
    conSourceDir: 'test-fixtures/con_2015',
    dllSourceDirs: ['test-fixtures/dll_2015'],
    libSourceDirs: ['test-fixtures/lib_2015'],
    cwsName: 'Test2015SP1.cws',
    prjName: 'Test2015SP1.prj',
    cFileName: 'Test2015SP1.c',
    hFileName: 'Test2015SP1.h',
    uirFileName: 'Test2015SP1.uir'
  },
  {
    versionId: '2017',
    numericVersion: 1700,
    sourceDir: 'test-fixtures/exe_2017',
    conSourceDir: 'test-fixtures/con_2017',
    dllSourceDirs: ['test-fixtures/dll_2017'],
    libSourceDirs: ['test-fixtures/lib_2017'],
    cwsName: 'test.cws',
    prjName: 'Test.prj',
    cFileName: 'Test.c',
    hFileName: 'Test.h',
    uirFileName: 'Test.uir'
  },
  {
    versionId: '2019',
    numericVersion: 1900,
    sourceDir: 'test-fixtures/exe_2019',
    conSourceDir: 'test-fixtures/con_2019',
    dllSourceDirs: ['test-fixtures/dll_2019'],
    libSourceDirs: ['test-fixtures/lib_2019'],
    cwsName: 'test_2019.cws',
    prjName: 'test_2019.prj',
    cFileName: 'test_2019.c',
    hFileName: 'test_2019.h',
    uirFileName: 'test_2019.uir'
  },
  {
    versionId: '2020',
    numericVersion: 2000,
    sourceDir: 'test-fixtures/exe_2020',
    conSourceDir: 'test-fixtures/con_2020',
    dllSourceDirs: ['test-fixtures/dll_2020'],
    libSourceDirs: ['test-fixtures/lib_2020'],
    cwsName: 'test_2020.cws',
    prjName: 'test_2020.prj',
    cFileName: 'test_2020.c',
    hFileName: 'test_2020.h',
    uirFileName: 'test_2020.uir'
  },
  {
    versionId: '2026',
    numericVersion: 2600,
    sourceDir: 'test-fixtures/exe_2026',
    conSourceDir: 'test-fixtures/con_2026',
    dllSourceDirs: ['test-fixtures/dll_2026'],
    libSourceDirs: ['test-fixtures/lib_2026'],
    cwsName: 'test_2026.cws',
    prjName: 'test_2026.prj',
    cFileName: 'test_2026.c',
    hFileName: 'test_2026.h',
    uirFileName: 'test_2026.uir'
  }
];

export interface SandboxProjectPaths {
  rootDir: string;
  exeDir: string;
  exeCwsPath: string;
  exePrjPath: string;
  exeCPath: string;
  conDir: string;
  conCwsPath: string;
  conPrjPath: string;
  conCPath: string;
  dllDir: string;
  dllCwsPath: string;
  dllPrjPath: string;
  libDir: string;
  libCwsPath: string;
  libPrjPath: string;
}

export interface ProjectConfigItem {
  readonly label: string;
  readonly mode: CviBuildMode;
  readonly customName?: string;
  readonly is64Bit: boolean;
  readonly isRelease: boolean;
}

export interface ReleaseHarness {
  readonly parser: CviParser;
  readonly installations: CviInstallationService;
  readonly workspaces: CviWorkspaceService;
  readonly projectSettings: CviProjectSettingsService;
  readonly gdbService: CviGdbDebugService;
  readonly prerequisites: CviPrerequisitesService;
  readonly discreteBuild: CviDiscreteBuildService;
  readonly buildService: CviBuildService;
  readonly cppTools: CviCppToolsService;
  readonly debugLauncher: CviDebugLauncherService;
  readonly output: MockOutputChannel;
  readonly traceOutput: MockOutputChannel;
  setConfig(values: Record<string, unknown>): void;
  dispose(): void;
}

export interface GdbMiResult {
  token?: number;
  className: string;
  raw: string;
}

export interface GdbMiStopEvent {
  reason: string;
  file?: string;
  fullname?: string;
  line?: number;
  func?: string;
  raw: string;
}

export function getRepoRoot(): string {
  return path.resolve(__dirname, '../../..');
}

export function getSelectedVersionSpecs(): VersionFixtureSpec[] {
  const raw = process.env.CVI_RELEASE_VERSIONS?.trim();
  if (!raw) {
    return [...VERSION_FIXTURE_SPECS];
  }
  const wanted = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  return VERSION_FIXTURE_SPECS.filter((s) => wanted.has(s.versionId));
}

export function findInstallationForVersion(
  installations: CviInstallation[],
  versionId: CviVersionId
): CviInstallation | undefined {
  const rx = new RegExp(`cvi\\s*${versionId}\\b`, 'i');
  return installations.find((inst) => rx.test(inst.label) || rx.test(inst.root) || inst.version === versionId);
}

/**
 * Rewrites `Pathname`, `CVI Dir`, file paths, and `Executable File_*` entries in a sandboxed `.cws` or `.prj`
 * so all paths point to `projectDir` and `installationRoot` while keeping native NI metadata intact.
 */
function rewriteIniPathsForSandbox(
  filePath: string,
  projectDir: string,
  installationRoot: string,
  targetBaseName: string
): void {
  const doc = IniDocument.parse(readCviTextFile(filePath));
  const cviPath = toCviPath(filePath);
  const cviRoot = toCviPath(installationRoot);
  const ext = path.extname(filePath).toLowerCase();

  const headerName = ext === '.cws' ? 'Workspace Header' : 'Project Header';
  const header = doc.getSection(headerName);
  if (header) {
    setPossiblyLongValue(header, 'Pathname', cviPath);
    setPossiblyLongValue(header, 'CVI Dir', cviRoot);
  }

  for (const section of doc.sections) {
    if (/^File\s+\d{4}$/i.test(section.name)) {
      const relPathRaw = section.get('Path Rel Path');
      const existingPathRaw = section.get('Path');
      const fileName = relPathRaw
        ? relPathRaw.replace(/^"|"$/g, '')
        : existingPathRaw
          ? path.basename(existingPathRaw.replace(/^"|"$/g, ''))
          : undefined;
      if (fileName) {
        setPossiblyLongValue(section, 'Path', toCviPath(path.join(projectDir, fileName)));
      }
    }
    if (section.name === 'Create Executable') {
      for (const mode of ['Debug', 'Release', 'Debug64', 'Release64']) {
        const relPathKey = `Executable File_${mode} Rel Path`;
        const absKey = `Executable File_${mode}`;
        const relVal = section.get(relPathKey)?.replace(/^"|"$/g, '');
        if (relVal) {
          setPossiblyLongValue(section, absKey, toCviPath(path.join(projectDir, relVal)));
        } else if (section.get(absKey)) {
          const origExt = path.extname(section.get(absKey)!.replace(/^"|"$/g, '')) || '.exe';
          setPossiblyLongValue(section, absKey, toCviPath(path.join(projectDir, `${targetBaseName}${origExt}`)));
        }
      }
    }
    const iconRel = section.get('Icon File Rel Path')?.replace(/^"|"$/g, '');
    if (iconRel) {
      setPossiblyLongValue(section, 'Icon File', toCviPath(path.resolve(projectDir, iconRel)));
    }
  }

  writeCviTextFile(filePath, doc.toString());
}

const ALLOWED_FIXTURE_EXTS = new Set(['.c', '.h', '.uir', '.prj', '.cws', '.xml', '.ico']);

/**
 * Clones an official IDE-generated CVI project directory into `sandboxSubdir`, rewriting
 * `Pathname`, `CVI Dir`, file paths, and output paths for isolated execution.
 */
function cloneIdeProjectToSandbox(
  sourceDirs: readonly string[],
  repoRoot: string,
  sandboxSubdir: string,
  installationRoot: string
): { dir: string; cwsPath: string; prjPath: string; cFiles: string[] } {
  const sourceDirRel = sourceDirs.find((rel) => fs.existsSync(path.join(repoRoot, rel)));
  if (!sourceDirRel) {
    throw new Error(`Missing official IDE project directory: ${sourceDirs.join(' or ')}`);
  }
  const sourceDir = path.join(repoRoot, sourceDirRel);
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile() && ALLOWED_FIXTURE_EXTS.has(path.extname(e.name).toLowerCase()));
  const prjEntry = files.find((e) => e.name.toLowerCase().endsWith('.prj'));
  const cwsEntry = files.find((e) => e.name.toLowerCase().endsWith('.cws'));
  if (!prjEntry || !cwsEntry) {
    throw new Error(`Missing .prj or .cws inside ${sourceDir}`);
  }

  fs.mkdirSync(sandboxSubdir, { recursive: true });
  const cFiles: string[] = [];
  for (const file of files) {
    const dest = path.join(sandboxSubdir, file.name);
    fs.copyFileSync(path.join(sourceDir, file.name), dest);
    if (file.name.toLowerCase().endsWith('.c')) {
      cFiles.push(dest);
    }
  }

  const cwsPath = path.join(sandboxSubdir, cwsEntry.name);
  const prjPath = path.join(sandboxSubdir, prjEntry.name);
  const baseName = path.basename(prjEntry.name, '.prj');
  rewriteIniPathsForSandbox(cwsPath, sandboxSubdir, installationRoot, baseName);
  rewriteIniPathsForSandbox(prjPath, sandboxSubdir, installationRoot, baseName);
  return { dir: sandboxSubdir, cwsPath, prjPath, cFiles };
}

/**
 * Creates an isolated sandbox for one CVI version containing all 4 official IDE-generated projects
 * (`exe_YYYY`, `con_YYYY`, `dll_YYYY`, `lib_YYYY`) stored under `test-fixtures/`.
 */
export function prepareVersionSandbox(spec: VersionFixtureSpec, installation: CviInstallation): SandboxProjectPaths {
  const repoRoot = getRepoRoot();
  const fixturesDir = path.join(repoRoot, 'src', 'test', 'release', 'fixtures');
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), `cvi-rel-${spec.versionId}-`));

  // Copy shared icon referenced by ../1bluerouter.ico in exe_2020 project
  const iconSrc = path.join(repoRoot, 'test-fixtures', '1bluerouter.ico');
  if (fs.existsSync(iconSrc)) {
    fs.copyFileSync(iconSrc, path.join(sandboxRoot, '1bluerouter.ico'));
  }

  // 1. GUI Executable project cloned from test-fixtures/exe_YYYY with diagnostic C source
  const exeDir = path.join(sandboxRoot, 'exe');
  fs.mkdirSync(exeDir, { recursive: true });
  const srcBaselineDir = path.join(repoRoot, spec.sourceDir);
  if (!fs.existsSync(srcBaselineDir)) {
    throw new Error(`Missing official IDE GUI Executable fixture: ${srcBaselineDir}`);
  }
  for (const fileName of [spec.cwsName, spec.prjName, spec.hFileName, spec.uirFileName]) {
    fs.copyFileSync(path.join(srcBaselineDir, fileName), path.join(exeDir, fileName));
  }

  const exeCwsPath = path.join(exeDir, spec.cwsName);
  const exePrjPath = path.join(exeDir, spec.prjName);
  const exeCPath = path.join(exeDir, spec.cFileName);

  const diagSource = fs
    .readFileSync(path.join(fixturesDir, 'cvi_diagnostic_suite.c'), 'utf8')
    .replace(/__UIR_HEADER__/g, spec.hFileName)
    .replace(/__UIR_FILE__/g, spec.uirFileName);
  fs.writeFileSync(exeCPath, diagSource, 'utf8');

  const exeBaseName = path.basename(spec.prjName, '.prj');
  rewriteIniPathsForSandbox(exeCwsPath, exeDir, installation.root, exeBaseName);
  rewriteIniPathsForSandbox(exePrjPath, exeDir, installation.root, exeBaseName);

  // 2. Official IDE-generated Console Application project (test-fixtures/con_YYYY)
  const conCloned = cloneIdeProjectToSandbox([spec.conSourceDir], repoRoot, path.join(sandboxRoot, 'console'), installation.root);
  if (conCloned.cFiles.length === 0) {
    throw new Error(`No .c source found inside ${spec.conSourceDir}`);
  }

  // 3. Official IDE-generated DLL project (test-fixtures/dll_YYYY)
  const dllCloned = cloneIdeProjectToSandbox(spec.dllSourceDirs, repoRoot, path.join(sandboxRoot, 'dll'), installation.root);

  // 4. Official IDE-generated Static Library project (test-fixtures/lib_YYYY)
  const libCloned = cloneIdeProjectToSandbox(spec.libSourceDirs, repoRoot, path.join(sandboxRoot, 'lib'), installation.root);

  return {
    rootDir: sandboxRoot,
    exeDir,
    exeCwsPath,
    exePrjPath,
    exeCPath,
    conDir: conCloned.dir,
    conCwsPath: conCloned.cwsPath,
    conPrjPath: conCloned.prjPath,
    conCPath: conCloned.cFiles[0],
    dllDir: dllCloned.dir,
    dllCwsPath: dllCloned.cwsPath,
    dllPrjPath: dllCloned.prjPath,
    libDir: libCloned.dir,
    libCwsPath: libCloned.cwsPath,
    libPrjPath: libCloned.prjPath
  };
}

/**
 * Enumerates every build configuration declared in a `.prj` file (standard + custom configs).
 */
export function getProjectConfigurations(parser: CviParser, projectPath: string): ProjectConfigItem[] {
  const doc = IniDocument.parse(readCviTextFile(projectPath));
  const result: ProjectConfigItem[] = [];
  const standardOrder: Array<{ section: string; mode: CviBuildMode; is64: boolean; isRelease: boolean }> = [
    { section: 'Default Build Config Debug', mode: 'debug', is64: false, isRelease: false },
    { section: 'Default Build Config Release', mode: 'release', is64: false, isRelease: true },
    { section: 'Default Build Config Debug64', mode: 'debug64', is64: true, isRelease: false },
    { section: 'Default Build Config Release64', mode: 'release64', is64: true, isRelease: true }
  ];

  for (const std of standardOrder) {
    if (doc.getSection(std.section)) {
      result.push({
        label: std.mode,
        mode: std.mode,
        is64Bit: std.is64,
        isRelease: std.isRelease
      });
    }
  }

  for (const custom of parser.getCustomConfigurations(projectPath)) {
    const mode: CviBuildMode = custom.is64Bit
      ? (custom.isRelease ? 'release64' : 'debug64')
      : (custom.isRelease ? 'release' : 'debug');
    result.push({
      label: custom.name,
      mode,
      customName: custom.name,
      is64Bit: custom.is64Bit,
      isRelease: custom.isRelease
    });
  }

  return result;
}

/**
 * Creates an in-memory ExtensionContext + service graph backed by `mockVscode`
 * with dynamic configuration switching for multi-version release tests.
 */
export function createReleaseHarness(storageDir: string): ReleaseHarness {
  const output = new MockOutputChannel('LabWindows/CVI');
  const traceOutput = new MockOutputChannel('LabWindows/CVI Build Trace');
  const globalStateMap = new Map<string, unknown>();
  const workspaceStateMap = new Map<string, unknown>();
  const configState: Record<string, unknown> = {
    'labwindowsCvi.autoOpenCodeWorkspace': false,
    'labwindowsCvi.autoDebugLibraries': true,
    'labwindowsCvi.buildEngine': 'ninja',
    'labwindowsCvi.buildMode': 'debug',
    'labwindowsCvi.customBuildConfiguration': '',
    'labwindowsCvi.debug.breakOnRuntimeErrors': true,
    'labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint': true,
    'labwindowsCvi.logDetail': 'normal'
  };

  const originalGetConfiguration = mockVscode.workspace.getConfiguration;
  const originalWorkspaceFolders = mockVscode.workspace.workspaceFolders;
  const originalShowWarning = mockVscode.window.showWarningMessage;
  const originalShowError = mockVscode.window.showErrorMessage;
  const originalShowInfo = mockVscode.window.showInformationMessage;
  const originalWithProgress = mockVscode.window.withProgress;

  mockVscode.workspace.getConfiguration = ((section?: string) => ({
    get: <T>(key: string, defaultValue?: T): T => {
      const fullKey = section ? `${section}.${key}` : key;
      if (fullKey in configState) {
        return configState[fullKey] as T;
      }
      if (key in configState) {
        return configState[key] as T;
      }
      return defaultValue as T;
    },
    update: async (key: string, value: unknown) => {
      const fullKey = section ? `${section}.${key}` : key;
      configState[fullKey] = value;
    }
  })) as typeof mockVscode.workspace.getConfiguration;

  // Auto-accept Release->Debug prompt if ever triggered, capture nothing blocking
  mockVscode.window.showWarningMessage = async () => undefined;
  mockVscode.window.showErrorMessage = async () => undefined;
  mockVscode.window.showInformationMessage = async () => undefined;
  mockVscode.window.withProgress = async (_options: any, task: (progress: any, token: any) => Promise<any>) =>
    await task(
      { report: () => undefined },
      { isCancellationRequested: false, onCancellationRequested: () => new MockDisposable() }
    );

  const context: any = {
    extensionPath: getRepoRoot(),
    subscriptions: [],
    globalStorageUri: mockVscode.Uri.file(storageDir),
    globalState: {
      get: <T>(k: string, def?: T) => (globalStateMap.has(k) ? (globalStateMap.get(k) as T) : def),
      update: async (k: string, v: unknown) => { globalStateMap.set(k, v); }
    },
    workspaceState: {
      get: <T>(k: string, def?: T) => (workspaceStateMap.has(k) ? (workspaceStateMap.get(k) as T) : def),
      update: async (k: string, v: unknown) => { workspaceStateMap.set(k, v); }
    }
  };

  const diagnosticCollection: any = {
    clear: () => undefined,
    set: () => undefined,
    delete: () => undefined,
    dispose: () => undefined
  };

  const parser = new CviParser();
  const installations = new CviInstallationService(output as any, context);
  const templates = new CviTemplateService(context, installations, output as any);
  const workspaces = new CviWorkspaceService(context, parser, installations, templates, output as any);
  const projectSettings = new CviProjectSettingsService(workspaces, parser, output as any, traceOutput as any);
  const gdbService = new CviGdbDebugService(context, output as any, traceOutput as any);
  const prerequisites = new CviPrerequisitesService(context, installations, gdbService, output as any);
  const discreteBuild = new CviDiscreteBuildService(
    parser,
    workspaces,
    installations,
    projectSettings,
    gdbService,
    prerequisites,
    output as any,
    traceOutput as any,
    diagnosticCollection
  );
  const buildService = new CviBuildService(
    parser,
    workspaces,
    installations,
    projectSettings,
    gdbService,
    output as any,
    traceOutput as any,
    diagnosticCollection
  );
  buildService.setDiscreteBuildService(discreteBuild);
  const cppTools = new CviCppToolsService(installations, parser, output as any, traceOutput as any);
  const debugLauncher = new CviDebugLauncherService(
    parser,
    workspaces,
    projectSettings,
    gdbService,
    buildService,
    output as any,
    traceOutput as any
  );

  return {
    parser,
    installations,
    workspaces,
    projectSettings,
    gdbService,
    prerequisites,
    discreteBuild,
    buildService,
    cppTools,
    debugLauncher,
    output,
    traceOutput,
    setConfig: (values: Record<string, unknown>) => {
      Object.assign(configState, values);
    },
    dispose: () => {
      workspaces.dispose();
      cppTools.dispose();
      mockVscode.workspace.getConfiguration = originalGetConfiguration;
      mockVscode.workspace.workspaceFolders = originalWorkspaceFolders;
      mockVscode.window.showWarningMessage = originalShowWarning;
      mockVscode.window.showErrorMessage = originalShowError;
      mockVscode.window.showInformationMessage = originalShowInfo;
      mockVscode.window.withProgress = originalWithProgress;
    }
  };
}

/**
 * Reads the PE (`0x014c` / `0x8664`) or COFF archive (`.lib`) machine architecture from disk.
 */
export function inspectBinaryArchitecture(filePath: string): '32-bit' | '64-bit' | 'unknown' {
  if (!fs.existsSync(filePath)) {
    return 'unknown';
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length < 64) {
    return 'unknown';
  }

  // PE executable / DLL
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOffset = buf.readUInt32LE(0x3c);
    if (peOffset + 6 <= buf.length && buf.toString('ascii', peOffset, peOffset + 4) === 'PE\0\0') {
      const machine = buf.readUInt16LE(peOffset + 4);
      if (machine === 0x8664) return '64-bit';
      if (machine === 0x014c) return '32-bit';
    }
    return 'unknown';
  }

  // COFF Archive (.lib)
  if (buf.length >= 8 && buf.toString('ascii', 0, 8) === '!<arch>\n') {
    let offset = 8;
    while (offset + 60 <= buf.length) {
      const sizeStr = buf.toString('ascii', offset + 48, offset + 58).trim();
      const memberSize = parseInt(sizeStr, 10);
      const headerEnd = buf.toString('ascii', offset + 58, offset + 60);
      if (!Number.isFinite(memberSize) || headerEnd !== '`\n') {
        break;
      }
      const name = buf.toString('ascii', offset, offset + 16).trim();
      const bodyOffset = offset + 60;
      if (name !== '/' && name !== '//' && !name.startsWith('/SYM64/') && bodyOffset + 20 <= buf.length) {
        const sig1 = buf.readUInt16LE(bodyOffset);
        const sig2 = buf.readUInt16LE(bodyOffset + 2);
        const machine = sig1 === 0x0000 && sig2 === 0xffff
          ? buf.readUInt16LE(bodyOffset + 6)
          : sig1;
        if (machine === 0x8664) return '64-bit';
        if (machine === 0x014c) return '32-bit';
      }
      offset = bodyOffset + memberSize + (memberSize % 2);
    }
  }

  return 'unknown';
}

/**
 * Inspects the PE Optional Header `Subsystem` field (`2` = GUI, `3` = Console).
 */
export function inspectPeSubsystem(filePath: string): 'GUI' | 'Console' | 'unknown' {
  if (!fs.existsSync(filePath)) {
    return 'unknown';
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    return 'unknown';
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 94 > buf.length || buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    return 'unknown';
  }
  const subsystem = buf.readUInt16LE(peOffset + 92);
  if (subsystem === 2) return 'GUI';
  if (subsystem === 3) return 'Console';
  return 'unknown';
}

/**
 * Verifies whether a COFF import `.lib` references an exported symbol name.
 */
export function verifyImportLibContainsSymbol(libPath: string, symbolName: string): boolean {
  if (!fs.existsSync(libPath)) {
    return false;
  }
  return fs.readFileSync(libPath).toString('latin1').includes(symbolName);
}

export function findAnchorLine(filePath: string, marker: string): number {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const idx = lines.findIndex((line) => line.includes(marker));
  if (idx < 0) {
    throw new Error(`Anchor marker "${marker}" not found in ${filePath}`);
  }
  return idx + 1;
}

function unescapeMiConsoleLine(line: string): string {
  const inner = line.slice(1, -1);
  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseMiDebuggerArgs(argString: string): string[] {
  const tokens: string[] = [];
  const rx = /((?:"[^"]*"|\S)+)/g;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(argString)) !== null) {
    tokens.push(match[1].replace(/"/g, ''));
  }
  return tokens;
}

/**
 * Interactive promise-driven GDB/MI2 controller backed by the extension's real `prepareDebugConfiguration`.
 */
export class HeadlessGdbMiSession {
  private proc!: ReturnType<typeof spawn>;
  private buffer = '';
  private nextToken = 1;
  private pendingCommands = new Map<number, { resolve: (res: GdbMiResult) => void; reject: (err: Error) => void }>();
  private stopQueue: GdbMiStopEvent[] = [];
  private stopWaiters: Array<{ resolve: (ev: GdbMiStopEvent) => void; reject: (err: Error) => void }> = [];
  public consoleOutput = '';
  public exitPromise!: Promise<void>;

  constructor(
    private readonly gdbPath: string,
    private readonly miDebuggerArgs: string,
    private readonly programPath: string,
    private readonly cwd: string
  ) {}

  start(): void {
    const extraArgs = parseMiDebuggerArgs(this.miDebuggerArgs);
    const args = ['-q', '--interpreter=mi2', ...extraArgs, this.programPath];
    this.proc = spawn(this.gdbPath, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        this.handleLine(rawLine.trim());
      }
    });

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.consoleOutput += chunk.toString('utf8');
    });

    this.exitPromise = new Promise<void>((resolve, reject) => {
      this.proc.on('close', () => resolve());
      this.proc.on('error', (err) => reject(err));
    });
  }

  private handleLine(line: string): void {
    if (!line || line === '(gdb)') {
      return;
    }
    if (line.startsWith('~')) {
      this.consoleOutput += unescapeMiConsoleLine(line);
      return;
    }
    const tokenMatch = line.match(/^(\d+)\^([a-zA-Z\-]+)(.*)$/);
    if (tokenMatch) {
      const token = parseInt(tokenMatch[1], 10);
      const className = tokenMatch[2];
      const pending = this.pendingCommands.get(token);
      if (pending) {
        this.pendingCommands.delete(token);
        pending.resolve({ token, className, raw: line });
      }
      return;
    }
    if (line.startsWith('*stopped')) {
      const reason = line.match(/reason="([^"]+)"/)?.[1] ?? 'unknown';
      const file = line.match(/file="([^"]+)"/)?.[1];
      const fullname = line.match(/fullname="([^"]+)"/)?.[1];
      const lineStr = line.match(/line="(\d+)"/)?.[1];
      const func = line.match(/func="([^"]+)"/)?.[1];
      const ev: GdbMiStopEvent = {
        reason,
        file,
        fullname,
        line: lineStr ? parseInt(lineStr, 10) : undefined,
        func,
        raw: line
      };
      const waiter = this.stopWaiters.shift();
      if (waiter) {
        waiter.resolve(ev);
      } else {
        this.stopQueue.push(ev);
      }
    }
  }

  async send(command: string, timeoutMs = 15000): Promise<GdbMiResult> {
    const token = this.nextToken++;
    return await new Promise<GdbMiResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(token);
        reject(new Error(`GDB MI command timed out (${timeoutMs}ms): ${command}`));
      }, timeoutMs);
      this.pendingCommands.set(token, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.proc.stdin?.write(`${token}${command}\n`);
    });
  }

  async consoleExec(cliCmd: string, timeoutMs = 15000): Promise<GdbMiResult> {
    if (cliCmd.trim().startsWith('-')) {
      return await this.send(cliCmd.trim(), timeoutMs);
    }
    const escaped = cliCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return await this.send(`-interpreter-exec console "${escaped}"`, timeoutMs);
  }

  async waitForStop(timeoutMs = 20000): Promise<GdbMiStopEvent> {
    const queued = this.stopQueue.shift();
    if (queued) {
      return queued;
    }
    return await new Promise<GdbMiStopEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.stopWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.stopWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for GDB *stopped after ${timeoutMs}ms. Console:\n${this.consoleOutput}`));
      }, timeoutMs);
      const wrappedResolve = (ev: GdbMiStopEvent) => {
        clearTimeout(timer);
        resolve(ev);
      };
      this.stopWaiters.push({
        resolve: wrappedResolve,
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    try {
      await Promise.race([
        this.send('-gdb-exit', 4000),
        new Promise((resolve) => setTimeout(resolve, 4000))
      ]);
    } catch { /* ignored */ }
    try {
      if (!this.proc.killed) {
        this.proc.kill();
      }
    } catch { /* ignored */ }
    await Promise.race([
      this.exitPromise,
      new Promise((resolve) => setTimeout(resolve, 2000))
    ]);
  }
}

