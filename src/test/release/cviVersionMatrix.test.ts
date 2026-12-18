import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { mockVscode } from '../setup';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { resolveCviVersionProfile } from '../../model/cviVersionProfile';
import { parseResourceDump } from '../../model/cviResourceModel';
import { resolveDllImportLibPaths } from '../../model/cviTargetSettings';
import { resolveStaticLibraryMsvcPaths } from '../../utils/pathUtils';
import {
  createReleaseHarness,
  findAnchorLine,
  findInstallationForVersion,
  getProjectConfigurations,
  getSelectedVersionSpecs,
  HeadlessGdbMiSession,
  inspectBinaryArchitecture,
  inspectPeSubsystem,
  prepareVersionSandbox,
  ProjectConfigItem,
  ReleaseHarness,
  SandboxProjectPaths,
  verifyImportLibContainsSymbol,
  VersionFixtureSpec
} from './releaseMatrixHelpers';

const ENGINES: ReadonlyArray<'ninja' | 'compileDriver'> = ['ninja', 'compileDriver'];

type MatrixTargetArchetype = 'GUI Executable' | 'Console Application' | 'Dynamic Link Library' | 'Static Library';

/**
 * Configures active installation, build engine, and target configuration in the mock workspace.
 */
function configureBuildTarget(
  harness: ReleaseHarness,
  installationRoot: string,
  engine: 'ninja' | 'compileDriver',
  cfg: ProjectConfigItem
): void {
  harness.setConfig({
    'labwindowsCvi.activeInstallation': installationRoot,
    'labwindowsCvi.installations': [installationRoot],
    'labwindowsCvi.buildEngine': engine,
    'labwindowsCvi.buildMode': cfg.mode,
    'labwindowsCvi.customBuildConfiguration': cfg.customName ?? ''
  });
}

/**
 * Verifies build output artifacts, incremental Ninja behavior, PE/COFF bitness, PE subsystem,
 * and DLL/Static-Library packaging for one project/engine/config combination.
 */
async function verifyBuildForConfig(options: {
  harness: ReleaseHarness;
  installationRoot: string;
  cwsPath: string;
  prjPath: string;
  archetype: MatrixTargetArchetype;
  engine: 'ninja' | 'compileDriver';
  cfg: ProjectConfigItem;
}): Promise<string> {
  const { harness, installationRoot, cwsPath, prjPath, archetype, engine, cfg } = options;
  await harness.workspaces.load(cwsPath);
  configureBuildTarget(harness, installationRoot, engine, cfg);

  const ok = await harness.buildService.build(true);
  assert.strictEqual(
    ok,
    true,
    `Rebuild failed for ${path.basename(prjPath)} [${archetype}] using ${engine} (${cfg.label}). Trace:\n${harness.traceOutput.rawText}`
  );

  const targetPath = harness.parser.getTargetPath(prjPath, cfg.customName || cfg.mode);
  assert.ok(targetPath && fs.existsSync(targetPath), `Target output missing for ${cfg.label}: ${targetPath}`);

  const expectedArch = cfg.is64Bit ? '64-bit' : '32-bit';
  const actualArch = inspectBinaryArchitecture(targetPath);
  assert.strictEqual(
    actualArch,
    expectedArch,
    `Expected ${expectedArch} binary for ${path.basename(targetPath)} (${cfg.label}, ${engine}), got ${actualArch}`
  );

  if (archetype === 'GUI Executable') {
    assert.strictEqual(
      inspectPeSubsystem(targetPath),
      'GUI',
      `Expected GUI PE subsystem for ${path.basename(targetPath)} (${cfg.label}, ${engine})`
    );
  } else if (archetype === 'Console Application') {
    assert.strictEqual(
      inspectPeSubsystem(targetPath),
      'Console',
      `Expected Console PE subsystem for ${path.basename(targetPath)} (${cfg.label}, ${engine})`
    );
  }

  if (engine === 'ninja' && (archetype === 'GUI Executable' || archetype === 'Console Application')) {
    harness.output.clear();
    harness.traceOutput.clear();
    const incOk = await harness.buildService.build(false);
    assert.strictEqual(incOk, true, `Incremental Ninja build failed for ${archetype} (${cfg.label})`);
  }

  if (archetype === 'Dynamic Link Library' && engine === 'ninja') {
    const projectDir = path.dirname(prjPath);
    const { destinationPaths } = resolveDllImportLibPaths(projectDir, projectDir, targetPath, cfg.is64Bit);
    for (const implib of destinationPaths) {
      assert.ok(fs.existsSync(implib), `Expected DLL import library missing at ${implib}`);
      assert.strictEqual(inspectBinaryArchitecture(implib), expectedArch, `Import lib arch mismatch: ${implib}`);
      assert.ok(
        verifyImportLibContainsSymbol(implib, 'Hello'),
        `Expected exported symbol 'Hello' in DLL import library ${implib}`
      );
    }
  }

  if (archetype === 'Static Library' && engine === 'ninja') {
    const { msvcTargetPath } = resolveStaticLibraryMsvcPaths(path.dirname(prjPath), targetPath, cfg.is64Bit);
    assert.ok(fs.existsSync(msvcTargetPath), `Expected Ninja static library MSVC copy missing at ${msvcTargetPath}`);
    assert.strictEqual(inspectBinaryArchitecture(msvcTargetPath), expectedArch, `MSVC static lib arch mismatch: ${msvcTargetPath}`);
  }

  return targetPath;
}

/**
 * Runs a GDB MI2 session using the extension's real `CviDebugLauncherService.prepareDebugConfiguration`
 * to verify DWARF symbols, F11 Step-Into, variable watch, DebugPrintf, Resource Tracking, MT dump, and runtime traps.
 */
async function verifyGuiExeDebugSession(options: {
  harness: ReleaseHarness;
  sandbox: SandboxProjectPaths;
  spec: VersionFixtureSpec;
  installationRoot: string;
  engine: 'ninja' | 'compileDriver';
  cfg: ProjectConfigItem;
  fullDiagnosticSuite: boolean;
}): Promise<void> {
  const { harness, sandbox, spec, installationRoot, engine, cfg, fullDiagnosticSuite } = options;
  await harness.workspaces.load(sandbox.exeCwsPath);
  configureBuildTarget(harness, installationRoot, engine, cfg);

  const debugConfig = await harness.debugLauncher.prepareDebugConfiguration(harness.workspaces.activeProjectRef);
  assert.ok(debugConfig, `prepareDebugConfiguration returned undefined for ${spec.versionId} ${cfg.label} (${engine})`);

  const gdbPath = debugConfig.miDebuggerPath as string;
  const miDebuggerArgs = (debugConfig.miDebuggerArgs as string) || '';
  const programPath = debugConfig.program as string;
  const cwd = debugConfig.cwd as string;
  const setupCommands: Array<{ text: string }> = debugConfig.setupCommands || [];
  const exitDumpPath = debugConfig.cviExitDumpPath as string;
  const liveDumpPath = debugConfig.cviLiveDumpPath as string;

  const bpStepIntoLine = findAnchorLine(sandbox.exeCPath, '/* BP_STEP_INTO */');
  const bpTargetEntryLine = findAnchorLine(sandbox.exeCPath, '/* BP_TARGET_ENTRY */');
  const bpWatchAfterLine = findAnchorLine(sandbox.exeCPath, '/* BP_WATCH_AFTER */');
  const bpLiveResLine = findAnchorLine(sandbox.exeCPath, '/* BP_LIVE_RESOURCES */');
  const bpMtActiveLine = findAnchorLine(sandbox.exeCPath, '/* BP_MT_ACTIVE */');
  const cBaseName = path.basename(sandbox.exeCPath);

  // 1. Basic Flow: Breakpoint, F11 Step-Into, Watch Variables, DebugPrintf, Live & Exit Resource Tracking
  const basicSession = new HeadlessGdbMiSession(gdbPath, miDebuggerArgs, programPath, cwd);
  try {
    basicSession.start();
    for (const cmd of setupCommands) {
      await basicSession.consoleExec(cmd.text);
    }
    await basicSession.send('-exec-arguments --mode=basic');

    const bp1 = await basicSession.send(`-break-insert ${cBaseName}:${bpStepIntoLine}`);
    assert.strictEqual(bp1.className, 'done', `Failed inserting BP_STEP_INTO: ${bp1.raw}`);
    const bp2 = await basicSession.send(`-break-insert ${cBaseName}:${bpWatchAfterLine}`);
    assert.strictEqual(bp2.className, 'done', `Failed inserting BP_WATCH_AFTER: ${bp2.raw}`);
    const bp3 = await basicSession.send(`-break-insert ${cBaseName}:${bpLiveResLine}`);
    assert.strictEqual(bp3.className, 'done', `Failed inserting BP_LIVE_RESOURCES: ${bp3.raw}`);

    const runRes = await basicSession.send('-exec-run');
    assert.strictEqual(runRes.className, 'running');

    const stop1 = await basicSession.waitForStop();
    assert.strictEqual(stop1.reason, 'breakpoint-hit', `Expected BP_STEP_INTO stop, got: ${stop1.raw}`);
    assert.strictEqual(stop1.line, bpStepIntoLine);

    // F11 Step-Into indirect function pointer call
    await basicSession.send('-exec-step');
    const stepStop = await basicSession.waitForStop();
    assert.strictEqual(
      stepStop.func,
      'cvi_diag_compute_target',
      `F11 Step-Into should enter cvi_diag_compute_target, got: ${stepStop.raw}`
    );
    assert.ok(
      stepStop.line !== undefined && stepStop.line >= bpTargetEntryLine - 2 && stepStop.line <= bpTargetEntryLine,
      `Expected F11 Step-Into inside cvi_diag_compute_target (${bpTargetEntryLine - 2}..${bpTargetEntryLine}), got line ${stepStop.line}`
    );

    // Continue to Watch anchor and inspect primitives, struct, array, static
    await basicSession.send('-exec-continue');
    const watchStop = await basicSession.waitForStop();
    assert.strictEqual(watchStop.reason, 'breakpoint-hit', `Expected BP_WATCH_AFTER stop, got: ${watchStop.raw}`);
    assert.strictEqual(watchStop.line, bpWatchAfterLine);

    const localsRes = await basicSession.send('-stack-list-variables --all-values');
    assert.strictEqual(localsRes.className, 'done', `Failed -stack-list-variables: ${localsRes.raw}`);
    assert.ok(localsRes.raw.includes('name="counter"'), `Missing local 'counter' in ${localsRes.raw}`);
    assert.ok(localsRes.raw.includes('name="pkt"'), `Missing struct 'pkt' in ${localsRes.raw}`);
    assert.ok(localsRes.raw.includes('name="samples"'), `Missing array 'samples' in ${localsRes.raw}`);

    const pktIdRes = await basicSession.send('-data-evaluate-expression pkt.id');
    assert.ok(pktIdRes.raw.includes('value="37"'), `Expected pkt.id == 37, got: ${pktIdRes.raw}`);
    const pktTagRes = await basicSession.send('-data-evaluate-expression pkt.tag');
    assert.ok(pktTagRes.raw.includes('CVI_OK'), `Expected pkt.tag == CVI_OK, got: ${pktTagRes.raw}`);
    const staticRes = await basicSession.send('-data-evaluate-expression s_moduleCounter');
    assert.ok(staticRes.raw.includes('value="101"'), `Expected s_moduleCounter == 101, got: ${staticRes.raw}`);

    // Continue to live resource checkpoint and dump live resources
    await basicSession.send('-exec-continue');
    const liveStop = await basicSession.waitForStop();
    assert.strictEqual(liveStop.reason, 'breakpoint-hit', `Expected BP_LIVE_RESOURCES stop, got: ${liveStop.raw}`);
    assert.strictEqual(liveStop.line, bpLiveResLine);

    if (fs.existsSync(liveDumpPath)) {
      fs.unlinkSync(liveDumpPath);
    }
    await basicSession.consoleExec(`cvi_dump_resources "${liveDumpPath}"`);
    assert.ok(fs.existsSync(liveDumpPath), `Live resource dump file was not created at ${liveDumpPath}`);
    const liveSnap = parseResourceDump(fs.readFileSync(liveDumpPath, 'utf8'), sandbox.exeDir, sandbox.exeCPath);
    assert.ok(
      liveSnap.items.some((it) => it.category === 'memory' && it.sizeBytes === 256),
      `Expected live 256-byte malloc in resource dump, got: ${JSON.stringify(liveSnap.items)}`
    );
    assert.ok(
      !liveSnap.items.some((it) => it.category === 'memory' && (it.sizeBytes === 51 || it.sizeBytes === 65)),
      `Unexpected 51/65-byte phantom leak in live dump: ${JSON.stringify(liveSnap.items)}`
    );
    const trackedMalloc = liveSnap.items.find((it) => it.category === 'memory' && it.sizeBytes === 256);
    assert.ok(
      trackedMalloc && trackedMalloc.stackFrames?.some((f) => f.functionName.includes('cvi_diag_exercise_resources')),
      `Expected valid call stack frame for live allocation, got: ${JSON.stringify(trackedMalloc?.stackFrames)}`
    );

    // Continue to clean exit
    await basicSession.send('-exec-continue');
    const exitStop = await basicSession.waitForStop();
    assert.ok(
      exitStop.reason === 'exited-normally' || exitStop.reason === 'exited',
      `Expected normal program exit, got: ${exitStop.raw}`
    );

    assert.ok(
      /\[CVI_DEBUG_PRINTF\]\s+CVI_DIAG_PRINTF_\d+_(x86|x64)_DEBUG_OK/.test(basicSession.consoleOutput),
      `Missing expected [CVI_DEBUG_PRINTF] output. Console:\n${basicSession.consoleOutput}`
    );
    assert.ok(
      basicSession.consoleOutput.includes('[CVI_RESOURCE_TRACKING_STATE] 1'),
      `Missing [CVI_RESOURCE_TRACKING_STATE] 1 event. Console:\n${basicSession.consoleOutput}`
    );

    if (fs.existsSync(exitDumpPath)) {
      const exitSnap = parseResourceDump(fs.readFileSync(exitDumpPath, 'utf8'), sandbox.exeDir, sandbox.exeCPath);
      const userMemLeaks = exitSnap.items.filter((it) => it.category === 'memory' && it.sizeBytes === 256);
      assert.strictEqual(
        userMemLeaks.length,
        0,
        `Expected zero 256-byte leaks in --mode=basic exit dump, found: ${JSON.stringify(userMemLeaks)}`
      );
    }
  } finally {
    await basicSession.close();
  }

  if (!fullDiagnosticSuite) {
    return;
  }

  // 2. Intentional Leak Verification (--mode=leak)
  if (fs.existsSync(exitDumpPath)) {
    fs.unlinkSync(exitDumpPath);
  }
  const leakSession = new HeadlessGdbMiSession(gdbPath, miDebuggerArgs, programPath, cwd);
  try {
    leakSession.start();
    for (const cmd of setupCommands) {
      await leakSession.consoleExec(cmd.text);
    }
    await leakSession.send('-exec-arguments --mode=leak');
    await leakSession.send('-exec-run');
    const leakExit = await leakSession.waitForStop();
    assert.ok(
      leakExit.reason === 'exited-normally' || leakExit.reason === 'exited',
      `Expected normal exit in --mode=leak, got: ${leakExit.raw}`
    );
    assert.ok(fs.existsSync(exitDumpPath), `Exit leak dump missing in --mode=leak at ${exitDumpPath}`);
    const leakSnap = parseResourceDump(fs.readFileSync(exitDumpPath, 'utf8'), sandbox.exeDir, sandbox.exeCPath);
    assert.ok(
      leakSnap.items.some((it) => it.category === 'memory' && it.sizeBytes === 256),
      `Expected intentional 256-byte leak in exit dump, got: ${JSON.stringify(leakSnap.items)}`
    );
  } finally {
    await leakSession.close();
  }

  // 3. Multi-threaded Resource Dump Safety (--mode=multithread)
  const mtSession = new HeadlessGdbMiSession(gdbPath, miDebuggerArgs, programPath, cwd);
  try {
    mtSession.start();
    for (const cmd of setupCommands) {
      await mtSession.consoleExec(cmd.text);
    }
    await mtSession.send('-exec-arguments --mode=multithread');
    await mtSession.send(`-break-insert ${cBaseName}:${bpMtActiveLine}`);
    await mtSession.send('-exec-run');
    const mtStop = await mtSession.waitForStop();
    assert.strictEqual(mtStop.reason, 'breakpoint-hit', `Expected BP_MT_ACTIVE stop, got: ${mtStop.raw}`);

    if (fs.existsSync(liveDumpPath)) {
      fs.unlinkSync(liveDumpPath);
    }
    await mtSession.consoleExec(`cvi_dump_resources "${liveDumpPath}"`);
    assert.ok(fs.existsSync(liveDumpPath), `Multithread live dump missing at ${liveDumpPath}`);

    await mtSession.send('-exec-continue');
    const mtExit = await mtSession.waitForStop();
    assert.strictEqual(mtExit.reason, 'exited-normally', `Multithread target crashed or did not exit cleanly: ${mtExit.raw}`);
  } finally {
    await mtSession.close();
  }

  // 4. Runtime Error Trap Verification (--mode=runtime-err)
  const rteSession = new HeadlessGdbMiSession(gdbPath, miDebuggerArgs, programPath, cwd);
  try {
    rteSession.start();
    for (const cmd of setupCommands) {
      await rteSession.consoleExec(cmd.text);
    }
    await rteSession.send('-exec-arguments --mode=runtime-err');
    await rteSession.send('-exec-run');
    const rteStop = await rteSession.waitForStop(15000);
    assert.strictEqual(
      rteStop.reason,
      'breakpoint-hit',
      `Expected runtime error trap pause without modal dialog, got: ${rteStop.raw}`
    );
    assert.ok(
      rteSession.consoleOutput.includes('[CVI_RUNTIME_ERROR]'),
      `Expected [CVI_RUNTIME_ERROR] banner from cvi_install_runtime_traps. Console:\n${rteSession.consoleOutput}`
    );
    // Resuming after the runtime error pause must NEVER open NI's legacy modal dialog.
    await rteSession.send('-exec-continue');
    await rteSession.waitForStop(15000);
    assert.ok(
      rteSession.consoleOutput.includes('[CVI_RUNTIME_ERROR_DIALOG_SUPPRESSED]'),
      `Expected legacy NI modal dialog suppressor to fire on Continue. Console:\n${rteSession.consoleOutput}`
    );
  } finally {
    await rteSession.close();
  }
}

/**
 * Runs a GDB MI2 smoke session against an official Console Application binary (`con_YYYY`),
 * verifying breakpoint at `main`, `argc` inspection, and clean exit.
 */
async function verifyConsoleDebugSession(options: {
  harness: ReleaseHarness;
  sandbox: SandboxProjectPaths;
  spec: VersionFixtureSpec;
  installationRoot: string;
  cfg: ProjectConfigItem;
}): Promise<void> {
  const { harness, sandbox, spec, installationRoot, cfg } = options;
  await harness.workspaces.load(sandbox.conCwsPath);
  configureBuildTarget(harness, installationRoot, 'ninja', cfg);

  const debugConfig = await harness.debugLauncher.prepareDebugConfiguration(harness.workspaces.activeProjectRef);
  assert.ok(debugConfig, `prepareDebugConfiguration failed for Console ${spec.versionId} ${cfg.label}`);

  const gdbPath = debugConfig.miDebuggerPath as string;
  const miDebuggerArgs = (debugConfig.miDebuggerArgs as string) || '';
  const programPath = debugConfig.program as string;
  const cwd = debugConfig.cwd as string;
  const setupCommands: Array<{ text: string }> = debugConfig.setupCommands || [];

  const mainCheckLine = findAnchorLine(sandbox.conCPath, 'if (argc < 2');
  const conCBaseName = path.basename(sandbox.conCPath);

  const session = new HeadlessGdbMiSession(gdbPath, miDebuggerArgs, programPath, cwd);
  try {
    session.start();
    for (const cmd of setupCommands) {
      await session.consoleExec(cmd.text);
    }
    await session.send('-exec-arguments --ok');
    const bp = await session.send(`-break-insert ${conCBaseName}:${mainCheckLine}`);
    assert.strictEqual(bp.className, 'done', `Failed inserting console breakpoint: ${bp.raw}`);
    await session.send('-exec-run');

    const stop = await session.waitForStop();
    assert.strictEqual(stop.reason, 'breakpoint-hit', `Expected console breakpoint stop, got: ${stop.raw}`);
    assert.strictEqual(stop.line, mainCheckLine);

    const argcRes = await session.send('-data-evaluate-expression argc');
    assert.ok(argcRes.raw.includes('value="2"'), `Expected argc == 2 in console debug, got: ${argcRes.raw}`);

    await session.send('-exec-continue');
    const exitStop = await session.waitForStop();
    assert.ok(
      exitStop.reason === 'exited-normally' || exitStop.reason === 'exited',
      `Expected clean exit in console debug, got: ${exitStop.raw}`
    );
  } finally {
    await session.close();
  }
}

describe('LabWindows/CVI Multi-Version Pre-Release Matrix (2015, 2017, 2019, 2020, 2026)', () => {
  const specs = getSelectedVersionSpecs();

  for (const spec of specs) {
    describe(`CVI ${spec.versionId} (${spec.numericVersion})`, () => {
      test('Discovery, build matrix (GUI EXE/Console/DLL/LIB x Ninja/compile.exe x all configs), and GDB debug verification', async (t) => {
        const harness = createReleaseHarness(path.join(os.tmpdir(), `cvi-rel-storage-${spec.versionId}`));
        let sandbox: SandboxProjectPaths | undefined;

        try {
          const allInstallations = harness.installations.scanInstallations();
          const installation = findInstallationForVersion(allInstallations, spec.versionId);
          if (!installation) {
            t.skip(`CVI ${spec.versionId} is not installed on this machine.`);
            return;
          }

          assert.ok(installation.compileExe, `compile.exe missing for CVI ${spec.versionId}`);
          assert.ok(installation.clangCcExe, `clang.exe missing for CVI ${spec.versionId}`);
          assert.ok(installation.cvilinkExe, `cvilink.exe missing for CVI ${spec.versionId}`);

          sandbox = prepareVersionSandbox(spec, installation);

          // 1. Version Profile & IntelliSense check
          const parsedPrj = harness.parser.parseProject(sandbox.exePrjPath);
          const versionRes = resolveCviVersionProfile({
            installation,
            formatVersion: parsedPrj.formatVersion
          });
          assert.strictEqual(versionRes.recognized, true, `Version ${spec.versionId} was not recognized`);
          assert.strictEqual(versionRes.profile.id, spec.versionId);

          await harness.workspaces.load(sandbox.exeCwsPath);
          configureBuildTarget(harness, installation.root, 'ninja', {
            label: 'debug',
            mode: 'debug',
            is64Bit: false,
            isRelease: false
          });
          mockVscode.workspace.workspaceFolders = [
            { uri: mockVscode.Uri.file(sandbox.exeDir), name: 'exe', index: 0 }
          ];
          const cppPropsPath = await harness.cppTools.sync(harness.workspaces.currentWorkspace, false);
          assert.ok(cppPropsPath && fs.existsSync(cppPropsPath), `c_cpp_properties.json missing for CVI ${spec.versionId}`);
          const cppProps = JSON.parse(fs.readFileSync(cppPropsPath, 'utf8'));
          assert.ok(
            Array.isArray(cppProps.configurations) && cppProps.configurations.length > 0,
            'c_cpp_properties.json must contain configurations'
          );

          // 2. Build Matrix across all 4 official IDE archetypes
          const targets: Array<{
            archetype: MatrixTargetArchetype;
            cwsPath: string;
            prjPath: string;
          }> = [
            { archetype: 'GUI Executable', cwsPath: sandbox.exeCwsPath, prjPath: sandbox.exePrjPath },
            { archetype: 'Console Application', cwsPath: sandbox.conCwsPath, prjPath: sandbox.conPrjPath },
            { archetype: 'Dynamic Link Library', cwsPath: sandbox.dllCwsPath, prjPath: sandbox.dllPrjPath },
            { archetype: 'Static Library', cwsPath: sandbox.libCwsPath, prjPath: sandbox.libPrjPath }
          ];

          const exeConfigs = getProjectConfigurations(harness.parser, sandbox.exePrjPath);
          const conConfigs = getProjectConfigurations(harness.parser, sandbox.conPrjPath);

          for (const target of targets) {
            const configs = getProjectConfigurations(harness.parser, target.prjPath);
            assert.ok(configs.length > 0, `No configurations found in ${target.prjPath}`);

            for (const engine of ENGINES) {
              for (const cfg of configs) {
                const artifactPath = await verifyBuildForConfig({
                  harness,
                  installationRoot: installation.root,
                  cwsPath: target.cwsPath,
                  prjPath: target.prjPath,
                  archetype: target.archetype,
                  engine,
                  cfg
                });

                if (target.archetype === 'GUI Executable' && cfg.isRelease) {
                  const runRes = spawnSync(artifactPath, ['--mode=basic'], {
                    cwd: path.dirname(artifactPath),
                    windowsHide: true,
                    timeout: 15000
                  });
                  assert.strictEqual(
                    runRes.status,
                    0,
                    `Release GUI EXE ${path.basename(artifactPath)} (${engine}, ${cfg.label}) exited with ${runRes.status}: ${runRes.stderr?.toString()}`
                  );
                }

                if (target.archetype === 'Console Application') {
                  const okRun = spawnSync(artifactPath, ['--ok'], {
                    cwd: path.dirname(artifactPath),
                    windowsHide: true,
                    timeout: 15000
                  });
                  assert.strictEqual(
                    okRun.status,
                    0,
                    `Console EXE ${path.basename(artifactPath)} (${engine}, ${cfg.label}) with arg exited with ${okRun.status}`
                  );
                }
              }
            }
          }

          // 3. GDB / DWARF / Watch / Resource Tracking / Multithread / Runtime Traps on GUI Debug & Debug64
          const debugConfigs = exeConfigs.filter((c) => !c.isRelease);
          for (const cfg of debugConfigs) {
            await verifyBuildForConfig({
              harness,
              installationRoot: installation.root,
              cwsPath: sandbox.exeCwsPath,
              prjPath: sandbox.exePrjPath,
              archetype: 'GUI Executable',
              engine: 'ninja',
              cfg
            });
            await verifyGuiExeDebugSession({
              harness,
              sandbox,
              spec,
              installationRoot: installation.root,
              engine: 'ninja',
              cfg,
              fullDiagnosticSuite: true
            });

            await verifyBuildForConfig({
              harness,
              installationRoot: installation.root,
              cwsPath: sandbox.exeCwsPath,
              prjPath: sandbox.exePrjPath,
              archetype: 'GUI Executable',
              engine: 'compileDriver',
              cfg
            });
            await verifyGuiExeDebugSession({
              harness,
              sandbox,
              spec,
              installationRoot: installation.root,
              engine: 'compileDriver',
              cfg,
              fullDiagnosticSuite: false
            });
          }

          // 4. Console Application GDB Debug Smoke Test on Ninja Debug & Debug64
          for (const cfg of conConfigs.filter((c) => !c.isRelease)) {
            await verifyBuildForConfig({
              harness,
              installationRoot: installation.root,
              cwsPath: sandbox.conCwsPath,
              prjPath: sandbox.conPrjPath,
              archetype: 'Console Application',
              engine: 'ninja',
              cfg
            });
            await verifyConsoleDebugSession({
              harness,
              sandbox,
              spec,
              installationRoot: installation.root,
              cfg
            });
          }
        } finally {
          harness.dispose();
          if (sandbox && fs.existsSync(sandbox.rootDir)) {
            try {
              fs.rmSync(sandbox.rootDir, { recursive: true, force: true });
            } catch { /* ignored */ }
          }
        }
      });
    });
  }
});
