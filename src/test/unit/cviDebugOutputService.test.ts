import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { mockVscode } from '../setup';
import { CviDebugOutputService } from '../../services/cviDebugOutputService';

describe('CviDebugOutputService Unit Tests', () => {
  let service: CviDebugOutputService;
  let mockChannel: any;

  beforeEach(() => {
    service = new CviDebugOutputService();
    mockChannel = mockVscode._getOutputChannel('LabWindows/CVI Debug Output');
    if (mockChannel) {
      mockChannel.clear();
    }
  });

  test('captures GDB warning-wrapped DebugPrintf output', () => {
    service.processDapOutput('&"warning: CVI DebugPrintf TEST MESSAGE 42\\n"\n', 'console');
    assert.ok(mockChannel.lines.length > 0, 'Expected lines in output channel');
    assert.strictEqual(mockChannel.lines[mockChannel.lines.length - 1], 'CVI DebugPrintf TEST MESSAGE 42');
  });

  test('captures tagged [CVI_DEBUG_PRINTF] output from GDB hook', () => {
    service.processDapOutput('[CVI_DEBUG_PRINTF] CVI DebugPrintf TEST MESSAGE 42\n', 'console');
    assert.ok(mockChannel.lines.length > 0, 'Expected lines in output channel');
    assert.strictEqual(mockChannel.lines[mockChannel.lines.length - 1], 'CVI DebugPrintf TEST MESSAGE 42');
  });

  test('ignores un-tagged DAP stdout lines to prevent GDB console leaks', () => {
    const prevCount = mockChannel.lines.length;
    service.processDapOutput('GNU gdb (GDB for MinGW-W64 x86_64, built by Brecht Sanders, r3) 18.1\n', 'stdout');
    service.processDapOutput('Thread 1 hit Breakpoint 8, main at test.c:23\n', 'stdout');
    assert.strictEqual(mockChannel.lines.length, prevCount, 'Un-tagged debugger stdout should not be added');
  });

  test('captures OutputDebugString: prefixed messages', () => {
    service.processDapOutput('OutputDebugString: Custom Engine String Value 100\n', 'console');
    assert.ok(mockChannel.lines.length > 0);
    assert.strictEqual(mockChannel.lines[mockChannel.lines.length - 1], 'Custom Engine String Value 100');
  });

  test('filters out Windows OS framework diagnostic noise', () => {
    const prevCount = mockChannel.lines.length;
    service.processDapOutput('warning: ctfhandler.cpp(123): failed to find handler\n', 'console');
    service.processDapOutput('warning: onecore\\com\\combase\\objact\\actvator.cxx(1048): ReturnHr(1)\n', 'console');
    service.processDapOutput('warning: C:/Windows/SysWOW64/WinTypes.dll unloaded\n', 'console');
    service.processDapOutput('warning: clbcatq.dll loaded\n', 'console');
    assert.strictEqual(mockChannel.lines.length, prevCount, 'OS noise lines should not be added to output');
  });

  test('filters out GDB MI protocol output and MIEngine messages', () => {
    const prevCount = mockChannel.lines.length;
    service.processDapOutput('=thread-created,id="1",group-id="i1"\n', 'console');
    service.processDapOutput('*stopped,reason="breakpoint-hit"\n', 'console');
    service.processDapOutput('~"Reading symbols from test.exe...\\n"\n', 'console');
    service.processDapOutput('Loaded "C:/Windows/SysWOW64/ntdll.dll"\n', 'console');
    service.processDapOutput('Thread 1 hit Breakpoint 1\n', 'console');
    service.processDapOutput('The program "test.exe" has exited with code 0\n', 'console');
    assert.strictEqual(mockChannel.lines.length, prevCount, 'Debugger lifecycle/protocol lines should not be added');
  });

  test('filters out CVI runtime check trap headers from dedicated DebugPrintf channel', () => {
    const prevCount = mockChannel.lines.length;
    service.processDapOutput('[LABWINDOWS/CVI RUN-TIME CHECK ERROR]\n', 'console');
    service.processDapOutput('Execution paused because a LabWindows/CVI Run-Time Check failed!\n', 'console');
    service.processDapOutput('CVI Error: Array bounds exceeded\n', 'console');
    assert.strictEqual(mockChannel.lines.length, prevCount, 'CVI trap headers belong in runtime notifications, not Debug Output');
  });

  test('strictly ignores GDB startup banner, license, copyright, and breakpoint hits in console stream', () => {
    const prevCount = mockChannel.lines.length;
    service.processDapOutput('=thread-group-added,id="i1"\n', 'console');
    service.processDapOutput('GNU gdb (GDB for MinGW-W64 x86_64, built by Brecht Sanders, r3) 18.1\n', 'console');
    service.processDapOutput('Copyright (C) 2026 Free Software Foundation, Inc.\n', 'console');
    service.processDapOutput('License GPLv3+: GNU GPL version 3 or later <http://gnu.org/licenses/gpl.html>\n', 'console');
    service.processDapOutput('This is free software: you are free to change and redistribute it.\n', 'console');
    service.processDapOutput('There is NO WARRANTY, to the extent permitted by law.\n', 'console');
    service.processDapOutput('+------------------------------------------------------------------------------+\n', 'console');
    service.processDapOutput('| Find the GDB manual online at:                                               |\n', 'console');
    service.processDapOutput('+------------------------------------------------------------------------------+\n', 'console');
    service.processDapOutput('=cmd-param-changed,param="pagination",value="off"\n', 'console');
    service.processDapOutput('Thread 1 hit Breakpoint 8, main (argc=1, argv=0x730d58) at test.c:23\n', 'console');
    service.processDapOutput('23\tint main (int argc, char *argv[])\n', 'console');
    service.processDapOutput('Thread 1 hit Breakpoint 9, main (argc=1, argv=0x730d58) at test.c:26\n', 'console');
    service.processDapOutput('26\tif (InitCVIRTE (0, argv, 0) == 0)\n', 'console');
    assert.strictEqual(mockChannel.lines.length, prevCount, 'None of the GDB startup banners or breakpoint console lines should appear in Debug Output');
  });

  test('filters out CVI internal User Protection _UP_@ variables and failed var-create artifacts', () => {
    const rawVariables = [
      { name: 'normalVar', value: '42', type: 'int', variablesReference: 0 },
      { name: '_UP_@bounds_check', value: '-var-create: unable to create variable object', type: 'void*', variablesReference: 0 },
      { name: '_UP_@stack_guard', value: '0x0', type: 'unsigned int', variablesReference: 0 },
      { name: '___cvi_stoppoint', value: '0x401000', type: 'void*', variablesReference: 0 },
      { name: 'badVar@fail', value: '-var-create: unable to create variable object', type: 'int', variablesReference: 0 },
      { name: 'userString', value: '"Hello"', type: 'char*', variablesReference: 0 }
    ];

    const filtered = service.filterInternalVariables(rawVariables);
    assert.strictEqual(filtered.length, 2, 'Expected only normalVar and userString to remain');
    assert.strictEqual(filtered[0].name, 'normalVar');
    assert.strictEqual(filtered[1].name, 'userString');
  });

  test('does not show Debug Output on session start until first DebugPrintf message arrives', () => {
    const startListeners: Array<(session: any) => void> = [];
    const vscodeApi = require('vscode');
    const origOnStart = vscodeApi.debug.onDidStartDebugSession;
    vscodeApi.debug.onDidStartDebugSession = (cb: (session: any) => void) => {
      startListeners.push(cb);
      return { dispose: () => {} };
    };

    try {
      const lazyService = new CviDebugOutputService();
      const ch = mockVscode._getOutputChannel('LabWindows/CVI Debug Output')!;
      ch.hide();
      assert.strictEqual(ch.isVisible, false);

      assert.ok(startListeners.length > 0);
      startListeners[startListeners.length - 1]({
        id: 'sess-lazy-dbg',
        name: 'CVI Debug (GDB): App',
        type: 'cppdbg',
        configuration: { cviProject: 'App.prj' }
      });
      assert.strictEqual(ch.isVisible, false, 'Debug Output must remain hidden on debug session start');

      lazyService.processDapOutput('[CVI_DEBUG_PRINTF] First DebugPrintf line\n', 'console');
      assert.strictEqual(ch.isVisible, true, 'Debug Output must open on first DebugPrintf emission');
      lazyService.dispose();
    } finally {
      vscodeApi.debug.onDidStartDebugSession = origOnStart;
    }
  });
});
