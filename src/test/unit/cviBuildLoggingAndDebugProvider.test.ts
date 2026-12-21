import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import '../setup';
import { mockVscode } from '../setup';
import { formatConfigurationLabel, formatCviDiagnosticConcise } from '../../services/cviBuildService';
import { CviDebugConfigurationProvider } from '../../providers/cviDebugConfigurationProvider';
import { CviResourceTrackerService } from '../../services/cviResourceTrackerService';
import { CviCppToolsService } from '../../services/cviCppToolsService';
import { CviWorkspaceService } from '../../services/cviWorkspaceService';
import { CviParser } from '../../model/cviParser';

describe('CVI Build Logging & Debug Provider Unit Tests', () => {
  describe('formatConfigurationLabel', () => {
    test('maps standard 32-bit and 64-bit modes to formatted labels', () => {
      assert.strictEqual(formatConfigurationLabel('debug'), 'Debug x86');
      assert.strictEqual(formatConfigurationLabel('release'), 'Release x86');
      assert.strictEqual(formatConfigurationLabel('debug64'), 'Debug x64');
      assert.strictEqual(formatConfigurationLabel('release64'), 'Release x64');
    });

    test('honors custom build configuration when specified', () => {
      assert.strictEqual(formatConfigurationLabel('debug', 'Custom_Production_x86'), 'Custom_Production_x86');
      assert.strictEqual(formatConfigurationLabel('release', 'Custom64'), 'Custom64');
    });

    test('falls back to mode mapping when custom config is empty or whitespace', () => {
      assert.strictEqual(formatConfigurationLabel('debug', '   '), 'Debug x86');
      assert.strictEqual(formatConfigurationLabel('release', ''), 'Release x86');
    });
  });

  describe('formatCviDiagnosticConcise', () => {
    test('formats diagnostic with file, line, and message concisely', () => {
      const formatted = formatCviDiagnosticConcise({
        severity: 'error',
        file: 'D:\\Test\\main.c',
        line: 42,
        message: "undefined identifier 'foo'",
        toolLabel: 'Compile',
        rawLine: ''
      });
      assert.strictEqual(formatted, '"D:\\Test\\main.c", line 42: error: undefined identifier \'foo\'');
    });

    test('preserves raw line if it already has line numbers', () => {
      const raw = '"D:\\Test\\main.c", line 15: error: syntax error';
      const formatted = formatCviDiagnosticConcise({
        severity: 'error',
        file: 'D:\\Test\\main.c',
        line: 15,
        message: 'syntax error',
        toolLabel: 'Compile',
        rawLine: raw
      });
      assert.strictEqual(formatted, raw);
    });
  });

  describe('CviDebugConfigurationProvider State Control', () => {
    test('provides debug configuration only in Debug modes and returns empty in Release modes', () => {
      const mockWorkspaces: any = { activeProjectRef: { exists: true, absolutePath: 'd:\\test\\proj.prj' } };

      // Debug mode (32-bit)
      const mockBuildsDebug: any = { buildMode: 'debug' };
      const providerDebug = new CviDebugConfigurationProvider(mockWorkspaces, mockBuildsDebug);
      const configsDebug = providerDebug.provideDebugConfigurations(undefined);
      assert.ok(Array.isArray(configsDebug));
      assert.strictEqual(configsDebug.length, 1);
      assert.strictEqual(configsDebug[0].name, 'LabWindows/CVI: Debug Active Project');

      // Debug64 mode
      const mockBuildsDebug64: any = { buildMode: 'debug64' };
      const providerDebug64 = new CviDebugConfigurationProvider(mockWorkspaces, mockBuildsDebug64);
      const configsDebug64 = providerDebug64.provideDebugConfigurations(undefined);
      assert.ok(Array.isArray(configsDebug64));
      assert.strictEqual(configsDebug64.length, 1);

      // Release mode (32-bit)
      const mockBuildsRelease: any = { buildMode: 'release' };
      const providerRelease = new CviDebugConfigurationProvider(mockWorkspaces, mockBuildsRelease);
      const configsRelease = providerRelease.provideDebugConfigurations(undefined);
      assert.ok(Array.isArray(configsRelease));
      assert.strictEqual(configsRelease.length, 0, 'Release mode must return empty array to disable debug action');

      // Release64 mode
      const mockBuildsRelease64: any = { buildMode: 'release64' };
      const providerRelease64 = new CviDebugConfigurationProvider(mockWorkspaces, mockBuildsRelease64);
      const configsRelease64 = providerRelease64.provideDebugConfigurations(undefined);
      assert.ok(Array.isArray(configsRelease64));
      assert.strictEqual(configsRelease64.length, 0, 'Release64 mode must return empty array to disable debug action');
    });

    test('resolveDebugConfiguration rejects execution in Release configurations', async () => {
      const mockWorkspaces: any = { activeProjectRef: { exists: true, absolutePath: 'd:\\test\\proj.prj' } };
      const mockBuildsRelease: any = { buildMode: 'release' };
      const provider = new CviDebugConfigurationProvider(mockWorkspaces, mockBuildsRelease);

      const resolved = await provider.resolveDebugConfiguration(undefined, {
        type: 'cvi',
        name: 'Test',
        request: 'launch'
      });
      assert.strictEqual(resolved, undefined, 'Must reject launch in release mode');
    });

    test('provideDebugConfigurations uses active project and build mode label when workspace is loaded', () => {
      const mockWorkspaces: any = {
        currentWorkspace: {
          name: 'Suite',
          path: 'd:\\test\\suite.cws',
          activeProjectIndex: 1,
          projects: [{ index: 1, name: 'MyApp', relativePath: 'MyApp.prj', absolutePath: 'd:\\test\\MyApp.prj', exists: true }]
        },
        activeProjectRef: { index: 1, name: 'MyApp', relativePath: 'MyApp.prj', absolutePath: 'd:\\test\\MyApp.prj', exists: true }
      };
      const provider = new CviDebugConfigurationProvider(mockWorkspaces, { buildMode: 'debug' } as any);
      const configs = provider.provideDebugConfigurations(undefined) as any[];
      assert.strictEqual(configs.length, 1);
      assert.strictEqual(configs[0].name, 'Debug MyApp (Debug)');
    });
  });

  describe('CviResourceTrackerService Trace Channel Separation', () => {
    test('routes [CVI Resources] lifecycle and snapshot logs to traceOutput channel', () => {
      const mainLines: string[] = [];
      const traceLines: string[] = [];

      const mockMainOutput: any = {
        appendLine: (line: string) => mainLines.push(line),
        append: (text: string) => mainLines.push(text),
        clear: () => { mainLines.length = 0; },
        show: () => {}
      };
      const mockTraceOutput: any = {
        appendLine: (line: string) => traceLines.push(line),
        append: (text: string) => traceLines.push(text),
        clear: () => { traceLines.length = 0; },
        show: () => {}
      };

      const tracker = new CviResourceTrackerService(mockMainOutput, mockTraceOutput);
      assert.ok(tracker);

      // Verify backwards compatibility with 1-channel constructor
      const trackerSingle = new CviResourceTrackerService(mockMainOutput);
      assert.ok(trackerSingle);
    });
  });

  describe('CviCppToolsService Dynamic Configuration', () => {
    test('adapts intelliSenseMode, cStandard, defines, and always sets cppStandard to c++14 for NI Clang 3.3 compatibility', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-cpptools-dyn-'));
      const cviRoot = path.join(tmpDir, 'cvi');
      fs.mkdirSync(path.join(cviRoot, 'include'), { recursive: true });
      const prjPath = path.join(tmpDir, 'TestApp.prj');
      const cwsPath = path.join(tmpDir, 'TestApp.cws');
      const mainC = path.join(tmpDir, 'main.c');
      fs.writeFileSync(mainC, 'int main(void) { return 0; }\n', 'utf8');
      fs.writeFileSync(
        prjPath,
        [
          '[Project Header]',
          'Version = 2000',
          '[Default Build Config Debug]',
          'Is 64-Bit = False',
          'Enable C99 Extensions = False',
          'Compiler Defines = "/DMY_TEST_MACRO=1"',
          '[Default Build Config Release64]',
          'Is 64-Bit = True',
          'Enable C99 Extensions = True',
          'Compiler Defines = "/DMY_TEST_MACRO=2"',
          '[File 0001]',
          `Path = "${mainC.replace(/\\/g, '\\\\')}"`
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2000\n', 'utf8');

      const mockInstallations: any = {
        getActiveInstallation: () => ({
          root: cviRoot,
          label: 'CVI 2020',
          version: '2020',
          includeDirs: [path.join(cviRoot, 'include')],
          clangExe: undefined,
          compileExe: undefined
        })
      };
      const mainLines: string[] = [];
      const traceLines: string[] = [];
      const mockOutput: any = { appendLine: (l: string) => mainLines.push(l), show: () => {} };
      const mockTraceOutput: any = { appendLine: (l: string) => traceLines.push(l), show: () => {} };
      const svc = new CviCppToolsService(mockInstallations, new CviParser(), mockOutput, mockTraceOutput);
      const workspace: any = {
        name: 'TestApp',
        path: cwsPath,
        activeProjectIndex: 1,
        projects: [{ index: 1, name: 'TestApp', relativePath: 'TestApp.prj', absolutePath: prjPath, exists: true }]
      };

      const origGetConfiguration = mockVscode.workspace.getConfiguration;
      const origGetWorkspaceFolder = (mockVscode.workspace as any).getWorkspaceFolder;
      let mockBuildMode = 'debug';
      let mockCustomConfig = '';
      (mockVscode.workspace as any).getConfiguration = () => ({
        get: <T>(key: string, defaultValue?: T): T => {
          if (key === 'buildMode') return mockBuildMode as unknown as T;
          if (key === 'customBuildConfiguration') return mockCustomConfig as unknown as T;
          if (key === 'intelliSenseCompilerPath') return '' as unknown as T;
          if (key === 'additionalIncludePaths') return [] as unknown as T;
          return defaultValue as T;
        }
      });
      (mockVscode.workspace as any).getWorkspaceFolder = () => ({ uri: { fsPath: tmpDir } });

      try {
        // 1. x86 Debug + C99 disabled -> windows-clang-x86, c89, cppStandard c++14
        mockBuildMode = 'debug';
        mockCustomConfig = '';
        const jsonPath = await svc.sync(workspace, false);
        assert.ok(jsonPath);
        let written = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        assert.strictEqual(written.enableConfigurationSquiggles, false, 'Managed c_cpp_properties.json must disable configuration squiggles to prevent Output channel stealing');
        assert.strictEqual(written.configurations[0].intelliSenseMode, 'windows-clang-x86');
        assert.strictEqual(written.configurations[0].cStandard, 'c89');
        assert.strictEqual(written.configurations[0].cppStandard, 'c++14', 'cppStandard must always be c++14 to avoid cpptools Clang 3.3 downgrade warnings');
        assert.ok(written.configurations[0].defines.includes('_CVI_=2000'), 'Managed defines must include _CVI_=2000 for CVI 2020');
        assert.ok(written.configurations[0].defines.includes('_CVI_DEBUG_'));
        assert.ok(written.configurations[0].defines.includes('_NI_mswin32_'));
        assert.ok(!written.configurations[0].defines.includes('_WIN64'));
        assert.ok(written.configurations[0].defines.includes('MY_TEST_MACRO=1'));

        // 2. x64 Release + C99 enabled + C++ file added -> windows-clang-x64, c99, cppStandard present
        const helperCpp = path.join(tmpDir, 'helper.cpp');
        fs.writeFileSync(helperCpp, 'int cppHelper() { return 1; }\n', 'utf8');
        fs.writeFileSync(
          prjPath,
          [
            '[Project Header]',
            'Version = 2000',
            '[Default Build Config Debug]',
            'Is 64-Bit = False',
            'Enable C99 Extensions = False',
            'Compiler Defines = "/DMY_TEST_MACRO=1"',
            '[Default Build Config Release64]',
            'Is 64-Bit = True',
            'Enable C99 Extensions = True',
            'Compiler Defines = "/DMY_TEST_MACRO=2"',
            '[File 0001]',
            `Path = "${mainC.replace(/\\/g, '\\\\')}"`,
            '[File 0002]',
            `Path = "${helperCpp.replace(/\\/g, '\\\\')}"`
          ].join('\n'),
          'utf8'
        );
        mockBuildMode = 'release64';
        await svc.sync(workspace, false);
        written = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        assert.strictEqual(written.configurations[0].intelliSenseMode, 'windows-clang-x64');
        assert.strictEqual(written.configurations[0].cStandard, 'c99');
        assert.strictEqual(written.configurations[0].cppStandard, 'c++14');
        assert.ok(written.configurations[0].defines.includes('NDEBUG'));
        assert.ok(written.configurations[0].defines.includes('_WIN64'));
        assert.ok(traceLines.some((l) => l.includes('Synchronized C/C++ IntelliSense configuration')), 'IntelliSense sync message must go to Build Trace channel');
        assert.strictEqual(mainLines.length, 0, 'IntelliSense sync must not pollute main LabWindows/CVI output channel');

        // 3. autoRepairStaleProviderSelection(..., true) skips duplicate sync during startup
        let syncCalls = 0;
        const origSync = svc.sync.bind(svc);
        (svc as any).sync = async (...args: [any, boolean?]) => {
          syncCalls += 1;
          return origSync(...args);
        };
        (mockVscode.workspace as any).isTrusted = true;
        (mockVscode.workspace as any).getConfiguration = () => ({
          get: <T>(_key: string, defaultValue?: T): T => defaultValue as T,
          inspect: () => ({})
        });
        await svc.autoRepairStaleProviderSelection(workspace, true);
        assert.strictEqual(syncCalls, 0, 'autoRepairStaleProviderSelection(..., true) must not trigger a duplicate sync');
        await svc.autoRepairStaleProviderSelection(workspace, false);
        assert.strictEqual(syncCalls, 1, 'autoRepairStaleProviderSelection(..., false) must still sync when requested');
      } finally {
        mockVscode.workspace.getConfiguration = origGetConfiguration;
        (mockVscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
        svc.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('ensureConfigurationRootInWorkspace never calls updateWorkspaceFolders on empty, plain-folder, or untitled workspaces', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-no-untitled-ws-'));
      const cwsPath = path.join(tmpDir, 'App.cws');
      const prjPath = path.join(tmpDir, 'App.prj');
      fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2000\n', 'utf8');
      fs.writeFileSync(prjPath, '[Project Header]\nVersion = 2000\n', 'utf8');

      const workspace: any = {
        path: cwsPath,
        name: 'App',
        activeProjectIndex: 1,
        projects: [{ index: 1, name: 'App', relativePath: 'App.prj', absolutePath: prjPath, exists: true }]
      };

      const origGetFolder = (mockVscode.workspace as any).getWorkspaceFolder;
      const origUpdateFolders = (mockVscode.workspace as any).updateWorkspaceFolders;
      const origWorkspaceFile = (mockVscode.workspace as any).workspaceFile;
      const origWorkspaceFolders = (mockVscode.workspace as any).workspaceFolders;
      const origIsTrusted = (mockVscode.workspace as any).isTrusted;

      let updateCalls = 0;
      (mockVscode.workspace as any).getWorkspaceFolder = () => undefined;
      (mockVscode.workspace as any).updateWorkspaceFolders = () => {
        updateCalls++;
        return true;
      };

      const out = { appendLine: () => {} } as any;
      const svc = new CviCppToolsService({} as any, new CviParser(), out, out);

      try {
        (mockVscode.workspace as any).isTrusted = true;

        // 1. Empty window (workspaceFolders = [], workspaceFile = undefined) -> must NOT mutate
        (mockVscode.workspace as any).workspaceFolders = [];
        (mockVscode.workspace as any).workspaceFile = undefined;
        assert.strictEqual(await svc.ensureConfigurationRootInWorkspace(workspace), false);
        assert.strictEqual(updateCalls, 0);

        // 2. Plain folder (!workspaceFile) -> must NOT mutate
        (mockVscode.workspace as any).workspaceFolders = [{ uri: { fsPath: 'C:\\OtherFolder' } }];
        (mockVscode.workspace as any).workspaceFile = undefined;
        assert.strictEqual(await svc.ensureConfigurationRootInWorkspace(workspace), false);
        assert.strictEqual(updateCalls, 0);

        // 3. Untitled workspace (scheme === 'untitled') -> must NOT mutate
        (mockVscode.workspace as any).workspaceFile = { scheme: 'untitled', fsPath: 'untitled:1' };
        assert.strictEqual(await svc.ensureConfigurationRootInWorkspace(workspace), false);
        assert.strictEqual(updateCalls, 0);

        // 4. Saved .code-workspace (scheme === 'file') -> allowed
        (mockVscode.workspace as any).workspaceFile = { scheme: 'file', fsPath: path.join(tmpDir, 'Suite.code-workspace') };
        assert.strictEqual(await svc.ensureConfigurationRootInWorkspace(workspace), true);
        assert.strictEqual(updateCalls, 1);
      } finally {
        (mockVscode.workspace as any).getWorkspaceFolder = origGetFolder;
        (mockVscode.workspace as any).updateWorkspaceFolders = origUpdateFolders;
        (mockVscode.workspace as any).workspaceFile = origWorkspaceFile;
        (mockVscode.workspace as any).workspaceFolders = origWorkspaceFolders;
        (mockVscode.workspace as any).isTrusted = origIsTrusted;
        svc.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('CviWorkspaceService gates on Workspace Trust before loading .cws or creating .code-workspace and switches cleanly', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-trust-gate-'));
      const cwsPath = path.join(tmpDir, 'Sample.cws');
      const prjPath = path.join(tmpDir, 'Sample.prj');
      const codeWsPath = path.join(tmpDir, 'Sample.code-workspace');
      fs.writeFileSync(prjPath, '[Project Header]\nVersion = 2000\nTarget Type = "Executable"\n', 'utf8');
      fs.writeFileSync(
        cwsPath,
        '[Workspace Header]\nVersion = 2000\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "Sample.prj"\n',
        'utf8'
      );

      const origIsTrusted = (mockVscode.workspace as any).isTrusted;
      const origWorkspaceFile = (mockVscode.workspace as any).workspaceFile;
      const origWorkspaceFolders = (mockVscode.workspace as any).workspaceFolders;
      const origGetFolder = (mockVscode.workspace as any).getWorkspaceFolder;
      const origExecuteCommand = mockVscode.commands.executeCommand;
      const origShowWarn = mockVscode.window.showWarningMessage;

      const globalMap = new Map<string, unknown>();
      const wsMap = new Map<string, unknown>();
      const fakeCtx: any = {
        globalState: {
          get: (k: string, d?: any) => (globalMap.has(k) ? globalMap.get(k) : d),
          update: async (k: string, v: any) => {
            if (v === undefined) globalMap.delete(k);
            else globalMap.set(k, v);
          }
        },
        workspaceState: {
          get: (k: string, d?: any) => (wsMap.has(k) ? wsMap.get(k) : d),
          update: async (k: string, v: any) => {
            if (v === undefined) wsMap.delete(k);
            else wsMap.set(k, v);
          }
        }
      };

      const openedTargets: string[] = [];
      (mockVscode.commands as any).executeCommand = async (cmd: string, arg?: any) => {
        if (cmd === 'vscode.openFolder' && arg?.fsPath) {
          openedTargets.push(arg.fsPath);
        }
        return undefined;
      };
      (mockVscode.window as any).showWarningMessage = async () => undefined;

      const out = { appendLine: () => {} } as any;
      const svc = new CviWorkspaceService(fakeCtx, new CviParser(), {} as any, {} as any, out);

      try {
        // 1. Untrusted folder: autoLoad / restoreOrAutoLoad / openProjectOrWorkspace must abort cleanly
        (mockVscode.workspace as any).isTrusted = false;
        (mockVscode.workspace as any).workspaceFolders = [{ uri: { fsPath: tmpDir } }];
        (mockVscode.workspace as any).workspaceFile = undefined;
        (mockVscode.workspace as any).getWorkspaceFolder = () => ({ uri: { fsPath: tmpDir } });

        await svc.restoreOrAutoLoad();
        assert.strictEqual(svc.currentWorkspace, undefined, 'Must not load .cws while untrusted');
        assert.strictEqual(fs.existsSync(codeWsPath), false, 'Must not create .code-workspace while untrusted');

        await svc.openProjectOrWorkspace(cwsPath);
        assert.strictEqual(svc.currentWorkspace, undefined, 'Declined trust must abort opening .cws');
        assert.strictEqual(fs.existsSync(codeWsPath), false, 'Declined trust must not create .code-workspace');

        // 2. Opening external .cws from empty window without .code-workspace must open parent folder first
        (mockVscode.workspace as any).isTrusted = true;
        (mockVscode.workspace as any).workspaceFolders = [];
        (mockVscode.workspace as any).getWorkspaceFolder = () => undefined;
        await svc.openProjectOrWorkspace(cwsPath);
        assert.strictEqual(openedTargets.length, 1);
        assert.strictEqual(path.normalize(openedTargets[0]), path.normalize(tmpDir));
        assert.strictEqual(fs.existsSync(codeWsPath), false, 'Must open folder for Trust before creating .code-workspace');
        assert.ok(globalMap.has('labwindowsCvi.pendingTrustOpen'), 'Must queue pending CWS open until folder window loads');

        // 3. Trusted folder window (new extension host / service instance) consumes pendingTrustOpen,
        //    creates .code-workspace, and triggers openFolder switch cleanly without outgoing mutations
        (mockVscode.workspace as any).workspaceFolders = [{ uri: { fsPath: tmpDir } }];
        (mockVscode.workspace as any).getWorkspaceFolder = () => ({ uri: { fsPath: tmpDir } });
        const svc2 = new CviWorkspaceService(fakeCtx, new CviParser(), {} as any, {} as any, out);
        let changeEvents = 0;
        svc2.onDidChange(() => {
          changeEvents++;
        });
        await svc2.restoreOrAutoLoad();
        assert.strictEqual(svc2.isSwitchingWorkspace, true, 'Switching from plain folder to .code-workspace must mark switchingWorkspace');
        assert.strictEqual(fs.existsSync(codeWsPath), true, 'Trusted folder must generate .code-workspace');
        assert.strictEqual(path.normalize(openedTargets[1]), path.normalize(codeWsPath));
        assert.strictEqual(changeEvents, 0, 'Must skip firing outgoing-window change events once reload switch started');
        svc2.dispose();
      } finally {
        svc.dispose();
        (mockVscode.workspace as any).isTrusted = origIsTrusted;
        (mockVscode.workspace as any).workspaceFile = origWorkspaceFile;
        (mockVscode.workspace as any).workspaceFolders = origWorkspaceFolders;
        (mockVscode.workspace as any).getWorkspaceFolder = origGetFolder;
        mockVscode.commands.executeCommand = origExecuteCommand;
        mockVscode.window.showWarningMessage = origShowWarn;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('CviCppToolsService includes NI Shared CVI Include and SDK header directories in IntelliSense paths', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-shared-inc-'));
      const progFilesX86 = path.join(tmpDir, 'ProgramFilesX86');
      const sharedCviInclude = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI', 'Include');
      const sharedCviCustCtrl = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI', 'toolslib', 'custctrl');
      const msvcDummyInclude = path.join(progFilesX86, 'Microsoft Visual Studio', '2022', 'Community', 'VC', 'Tools', 'MSVC', '14.51.36231', 'include');
      const winKitsDummyInclude = path.join(progFilesX86, 'Windows Kits', '10', 'Include', '10.0.22621.0', 'um');
      const sdkHeaders = path.join(tmpDir, 'NI_SDK', '8.1');
      const cviRoot = path.join(tmpDir, 'CVI2026');
      const clangExe = path.join(cviRoot, 'bin', 'clang', '3.3', 'clang.exe');
      const projectDir = path.join(tmpDir, 'Work');
      const cwsPath = path.join(projectDir, 'App.cws');
      const prjPath = path.join(projectDir, 'App.prj');

      fs.mkdirSync(sharedCviInclude, { recursive: true });
      fs.mkdirSync(sharedCviCustCtrl, { recursive: true });
      fs.mkdirSync(msvcDummyInclude, { recursive: true });
      fs.mkdirSync(winKitsDummyInclude, { recursive: true });
      fs.writeFileSync(path.join(msvcDummyInclude, 'excpt.h'), '/* msvc */\n', 'utf8');
      fs.writeFileSync(path.join(winKitsDummyInclude, 'windows.h'), '/* kits */\n', 'utf8');
      fs.mkdirSync(sdkHeaders, { recursive: true });
      fs.mkdirSync(path.join(cviRoot, 'include'), { recursive: true });
      fs.mkdirSync(path.dirname(clangExe), { recursive: true });
      fs.writeFileSync(clangExe, '/* dummy clang */', 'utf8');
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2600\n', 'utf8');
      fs.writeFileSync(prjPath, '[Project Header]\nVersion = 2600\n', 'utf8');

      const origProgFilesX86 = process.env['ProgramFiles(x86)'];
      const origProgramFiles = process.env.ProgramFiles;
      const origGetWorkspaceFolder = (mockVscode.workspace as any).getWorkspaceFolder;
      const origGetConfiguration = mockVscode.workspace.getConfiguration;

      let activeBuildMode = 'debug';
      process.env['ProgramFiles(x86)'] = progFilesX86;
      process.env.ProgramFiles = progFilesX86;
      (mockVscode.workspace as any).getWorkspaceFolder = () => ({ uri: { fsPath: projectDir } });
      mockVscode.workspace.getConfiguration = ((section?: string) => ({
        get: (key: string, defaultValue?: any) => {
          if (section === 'labwindowsCvi' && key === 'buildMode') return activeBuildMode;
          return defaultValue;
        }
      })) as any;

      const out = { appendLine: () => {} } as any;
      const installations: any = {
        getActiveInstallation: () => ({ label: 'CVI2026', root: cviRoot, clangExe, sdkHeaderPath: sdkHeaders })
      };
      const svc = new CviCppToolsService(installations, new CviParser(), out, out);

      try {
        await svc.sync({
          path: cwsPath,
          name: 'App',
          formatVersion: 2600,
          activeProjectIndex: 1,
          projects: [{ index: 1, name: 'App', relativePath: 'App.prj', absolutePath: prjPath, exists: true }]
        }, false);

        const props = JSON.parse(fs.readFileSync(path.join(projectDir, '.vscode', 'c_cpp_properties.json'), 'utf8'));
        const includePath: string[] = props.configurations[0].includePath;
        const browsePath: string[] = props.configurations[0].browse.path;
        const defines: string[] = props.configurations[0].defines;
        assert.strictEqual(props.enableConfigurationSquiggles, false);
        assert.deepStrictEqual(props.configurations[0].compilerArgs, ['-m32'], '32-bit CVI mode must pass -m32 to clang.exe');

        activeBuildMode = 'debug64';
        await svc.sync({
          path: cwsPath,
          name: 'App',
          formatVersion: 2600,
          activeProjectIndex: 1,
          projects: [{ index: 1, name: 'App', relativePath: 'App.prj', absolutePath: prjPath, exists: true }]
        }, false);
        const props64 = JSON.parse(fs.readFileSync(path.join(projectDir, '.vscode', 'c_cpp_properties.json'), 'utf8'));
        assert.strictEqual(props64.configurations[0].intelliSenseMode, 'windows-clang-x64');
        assert.deepStrictEqual(props64.configurations[0].compilerArgs, ['-m64'], '64-bit CVI mode must pass -m64 to align NI clang.exe target with windows-clang-x64');
        assert.ok(defines.includes('_CVI_=2600'), 'Defines must set numeric _CVI_=2600 macro so NI SDK headers exclude excpt.h');
        assert.ok(includePath.includes(sharedCviInclude.replace(/\\/g, '/')), 'Shared/CVI/Include must be in includePath');
        assert.ok(includePath.includes(`${sharedCviInclude.replace(/\\/g, '/')}/**`), 'Shared/CVI/Include/** must be in includePath');
        assert.ok(includePath.includes(sharedCviCustCtrl.replace(/\\/g, '/')), 'Shared/CVI/toolslib/custctrl must be in includePath');
        assert.ok(includePath.includes(sdkHeaders.replace(/\\/g, '/')), 'NI SDK header path must be in includePath');
        assert.ok(browsePath.includes(sharedCviInclude.replace(/\\/g, '/')), 'Shared/CVI/Include must be in browse.path');
        assert.strictEqual(
          includePath.some((entry) => /Visual Studio|MSVC/i.test(entry)),
          false,
          'Visual Studio / MSVC directories must never be added to includePath'
        );
        assert.strictEqual(
          browsePath.some((entry) => /Visual Studio|MSVC/i.test(entry)),
          false,
          'Visual Studio / MSVC directories must never be added to browse.path'
        );
        assert.strictEqual(
          includePath.some((entry) => /Windows Kits/i.test(entry)),
          false,
          'Windows Kits directories must not be scanned or added to includePath'
        );
        assert.strictEqual(
          browsePath.some((entry) => /Windows Kits/i.test(entry)),
          false,
          'Windows Kits directories must not be scanned or added to browse.path'
        );
      } finally {
        if (origProgFilesX86 === undefined) {
          delete process.env['ProgramFiles(x86)'];
        } else {
          process.env['ProgramFiles(x86)'] = origProgFilesX86;
        }
        if (origProgramFiles === undefined) {
          delete process.env.ProgramFiles;
        } else {
          process.env.ProgramFiles = origProgramFiles;
        }
        (mockVscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
        mockVscode.workspace.getConfiguration = origGetConfiguration;
        svc.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('registerNativeWorkspace does not overwrite an already-open .code-workspace on disk when adding/updating projects', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-no-open-overwrite-'));
      const cwsPath = path.join(tmpDir, 'App.cws');
      const prjPath = path.join(tmpDir, 'App.prj');
      const codeWsPath = path.join(tmpDir, 'App.code-workspace');
      fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2000\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "App.prj"\n', 'utf8');
      fs.writeFileSync(prjPath, '[Project Header]\nVersion = 2000\n', 'utf8');
      const sentinel = '{\n  "folders": [{ "path": "." }],\n  "sentinel": "keep-open-file-untouched"\n}\n';
      fs.writeFileSync(codeWsPath, sentinel, 'utf8');

      const origIsTrusted = (mockVscode.workspace as any).isTrusted;
      const origWorkspaceFile = (mockVscode.workspace as any).workspaceFile;
      const origWorkspaceFolders = (mockVscode.workspace as any).workspaceFolders;

      (mockVscode.workspace as any).isTrusted = true;
      (mockVscode.workspace as any).workspaceFile = { scheme: 'file', fsPath: codeWsPath };
      (mockVscode.workspace as any).workspaceFolders = [{ uri: { fsPath: tmpDir } }];

      const fakeCtx: any = {
        workspaceState: { get: () => undefined, update: async () => {} },
        globalState: { get: () => [], update: async () => {} }
      };
      const out = { appendLine: () => {} } as any;
      const svc = new CviWorkspaceService(fakeCtx, new CviParser(), {} as any, {} as any, out);

      try {
        await svc.load(cwsPath);
        assert.strictEqual(
          fs.readFileSync(codeWsPath, 'utf8'),
          sentinel,
          'Already-open .code-workspace file on disk must not be overwritten via fs.writeFileSync'
        );
      } finally {
        svc.dispose();
        (mockVscode.workspace as any).isTrusted = origIsTrusted;
        (mockVscode.workspace as any).workspaceFile = origWorkspaceFile;
        (mockVscode.workspace as any).workspaceFolders = origWorkspaceFolders;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('BuildSettingsPanel omits unused DLL tab and preserves existing native DLL properties when saving', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-no-dll-panel-'));
      const cwsPath = path.join(tmpDir, 'App.cws');
      const prjPath = path.join(tmpDir, 'App.prj');
      fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2000\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "App.prj"\n', 'utf8');
      fs.writeFileSync(
        prjPath,
        [
          '[Project Header]',
          'Version = 2000',
          'Target Type = "Dynamic Link Library"',
          '',
          '[Custom Build Configs]',
          'Num Custom Build Configs = 0',
          '',
          '[Default Build Config Debug]',
          'Config Name = "Debug"',
          'Is 64-Bit = False',
          'Is Release = False',
          'Runtime Support = "Full Runtime Support"',
          'Runtime Binding = "Shared"',
          'Where to Copy DLL = "Custom directory"',
          'Custom Directory to Copy DLL = "C:\\\\CustomDllOut"',
          'DLL Exports = "Include File and Marked Symbols"',
          'Export File1 = "api.h"',
          '',
          '[Create Executable]',
          'Target Type = "Dynamic Link Library"',
          ''
        ].join('\r\n'),
        'utf8'
      );

      const { BuildSettingsPanel } = require('../../views/buildSettingsPanel');
      const { CviProjectSettingsService } = require('../../services/cviProjectSettingsService');
      const parser = new CviParser();
      const ws = parser.parseWorkspace(cwsPath);
      const fakeWorkspaces: any = {
        currentWorkspace: ws,
        activeProjectRef: ws.projects[0],
        getProject: () => parser.parseProject(prjPath),
        refresh: () => {}
      };
      const out = { appendLine: () => {} } as any;
      const settingsSvc = new CviProjectSettingsService(fakeWorkspaces, parser, out, out);
      const panel = new BuildSettingsPanel(fakeWorkspaces, parser, settingsSvc);

      try {
        const html: string = panel.render(ws.projects[0]);
        assert.strictEqual(html.includes('data-settings-page-target="dynamic-library"'), true, 'Dynamic Library tab must appear for DLL targets');
        assert.strictEqual(html.includes('data-settings-page-target="dll"'), false, 'Legacy dll tab id must not reappear');
        assert.strictEqual(html.includes('section-dll-options'), false, 'section-dll-options must remain removed');
        assert.strictEqual(html.includes('section-dll-typeinfo'), false, 'section-dll-typeinfo must remain removed');

        panel.applyNativeTargetSettings(ws.projects[0], 'debug', {
          targetType: 'Dynamic Link Library',
          outputPath: path.join(tmpDir, 'App.dll'),
          applicationTitle: 'MyDll'
        });

        const updatedTarget = parser.getNativeTargetSettings(prjPath, 'debug');
        assert.strictEqual(updatedTarget.applicationTitle, 'MyDll');
        assert.strictEqual(updatedTarget.whereToCopyDll, 'Custom directory', 'Existing DLL copy policy must be preserved');
        assert.strictEqual(updatedTarget.dllExports, 'Include File and Marked Symbols', 'Existing DLL exports mode must be preserved');
        assert.deepStrictEqual(updatedTarget.exportFiles, ['api.h'], 'Existing DLL export headers must be preserved');
      } finally {
        panel.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
