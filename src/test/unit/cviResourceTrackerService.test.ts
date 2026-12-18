import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import '../setup';
import {
  parseResourceDump,
  formatBytes,
  buildSourceFunctionMap,
  findEnclosingFunctionName,
  isInternalCviStubFrame,
  resolveSourceFileAndFunction
} from '../../model/cviResourceModel';
import { CviStackFrameNode, CviResourceTreeProvider, CviStatusNode } from '../../providers/cviResourceTreeProvider';
import * as vscode from 'vscode';
import { buildRuntimeErrorTrapScript } from '../../services/cviDebugLauncherService';
import { CviResourceTrackerService, parseCviRuntimeErrorTagLine } from '../../services/cviResourceTrackerService';

describe('CviResourceTrackerService Model Tests', () => {
  test('formats bytes properly into human-readable strings', () => {
    assert.strictEqual(formatBytes(500), '500 B');
    assert.strictEqual(formatBytes(2048), '2.0 KB');
    assert.strictEqual(formatBytes(1048576), '1.00 MB');
    assert.strictEqual(formatBytes(undefined), '');
  });

  test('parses real CVI native memory dump accurately', () => {
    const sampleDump = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 100 bytes
   0: 0x00401320:29.1-29.30 (0x00401320)
0x0000000000645438 22180 (User interface) Panel 1 "Main Panel" from resource PANEL in "test.uir"
   0: 0x00401350:34.1-34.40 (0x00401350)
`;

    const snapshot = parseResourceDump(sampleDump);
    assert.strictEqual(snapshot.summary.totalCount, 2, 'Expected 2 items in snapshot');
    assert.strictEqual(snapshot.summary.memoryCount, 1, 'Expected 1 memory item');
    assert.strictEqual(snapshot.summary.uiCount, 1, 'Expected 1 UI panel item');
    assert.strictEqual(snapshot.totalBytes, 100, 'Expected 100 total allocated bytes');

    const memItem = snapshot.items.find(i => i.category === 'memory');
    assert.ok(memItem, 'Memory item should exist');
    assert.strictEqual(memItem.sizeBytes, 100);
    assert.strictEqual(memItem.id, '0x0000000004786B30');

    const uiItem = snapshot.items.find(i => i.category === 'ui');
    assert.ok(uiItem, 'UI item should exist');
    assert.strictEqual(uiItem.id, 'Panel 1');
  });

  test('ignores GDB infcall 65-byte internal path artifacts', () => {
    const dumpWithArtifact = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 65 bytes
0x0000000004786C50 22180 (Memory) Block 0x0000000004786C50 of 256 bytes
`;
    const snapshot = parseResourceDump(dumpWithArtifact);
    assert.strictEqual(snapshot.summary.totalCount, 1, 'Should filter out unassigned 65-byte artifact');
    assert.strictEqual(snapshot.items[0].sizeBytes, 256);
  });

  test('ignores GDB infcall 51-byte internal path artifacts and compiler-aligned sizes without user origin', () => {
    const dumpWith51ByteArtifact = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 51 bytes
0x0000000004786B40 22180 (Memory) Block 0x0000000004786B40 of 56 bytes
0x0000000004786B50 22180 (Memory) Block 0x0000000004786B50 of 512 bytes
0x0000000004786C50 22180 (Memory) Block 0x0000000004786C50 of 51 bytes
   0: 0x00401320:29.1-29.30 (0x00401320)
0x0000000004786C60 22180 (Memory) Block 0x0000000004786C60 of 1024 bytes
`;
    // Expected path length is 51 (50 chars + 1)
    const snapshot = parseResourceDump(dumpWith51ByteArtifact, undefined, undefined, 51);
    assert.strictEqual(snapshot.summary.totalCount, 2, 'Should keep legitimate 51-byte user allocation with callstack and 1024-byte block');
    assert.strictEqual(snapshot.items[0].sizeBytes, 51, 'User 51-byte allocation must be preserved');
    assert.ok(snapshot.items[0].callStack && snapshot.items[0].callStack.length > 0, 'User allocation has call stack');
    assert.strictEqual(snapshot.items[1].sizeBytes, 1024);
  });

  test('buildSourceFunctionMap and findEnclosingFunctionName correctly index C function spans', () => {
    const cSource = `
#include <stdio.h>

void helperFunc(int a) {
    printf("%d", a);
}

int main(int argc, char *argv[])
{
    int x = 10;
    helperFunc(x);
    return 0;
}
`;
    const spans = buildSourceFunctionMap(cSource);
    assert.strictEqual(spans.length, 2, 'Expected 2 functions indexed');
    assert.strictEqual(spans[0].name, 'helperFunc');
    assert.strictEqual(spans[1].name, 'main');

    assert.strictEqual(findEnclosingFunctionName(spans, 5), 'helperFunc');
    assert.strictEqual(findEnclosingFunctionName(spans, 10), 'main');
    assert.strictEqual(findEnclosingFunctionName(spans, 2), undefined);
  });

  test('isInternalCviStubFrame correctly identifies compiler stubs and internal runtime wrappers', () => {
    assert.strictEqual(isInternalCviStubFrame('0x00401230 in cvirte!_CVI_Alloc () from cvirte.dll'), true);
    assert.strictEqual(isInternalCviStubFrame('#0 stoppoint.c:201 in __cvi_stoppoint'), true);
    assert.strictEqual(isInternalCviStubFrame('#0 in rte_smarttypes.c:104'), true);
    assert.strictEqual(isInternalCviStubFrame('ReportUPError at 0x401200'), true);
    assert.strictEqual(isInternalCviStubFrame('CVIAssert failed'), true);
    assert.strictEqual(isInternalCviStubFrame('main at Demo Antigravity.c:35'), false);
    assert.strictEqual(isInternalCviStubFrame('#1 in myProcessFunction () at process.c:88'), false);
  });

  test('standardizes call stack formatting to <function_name> at <file_path>:<line_number>', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_test_stack_'));
    try {
      const srcFile = path.join(tmpDir, 'test_module.c');
      const srcContent = `
#include <stdlib.h>

void *allocateMyBuffer(void)
{
    char *buf = malloc(256);
    return buf;
}

int main(void)
{
    void *b = allocateMyBuffer();
    return 0;
}
`;
      fs.writeFileSync(srcFile, srcContent, 'utf8');

      const nativeDump = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 256 bytes
   0: 0x00401320:6.17-6.28 (0x00401000)
`;

      const snapshot = parseResourceDump(nativeDump, tmpDir, srcFile, undefined, [srcFile]);
      assert.strictEqual(snapshot.items.length, 1);
      const item = snapshot.items[0];
      assert.strictEqual(item.lineNumber, 6);
      assert.strictEqual(item.variableName, 'buf');
      assert.ok(item.callStack && item.callStack.length > 0, 'Item must have call stack');
      assert.strictEqual(item.callStack[0], 'allocateMyBuffer at test_module.c:6');
      assert.ok(item.stackFrames && item.stackFrames.length > 0, 'Item must have structured stack frames');
      assert.strictEqual(item.stackFrames[0].functionName, 'allocateMyBuffer');
      assert.strictEqual(item.stackFrames[0].lineNumber, 6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('disambiguates allocation source file in multi-file project and skips stubs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_test_multi_'));
    try {
      const mainFile = path.join(tmpDir, 'main.c');
      const utilsFile = path.join(tmpDir, 'utils.c');

      // In main.c line 10 is an empty comment line
      fs.writeFileSync(mainFile, `// main.c\n\n\n\n\n\n\n\n\n// line 10 comment\nint main() { return 0; }\n`, 'utf8');

      // In utils.c line 10 has an allocation
      fs.writeFileSync(utilsFile, `// utils.c\n#include <stdlib.h>\n\nvoid *initUtils() {\n    void *p = NULL;\n    int a = 1;\n    int b = 2;\n    int c = 3;\n    int d = 4;\n    char *data = calloc(500, 1);\n    return data;\n}\n`, 'utf8');

      const dump = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 500 bytes
   0: 0x00401320:10.18-10.35 (0x00401000)
`;

      const snapshot = parseResourceDump(dump, tmpDir, mainFile, undefined, [mainFile, utilsFile]);
      assert.strictEqual(snapshot.items.length, 1);
      const item = snapshot.items[0];
      assert.strictEqual(path.basename(item.sourceFile || ''), 'utils.c', 'Should disambiguate to utils.c where calloc is located');
      assert.strictEqual(item.lineNumber, 10);
      assert.strictEqual(item.variableName, 'data');
      assert.strictEqual(item.callStack?.[0], 'initUtils at utils.c:10');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CviStackFrameNode parses standardized frame and sets command arguments', () => {
    const node = new CviStackFrameNode('main at Demo Antigravity.c:35', 0);
    assert.strictEqual(node.label, 'main at Demo Antigravity.c:35');
    assert.strictEqual(node.command?.command, 'labwindowsCvi.openResourceLocation');
    assert.deepStrictEqual(node.command?.arguments, [{ file: 'Demo Antigravity.c', line: 35 }]);
  });

  test('finalizeSession ignores stale live breakpoint dump and reports clean exit when no exit dump exists', () => {
    const liveFile = path.join(os.tmpdir(), 'cvi_res_dump_live.txt');
    const exitFile = path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');

    try {
      // Simulate leftover live dump from a breakpoint
      fs.writeFileSync(liveFile, `0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 100 bytes\n   0: 0x00401320:29.1-29.30 (0x00401320)\n`, 'utf8');
      if (fs.existsSync(exitFile)) {
        fs.unlinkSync(exitFile);
      }

      const mockOutput: any = { appendLine: () => {} };
      const tracker = new (require('../../services/cviResourceTrackerService').CviResourceTrackerService)(mockOutput);

      // Simulate natural session exit
      (tracker as any).sessionExitedNaturally = true;
      (tracker as any).liveDumpFilePath = liveFile;
      (tracker as any).exitDumpFilePath = exitFile;

      (tracker as any).finalizeSession();

      const snap = tracker.snapshot;
      assert.ok(snap, 'Snapshot should be created');
      assert.strictEqual(snap.isCleanExit, true, 'Must report clean exit when exit dump does not exist');
      assert.strictEqual(snap.items.length, 0, 'Must have 0 leaked items, ignoring live dump');
      assert.strictEqual(fs.existsSync(liveFile), false, 'Live dump must be cleaned up');
    } finally {
      if (fs.existsSync(liveFile)) fs.unlinkSync(liveFile);
      if (fs.existsSync(exitFile)) fs.unlinkSync(exitFile);
    }
  });

  test('finalizeSession parses genuine exit dump and reports leaks', () => {
    const liveFile = path.join(os.tmpdir(), 'cvi_res_dump_live.txt');
    const exitFile = path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');

    try {
      if (fs.existsSync(liveFile)) fs.unlinkSync(liveFile);
      fs.writeFileSync(exitFile, `0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 256 bytes\n   0: 0x00401320:29.1-29.30 (0x00401320)\n`, 'utf8');

      const mockOutput: any = { appendLine: () => {} };
      const tracker = new (require('../../services/cviResourceTrackerService').CviResourceTrackerService)(mockOutput);

      (tracker as any).sessionExitedNaturally = true;
      (tracker as any).liveDumpFilePath = liveFile;
      (tracker as any).exitDumpFilePath = exitFile;

      (tracker as any).finalizeSession();

      const snap = tracker.snapshot;
      assert.ok(snap, 'Snapshot should be created');
      assert.strictEqual(snap.isCleanExit, false, 'Must report leaks when exit dump exists with items');
      assert.strictEqual(snap.items.length, 1, 'Must report exactly 1 leaked item from exit dump');
      assert.strictEqual(snap.items[0].sizeBytes, 256);
      assert.strictEqual(fs.existsSync(exitFile), false, 'Exit dump must be unlinked after finalization');
    } finally {
      if (fs.existsSync(liveFile)) fs.unlinkSync(liveFile);
      if (fs.existsSync(exitFile)) fs.unlinkSync(exitFile);
    }
  });

  test('Standard debugging without SetEnableResourceTracking(1) suppresses exit leaks', () => {
    const exitFile = path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');
    try {
      fs.writeFileSync(exitFile, `0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 100 bytes\n   0: 0x00401320:29.1-29.30 (0x00401320)\n`, 'utf8');

      const mockOutput: any = { appendLine: () => {} };
      const tracker = new (require('../../services/cviResourceTrackerService').CviResourceTrackerService)(mockOutput);

      (tracker as any).sessionExitedNaturally = true;
      (tracker as any).exitDumpFilePath = exitFile;
      (tracker as any).activeCviSession = {
        configuration: { cviExtendedDebugging: false, cviDebuggingLevel: 'Standard' }
      };
      (tracker as any).wasTrackingEverEnabledInSession = false;

      (tracker as any).finalizeSession();

      assert.strictEqual(tracker.snapshot, null, 'Snapshot must be null when tracking was never active in Standard mode');
      assert.strictEqual(tracker.isTrackingActive, false, 'isTrackingActive must be false');
      assert.strictEqual(fs.existsSync(exitFile), false, 'Exit dump must be cleaned up');
    } finally {
      if (fs.existsSync(exitFile)) fs.unlinkSync(exitFile);
    }
  });

  test('Standard debugging with dynamic SetEnableResourceTracking(1) enables tracking and reports leaks', () => {
    const exitFile = path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');
    try {
      fs.writeFileSync(exitFile, `0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 100 bytes\n   0: 0x00401320:29.1-29.30 (0x00401320)\n`, 'utf8');

      const mockOutput: any = { appendLine: () => {} };
      const tracker = new (require('../../services/cviResourceTrackerService').CviResourceTrackerService)(mockOutput);

      (tracker as any).sessionExitedNaturally = true;
      (tracker as any).exitDumpFilePath = exitFile;
      (tracker as any).activeCviSession = {
        configuration: { cviExtendedDebugging: false, cviDebuggingLevel: 'Standard' }
      };
      // Simulate dynamic SetEnableResourceTracking(1)
      (tracker as any).isTrackingDynamicallyEnabled = true;
      (tracker as any).wasTrackingEverEnabledInSession = true;

      (tracker as any).finalizeSession();

      const snap = tracker.snapshot;
      assert.ok(snap, 'Snapshot must be created when dynamic tracking was active');
      assert.strictEqual(snap.isCleanExit, false, 'Must report leak');
      assert.strictEqual(snap.items.length, 1);
      assert.strictEqual(snap.items[0].sizeBytes, 100);
      assert.strictEqual(tracker.isTrackingActive, true, 'isTrackingActive must be true after reporting leaks');
    } finally {
      if (fs.existsSync(exitFile)) fs.unlinkSync(exitFile);
    }
  });

  test('CviResourceTreeProvider displays placeholder when inactive and unlocks when tracking activates', async () => {
    const mockOutput: any = { appendLine: () => {} };
    const tracker = new (require('../../services/cviResourceTrackerService').CviResourceTrackerService)(mockOutput);

    // Static check returns false (Standard mode)
    const provider = new CviResourceTreeProvider(tracker, () => false);

    // Initial state: inactive
    let roots = await provider.getChildren();
    assert.strictEqual(roots.length, 1);
    assert.ok(roots[0] instanceof CviStatusNode);
    assert.ok((roots[0].label as string).includes('Enable resource tracking by selecting'));

    // Dynamic activation
    (tracker as any).isTrackingDynamicallyEnabled = true;
    (tracker as any).activeCviSession = { id: 'test_session', name: 'test' };
    (tracker as any).currentSnapshot = {
      sessionId: 'test_session',
      timestamp: new Date(),
      isActiveSession: true,
      totalBytes: 0,
      items: [],
      summary: { totalCount: 0, memoryCount: 0, uiCount: 0, fileCount: 0, threadCount: 0, communicationCount: 0, otherCount: 0 }
    };

    roots = await provider.getChildren();
    assert.strictEqual(roots.length, 1);
    assert.ok(roots[0] instanceof CviStatusNode);
    assert.ok((roots[0].label as string).includes('Active Debug Session: Ready'));
  });

  test('parseCviRuntimeErrorTagLine parses structured FATAL/CHECK/LIB/ASSERT error records', () => {
    assert.deepStrictEqual(
      parseCviRuntimeErrorTagLine('[CVI_RUNTIME_ERROR] severity=FATAL msg=Dereference of null pointer.'),
      { severity: 'FATAL', message: 'Dereference of null pointer.' }
    );
    assert.deepStrictEqual(
      parseCviRuntimeErrorTagLine('[CVI_RUNTIME_ERROR] severity=CHECK msg=Attempt to read beyond end of string.'),
      { severity: 'CHECK', message: 'Attempt to read beyond end of string.' }
    );
    assert.strictEqual(parseCviRuntimeErrorTagLine('unrelated output line'), undefined);
  });

  test('buildRuntimeErrorTrapScript uses dynamic Python traps and avoids broken silent+return hacks', () => {
    const pyScript = buildRuntimeErrorTrapScript(true);
    assert.strictEqual(pyScript, 'cvi_install_runtime_traps\n');

    const fallbackScript = buildRuntimeErrorTrapScript(false);
    assert.ok(!fallbackScript.includes('ReportUPError+247'), 'Must not rely on hardcoded +247 offset');
    assert.ok(!fallbackScript.includes('\nsilent\n'), 'Must not use silent inside breakpoint commands');
    assert.ok(!fallbackScript.includes('\nreturn\n'), 'Must not execute GDB return inside breakpoint commands');
    assert.ok(fallbackScript.includes('break ReportUPError'));
    assert.ok(fallbackScript.includes('break _UPLibReportError'));

    const hooksScriptPath = path.resolve(__dirname, '../../../data/scripts/cvi_gdb_hooks.py');
    const hooksSource = fs.readFileSync(hooksScriptPath, 'utf8');
    assert.ok(hooksSource.includes('class _CviSuppressRteDialogBp'), 'cvi_gdb_hooks.py must define _CviSuppressRteDialogBp');
    assert.ok(hooksSource.includes('cvi_install_dialog_suppressor'), 'cvi_gdb_hooks.py must expose cvi_install_dialog_suppressor');
    assert.ok(hooksSource.includes('_RTE_DIALOG_RETVAL_CONTINUE = 0x3e9'), 'Suppressor must return Continue (0x3e9) to skip DialogBoxIndirectParamW');
    assert.ok(hooksSource.includes("set $rip = "), 'Suppressor must handle x86-64 return');
    assert.ok(hooksSource.includes("set $eip = "), 'Suppressor must handle x86 return');
  });

  test('CviResourceTrackerService respects debug.showRuntimeErrorToasts setting while preserving output logging', async () => {
    const origRegTracker = vscode.debug.registerDebugAdapterTrackerFactory;
    const origShowError = vscode.window.showErrorMessage;
    const origShowWarning = vscode.window.showWarningMessage;
    const origGetConfig = vscode.workspace.getConfiguration;

    const shownErrors: string[] = [];
    const shownWarnings: string[] = [];
    const loggedLines: string[] = [];
    let capturedFactory: any;

    (vscode.debug as any).registerDebugAdapterTrackerFactory = (type: string, factory: any) => {
      if (type === 'cppdbg') {
        capturedFactory = factory;
      }
      return { dispose: () => {} };
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      shownErrors.push(msg);
      return undefined;
    };
    (vscode.window as any).showWarningMessage = async (msg: string) => {
      shownWarnings.push(msg);
      return undefined;
    };
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, defaultVal: any) => (key === 'debug.showRuntimeErrorToasts' ? false : defaultVal),
      update: async () => {}
    });

    try {
      const mockOut: any = { appendLine: (line: string) => loggedLines.push(line) };
      const svc = new CviResourceTrackerService(mockOut);
      const mockSession: any = {
        id: 'sess-rt-no-toast',
        name: 'CVI Debug (GDB): MTX',
        type: 'cppdbg',
        configuration: { cviProject: 'MTX.prj', cviArchitecture: 'x64' },
        customRequest: async () => ({ stackFrames: [] })
      };
      const tracker = capturedFactory.createDebugAdapterTracker(mockSession);
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'output',
        body: { output: '[CVI_RUNTIME_ERROR] severity=FATAL msg=Null pointer argument to library function.\n' }
      });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'stopped',
        body: { reason: 'exception', text: 'Hit breakpoint 2 at 0x00007ff8e02b2a90.', threadId: 1 }
      });
      await tracker.onDidSendMessage({ type: 'event', event: 'continued', body: {} });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'output',
        body: { output: '[CVI_RUNTIME_ERROR] severity=CHECK msg=Uninitialized local variable.\n' }
      });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'stopped',
        body: { reason: 'exception', text: 'Hit breakpoint 2 at 0x00007ff8e02b2a90.', threadId: 1 }
      });
      await new Promise((r) => setTimeout(r, 20));

      assert.strictEqual(shownErrors.length, 0, 'FATAL toast must be suppressed when showRuntimeErrorToasts is false');
      assert.strictEqual(shownWarnings.length, 0, 'CHECK toast must be suppressed when showRuntimeErrorToasts is false');
      assert.ok(loggedLines.some((l) => l.includes('Null pointer argument to library function.')), 'FATAL error must still be logged to Output');
      assert.ok(loggedLines.some((l) => l.includes('Uninitialized local variable.')), 'CHECK error must still be logged to Output');
      svc.dispose();
    } finally {
      (vscode.debug as any).registerDebugAdapterTrackerFactory = origRegTracker;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.window as any).showWarningMessage = origShowWarning;
      (vscode.workspace as any).getConfiguration = origGetConfig;
    }
  });

  test('CviResourceTrackerService buffers split DAP output, displays full detail, and highlights user frame regardless of event order', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-rt-test-'));
    const cFile = path.join(tmpDir, 'controller_def.c');
    fs.writeFileSync(cFile, 'void f(void) {\n  int x = 1;\n}\n', 'utf8');

    const origRegTracker = vscode.debug.registerDebugAdapterTrackerFactory;
    const origShowError = vscode.window.showErrorMessage;
    const origShowWarning = vscode.window.showWarningMessage;
    const origOpenDoc = vscode.workspace.openTextDocument;
    const origShowDoc = vscode.window.showTextDocument;
    const origCreateDec = (vscode.window as any).createTextEditorDecorationType;

    const shownErrors: string[] = [];
    const shownWarnings: string[] = [];
    const revealedLines: Array<{ file: string; line: number }> = [];
    let capturedFactory: any;

    (vscode.debug as any).registerDebugAdapterTrackerFactory = (type: string, factory: any) => {
      if (type === 'cppdbg') {
        capturedFactory = factory;
      }
      return { dispose: () => {} };
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      shownErrors.push(msg);
      return undefined;
    };
    (vscode.window as any).showWarningMessage = async (msg: string) => {
      shownWarnings.push(msg);
      return undefined;
    };
    (vscode.workspace as any).openTextDocument = async (filePath: string) => ({
      uri: { fsPath: filePath },
      lineAt: (idx: number) => ({ range: { start: { line: idx, character: 0 }, end: { line: idx, character: 10 } } })
    });
    (vscode.window as any).showTextDocument = async (doc: any) => ({
      document: doc,
      selection: undefined,
      revealRange: (range: any) => {
        revealedLines.push({ file: doc.uri.fsPath, line: range.start.line + 1 });
      },
      setDecorations: () => {}
    });
    (vscode.window as any).createTextEditorDecorationType = () => ({ dispose: () => {} });

    try {
      const mockOut: any = { appendLine: () => {} };
      const svc = new CviResourceTrackerService(mockOut);
      const mockSession: any = {
        id: 'sess-rt-err',
        name: 'CVI Debug (GDB): MTX',
        type: 'cppdbg',
        configuration: { cviProject: 'MTX.prj', cviArchitecture: 'x64' },
        customRequest: async (cmd: string) => {
          if (cmd === 'stackTrace') {
            return {
              stackFrames: [
                { id: 1, name: 'cvirte.dll!__CreatePtrInfoForWinMainCommandLine', line: 0 },
                { id: 2, name: 'init_traces', source: { path: cFile }, line: 2 }
              ]
            };
          }
          return {};
        }
      };

      const tracker = capturedFactory.createDebugAdapterTracker(mockSession);
      assert.ok(tracker);

      // Simulate stopped arriving BEFORE chunked legacy output
      const stoppedMsg: any = {
        type: 'event',
        event: 'stopped',
        body: { reason: 'exception', text: 'Hit breakpoint 2 at 0x00007ff8e02b2a90.', threadId: 1 }
      };
      await tracker.onDidSendMessage(stoppedMsg);
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'output',
        body: { output: '[LABWINDOWS/CVI FATAL RUN-TIME ERROR]\n\n CVI Error: ' }
      });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'output',
        body: { output: 'Dereference of null pointer.\n\n' }
      });
      await new Promise((r) => setTimeout(r, 20));

      assert.strictEqual(shownErrors.length, 1);
      assert.ok(shownErrors[0].includes('Dereference of null pointer.'), `Unexpected error alert: ${shownErrors[0]}`);
      assert.deepStrictEqual(revealedLines, [{ file: cFile, line: 2 }]);

      // Simulate continue then atomic CHECK error followed by stopped
      await tracker.onDidSendMessage({ type: 'event', event: 'continued', body: {} });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'output',
        body: { output: '[CVI_RUNTIME_ERROR] severity=CHECK msg=Attempt to read beyond end of string.\n' }
      });
      const checkStopped: any = {
        type: 'event',
        event: 'stopped',
        body: { reason: 'exception', text: 'Hit breakpoint 2 at 0x00007ff8e02b2a90.', threadId: 1 }
      };
      await tracker.onDidSendMessage(checkStopped);
      await new Promise((r) => setTimeout(r, 20));

      assert.strictEqual(shownWarnings.length, 1);
      assert.ok(shownWarnings[0].includes('Attempt to read beyond end of string.'));
      assert.ok(checkStopped.body.text.includes('Attempt to read beyond end of string.'));

      // Simulate raw SIGSEGV without prior runtime error output
      await tracker.onDidSendMessage({ type: 'event', event: 'continued', body: {} });
      await tracker.onDidSendMessage({
        type: 'event',
        event: 'stopped',
        body: { reason: 'exception', text: 'Segmentation fault', threadId: 1 }
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(shownErrors.length, 2);
      assert.ok(shownErrors[1].includes('Segmentation fault'));

      svc.dispose();
    } finally {
      (vscode.debug as any).registerDebugAdapterTrackerFactory = origRegTracker;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.window as any).showWarningMessage = origShowWarning;
      (vscode.workspace as any).openTextDocument = origOpenDoc;
      (vscode.window as any).showTextDocument = origShowDoc;
      (vscode.window as any).createTextEditorDecorationType = origCreateDec;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
