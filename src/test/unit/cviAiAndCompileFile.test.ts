import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviParser } from '../../model/cviParser';
import { CviNinjaGenerator } from '../../services/cviNinjaGenerator';
import { buildSanitizedToolchainInfo } from '../../utils/cviToolchainInfo';
import { parseCviCliArgs, runCviCli } from '../../cli/cviCli';
import { CviWorkspaceService } from '../../services/cviWorkspaceService';

describe('Compile File, AI Toolchain Info & Standalone CLI Unit Tests', () => {
  test('buildSanitizedToolchainInfo includes project defines, configuration macros, and never exposes process.env secrets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_tc_info_'));
    const prjPath = path.join(tmpDir, 'MyApp.prj');
    const cPath = path.join(tmpDir, 'main.c');
    fs.writeFileSync(cPath, 'int main(void) { return 0; }\n');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Default Build Config Debug64]',
        'Generate Map File = False',
        'Compiler Defines = "/DMY_CUSTOM_CONST=7 /DFOR_TEST"',
        '[File 0001]',
        'File Type = "CSource"',
        `Path Line0001 = "${cPath.replace(/\\/g, '\\\\')}"`,
        'Exclude = False',
        'Compile Into Object File = True'
      ].join('\n'),
      'utf8'
    );

    const prevSecret = process.env.CVI_TEST_SUPER_SECRET_TOKEN;
    process.env.CVI_TEST_SUPER_SECRET_TOKEN = 'DO_NOT_LEAK_THIS_TOKEN';

    try {
      const parser = new CviParser();
      const info = buildSanitizedToolchainInfo({
        parser,
        extensionRoot: path.resolve(__dirname, '../../..'),
        installation: {
          root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
          label: 'CVI2020',
          version: '2020',
          clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\clang\\3.3\\clang.exe',
          compileExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\compile.exe',
          source: 'scan'
        },
        buildEngine: 'ninja',
        buildMode: 'debug64',
        projectPath: prjPath,
        workspaceProjects: [{ name: 'MyApp', absolutePath: prjPath, targetType: 'Executable', exists: true }]
      });

      const jsonText = JSON.stringify(info);
      assert.ok(!jsonText.includes('DO_NOT_LEAK_THIS_TOKEN'), 'Toolchain summary must NEVER leak process.env values');
      assert.ok(!jsonText.includes('CVI_TEST_SUPER_SECRET_TOKEN'), 'Toolchain summary must NEVER expose env variable names');
      assert.strictEqual(info.is64Bit, true);
      assert.strictEqual(info.isRelease, false);
      assert.strictEqual(info.cli?.command, 'cvi-build');
      assert.ok(info.project?.defines.some((d) => d.includes('MY_CUSTOM_CONST=7')));
      assert.ok(info.project?.predefinedMacros.includes('-D_NI_x64_="1"'));
      assert.ok(info.project?.predefinedMacros.includes('-D_CVI_DEBUG_="1"'));
      assert.ok(info.project?.predefinedMacros.includes('-DMY_CUSTOM_CONST="7"'));
    } finally {
      if (prevSecret === undefined) {
        delete process.env.CVI_TEST_SUPER_SECRET_TOKEN;
      } else {
        process.env.CVI_TEST_SUPER_SECRET_TOKEN = prevSecret;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CviNinjaGenerator.buildSingleFileClangCommand preserves all /D project defines and configuration macros', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_single_clang_'));
    const prjPath = path.join(tmpDir, 'SingleTest.prj');
    const cPath = path.join(tmpDir, 'helper.c');
    const outDir = path.join(tmpDir, '.build', 'release64');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(cPath, 'int helper(void) { return 1; }\n');

    try {
      const parser = new CviParser();
      const generator = new CviNinjaGenerator(parser);
      const genOpts = {
        projectRef: { index: 0, name: 'SingleTest', relativePath: 'SingleTest.prj', absolutePath: prjPath, exists: true },
        project: {
          name: 'SingleTest',
          path: prjPath,
          targetType: 'Dynamic Link Library' as const,
          folders: [],
          files: [],
          includePaths: [tmpDir]
        },
        installation: {
          root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
          label: 'CVI2020',
          version: '2020',
          clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\clang\\3.3\\clang.exe',
          source: 'scan' as const
        },
        buildMode: 'release64' as const,
        effectiveConfig: {
          mode: 'release64' as const,
          displayLabel: 'Release x64',
          is64Bit: true,
          isRelease: true
        },
        outputDir: outDir,
        finalTargetPath: path.join(tmpDir, 'SingleTest64.dll'),
        compilerDefines: '/DPROJ_FLAG=42 /DENABLE_X'
      };

      const cmd = generator.buildSingleFileClangCommand(cPath, path.join(outDir, 'helper.obj'), genOpts);
      assert.ok(cmd.clangExe.toLowerCase().endsWith('clang.exe'));
      assert.ok(cmd.args.includes('@CC_options.txt'));
      assert.ok(cmd.args.includes('@CC_no_dep_options.txt'));
      assert.ok(cmd.args.includes('@CC_single_file_defines.txt'));
      assert.strictEqual(cmd.args.includes('-g'), false, 'Release mode must not pass -g');

      const rsp = fs.readFileSync(path.join(outDir, 'CC_single_file_defines.txt'), 'utf8');
      assert.ok(rsp.includes('-D_NI_x64_="1"'), 'Must include 64-bit macro');
      assert.ok(rsp.includes('-DNDEBUG="1"'), 'Must include Release NDEBUG macro');
      assert.ok(rsp.includes('-D_CVI_DLL_="1"'), 'Must include DLL target macro');
      assert.ok(rsp.includes('-DPROJ_FLAG="42"'), 'Must include project /D defines');
      assert.ok(rsp.includes('-DENABLE_X="1"'), 'Must include project flag defines');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('parseCviCliArgs and runCviCli toolchain --json support relative paths safely', async () => {
    const parsed = parseCviCliArgs(['compile', 'src/main.c', '--project', 'MTX', '--config', 'debug64', '--json']);
    assert.strictEqual(parsed.command, 'compile');
    assert.strictEqual(parsed.file, 'src/main.c');
    assert.strictEqual(parsed.project, 'MTX');
    assert.strictEqual(parsed.config, 'debug64');
    assert.strictEqual(parsed.json, true);

    const parsedBuild = parseCviCliArgs(['build', '--rebuild', '--project-only']);
    assert.strictEqual(parsedBuild.command, 'build');
    assert.strictEqual(parsedBuild.rebuild, true);
    assert.strictEqual(parsedBuild.projectOnly, true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_cli_tc_'));
    const prjPath = path.join(tmpDir, 'CliDemo.prj');
    fs.writeFileSync(
      prjPath,
      ['[Project Header]', 'Version = 2000', 'Target Type = "Executable"', '[Compiler Defines]', 'Compiler Defines = "/DCLI_DEF=9"'].join('\n'),
      'utf8'
    );
    fs.mkdirSync(path.join(tmpDir, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.vscode', 'settings.json'), JSON.stringify({ 'labwindowsCvi.buildMode': 'debug' }), 'utf8');

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      chunks.push(String(chunk));
      return true;
    };

    try {
      const exitCode = await runCviCli(['toolchain', '--project', 'CliDemo.prj', '--json'], tmpDir);
      assert.strictEqual(exitCode, 0);
      const outputJson = JSON.parse(chunks.join(''));
      assert.strictEqual(outputJson.buildEngine, 'ninja');
      assert.ok(outputJson.bundledTools.ninjaExe, 'Bundled ninja.exe should be discovered by CLI');
    } finally {
      (process.stdout as any).write = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CviWorkspaceService.findProjectOwningFile selects library owning source file over active executable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_own_prj_'));
    const appDir = path.join(tmpDir, 'App');
    const libDir = path.join(tmpDir, 'MyLib');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });

    const appC = path.join(appDir, 'app.c');
    const libC = path.join(libDir, 'lib.c');
    fs.writeFileSync(appC, 'int main(void) { return 0; }\n');
    fs.writeFileSync(libC, 'int libfn(void) { return 1; }\n');

    const appPrj = path.join(appDir, 'App.prj');
    const libPrj = path.join(libDir, 'MyLib.prj');
    fs.writeFileSync(
      appPrj,
      ['[Project Header]', 'Version = 2000', 'Target Type = "Executable"', '[File 0001]', 'File Type = "CSource"', `Path Line0001 = "${appC.replace(/\\/g, '\\\\')}"`, 'Exclude = False', 'Compile Into Object File = True'].join('\n')
    );
    fs.writeFileSync(
      libPrj,
      ['[Project Header]', 'Version = 2000', 'Target Type = "Static Library"', '[File 0001]', 'File Type = "CSource"', `Path Line0001 = "${libC.replace(/\\/g, '\\\\')}"`, 'Exclude = False', 'Compile Into Object File = True'].join('\n')
    );

    const cwsPath = path.join(tmpDir, 'ws.cws');
    fs.writeFileSync(
      cwsPath,
      [
        '[Workspace Header]',
        'Version = 2000',
        'Number of Projects = 2',
        'Active Project = 1',
        'Project 0001 = "App/App.prj"',
        'Project 0002 = "MyLib/MyLib.prj"'
      ].join('\n')
    );

    const origOnSave = (vscode.workspace as any).onDidSaveTextDocument;
    const origOnFolders = (vscode.workspace as any).onDidChangeWorkspaceFolders;
    (vscode.workspace as any).onDidSaveTextDocument = () => ({ dispose: () => {} });
    (vscode.workspace as any).onDidChangeWorkspaceFolders = () => ({ dispose: () => {} });

    try {
      const parser = new CviParser();
      const mockCtx = {
        workspaceState: { get: (_k: string, d?: unknown) => d, update: async () => {} },
        globalState: { get: (_k: string, d?: unknown) => d, update: async () => {} }
      } as any;
      const mockOut = { appendLine: () => {} } as any;
      const wsService = new CviWorkspaceService(mockCtx, parser, { getActiveInstallation: () => undefined, getKnownInstallations: () => [] } as any, {} as any, mockOut);
      (wsService as any).workspace = parser.parseWorkspace(cwsPath);

      const owner = wsService.findProjectOwningFile('MyLib/lib.c');
      assert.strictEqual(owner?.name, 'MyLib', 'Must select MyLib.prj as owner of MyLib/lib.c rather than active App.prj');
    } finally {
      (vscode.workspace as any).onDidSaveTextDocument = origOnSave;
      (vscode.workspace as any).onDidChangeWorkspaceFolders = origOnFolders;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
