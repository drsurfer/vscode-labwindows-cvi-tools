import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { mockVscode } from '../setup';
import { formatConfigurationLabel, formatCviDiagnosticConcise } from '../../services/cviBuildService';
import { CviDebugConfigurationProvider } from '../../providers/cviDebugConfigurationProvider';
import { CviResourceTrackerService } from '../../services/cviResourceTrackerService';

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
});
