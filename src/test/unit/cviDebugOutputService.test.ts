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

  test('captures DAP stdout DebugPrintf without warning prefix', () => {
    service.processDapOutput('CVI DebugPrintf TEST MESSAGE 42\n', 'stdout');
    assert.ok(mockChannel.lines.length > 0, 'Expected lines in output channel');
    assert.strictEqual(mockChannel.lines[mockChannel.lines.length - 1], 'CVI DebugPrintf TEST MESSAGE 42');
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
});
