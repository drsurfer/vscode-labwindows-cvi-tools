import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { suite, test } from 'node:test';
import '../setup';
import * as vscode from 'vscode';
import { CviParser } from '../../model/cviParser';
import { MockEventEmitter, MockOutputChannel } from '../mockVscode';
import {
  createAutoScrollingOutputChannel,
  installStartupOutputChannelGuard,
  isCpptoolsOutputChannelDocument,
  isOutputChannelDocument
} from '../../utils/outputAutoScroll';

suite('Workspace Compatibility & Output Channel Auto-Scroll Tests', () => {
  const parser = new CviParser();

  function buildMinimalCws(extraSections: string[]): string {
    return [
      '[Workspace Header]',
      'Version = 2000',
      'Pathname = "/c/work/App.cws"',
      'Number of Projects = 1',
      'Active Project = 1',
      'Project 0001 = "App.prj"',
      '',
      '[Project Header 0001]',
      'Version = 2000',
      '',
      '[Default Build Config 0001 Debug]',
      'Command Line Args = "--dbg"',
      'Working Directory = ""',
      'Environment Options = ""',
      'External Process Path = ""',
      '',
      '[Default Build Config 0001 Release]',
      'Command Line Args = "--rel"',
      'Working Directory = ""',
      'Environment Options = ""',
      'External Process Path = ""',
      '',
      '[Default Build Config 0001 Debug64]',
      'Command Line Args = ""',
      '',
      '[Default Build Config 0001 Release64]',
      'Command Line Args = ""',
      '',
      '[Build Dependencies 0001]',
      'Number of Dependencies = 0',
      '',
      '[Build Options 0001]',
      'Generate Browse Info = True',
      '',
      '[Execution Target 0001]',
      'Execution Target Address = "Local desktop computer"',
      '',
      '[SCC Options 0001]',
      'Use global settings = True',
      '',
      '[DLL Debugging Support 0001]',
      'External Process Path = ""',
      '',
      ...extraSections
    ].join('\r\n');
  }

  test('inspectWorkspaceCompatibility allows single mirrored [Command Line Args xxxx] sections from NI CVI IDE', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-compat-valid-'));
    try {
      const cwsPath = path.join(tmpDir, 'mtx.cws');
      fs.writeFileSync(
        cwsPath,
        buildMinimalCws([
          '[Command Line Args 0001]',
          'Command Line Args = "--dbg"',
          'Working Directory = ""',
          'Environment Options = ""',
          ''
        ]),
        'utf8'
      );
      const issues = parser.inspectWorkspaceCompatibility(cwsPath);
      assert.deepStrictEqual(issues, [], 'Mirrored legacy [Command Line Args 0001] must not trigger compatibility errors');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('inspectWorkspaceCompatibility still reports genuine duplicate section headers and invalid legacy keys', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-compat-invalid-'));
    try {
      const cwsPath = path.join(tmpDir, 'broken.cws');
      fs.writeFileSync(
        cwsPath,
        buildMinimalCws([
          '[Command Line Args 0001]',
          'Command Line Args = "--a"',
          'External Process Path = "host.exe"',
          '',
          '[Command Line Args 0001]',
          'Command Line Args = "--b"',
          ''
        ]),
        'utf8'
      );
      const issues = parser.inspectWorkspaceCompatibility(cwsPath);
      assert.ok(issues.some((msg) => msg.includes('appears more than once')), 'Must flag true duplicate section headers');
      assert.ok(issues.some((msg) => msg.includes('External Process Path compatibility key')), 'Must flag unexpected External Process Path key');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('isOutputChannelDocument matches exact channel URIs without cross-matching Build Trace', () => {
    const mainDoc = { uri: { scheme: 'output', path: 'extension-output-drsurfer.labwindows-cvi-tools-#1-LabWindows/CVI', toString: () => 'output:extension-output-drsurfer.labwindows-cvi-tools-%231-LabWindows%2FCVI' } } as any;
    const traceDoc = { uri: { scheme: 'output', path: 'extension-output-drsurfer.labwindows-cvi-tools-#2-LabWindows/CVI Build Trace', toString: () => 'output:extension-output-drsurfer.labwindows-cvi-tools-%232-LabWindows%2FCVI%20Build%20Trace' } } as any;
    const fileDoc = { uri: { scheme: 'file', path: 'LabWindows/CVI', toString: () => 'file:///LabWindows/CVI' } } as any;

    assert.strictEqual(isOutputChannelDocument(mainDoc, 'LabWindows/CVI'), true);
    assert.strictEqual(isOutputChannelDocument(traceDoc, 'LabWindows/CVI'), false);
    assert.strictEqual(isOutputChannelDocument(traceDoc, 'LabWindows/CVI Build Trace'), true);
    assert.strictEqual(isOutputChannelDocument(mainDoc, 'LabWindows/CVI Build Trace'), false);
    assert.strictEqual(isOutputChannelDocument(fileDoc, 'LabWindows/CVI'), false);
  });

  test('createAutoScrollingOutputChannel scrolls visible output editor to last line on append and when switched into view', async () => {
    const origWindow = vscode.window as any;
    const origWorkspace = vscode.workspace as any;
    const origOnDidChangeDoc = origWorkspace.onDidChangeTextDocument;
    const origOnDidChangeVisible = origWindow.onDidChangeVisibleTextEditors;
    const origVisible = origWindow.visibleTextEditors;

    const docChangeEmitter = new MockEventEmitter<any>();
    const visibleChangeEmitter = new MockEventEmitter<any>();
    origWorkspace.onDidChangeTextDocument = docChangeEmitter.event;
    origWindow.onDidChangeVisibleTextEditors = visibleChangeEmitter.event;

    try {
      const revealed: Array<{ line: number; ch: number }> = [];
      let lineCount = 5;
      const traceDoc: any = {
        uri: {
          scheme: 'output',
          path: 'extension-output-drsurfer.labwindows-cvi-tools-#2-LabWindows/CVI Build Trace',
          toString: () => 'output:extension-output-drsurfer.labwindows-cvi-tools-%232-LabWindows%2FCVI%20Build%20Trace'
        },
        get lineCount() {
          return lineCount;
        },
        lineAt: (idx: number) => ({ range: { end: { line: idx, character: 12 } } })
      };
      const traceEditor: any = {
        document: traceDoc,
        selection: undefined,
        revealRange: (range: any) => {
          const endPos = range.end ?? { line: range.endLine ?? 0, character: range.endCharacter ?? 0 };
          revealed.push({ line: endPos.line, ch: endPos.character });
        }
      };

      // Initially hidden while writing to trace channel
      origWindow.visibleTextEditors = [];
      const disposables: vscode.Disposable[] = [];
      const rawChannel = new MockOutputChannel('LabWindows/CVI Build Trace') as unknown as vscode.OutputChannel;
      const wrapped = createAutoScrollingOutputChannel(rawChannel, disposables);

      wrapped.appendLine('Step 1 compiled');
      lineCount = 42;

      // User switches Output dropdown to LabWindows/CVI Build Trace
      origWindow.visibleTextEditors = [traceEditor];
      visibleChangeEmitter.fire([traceEditor]);
      assert.ok(revealed.some((r) => r.line === 41 && r.ch === 12), 'Expected switching into view to reveal last line (41)');

      // Live output arrives while editor is visible
      lineCount = 58;
      wrapped.appendLine('Build succeeded.');
      docChangeEmitter.fire({ document: traceDoc });
      assert.ok(revealed.some((r) => r.line === 57 && r.ch === 12), 'Expected live text change to reveal updated last line (57)');

      wrapped.dispose();
      disposables.forEach((d) => d.dispose());
    } finally {
      origWorkspace.onDidChangeTextDocument = origOnDidChangeDoc;
      origWindow.onDidChangeVisibleTextEditors = origOnDidChangeVisible;
      origWindow.visibleTextEditors = origVisible;
      docChangeEmitter.dispose();
      visibleChangeEmitter.dispose();
    }
  });

  test('isCpptoolsOutputChannelDocument and installStartupOutputChannelGuard restore LabWindows/CVI only for C/C++ channels within startup window', async () => {
    const cppDoc = { uri: { scheme: 'output', path: 'extension-output-ms-vscode.cpptools-#1-C/C++', toString: () => 'output:extension-output-ms-vscode.cpptools-%231-C%2FC%2B%2B' } } as any;
    const cppWarnDoc = { uri: { scheme: 'output', path: 'extension-output-ms-vscode.cpptools-#2-C/C++ Configuration Warnings', toString: () => 'output:extension-output-ms-vscode.cpptools-%232-C%2FC%2B%2B%20Configuration%20Warnings' } } as any;
    const gitDoc = { uri: { scheme: 'output', path: 'extension-output-vscode.git-#1-Git', toString: () => 'output:extension-output-vscode.git-%231-Git' } } as any;
    const mainDoc = { uri: { scheme: 'output', path: 'extension-output-drsurfer.labwindows-cvi-tools-#1-LabWindows/CVI', toString: () => 'output:extension-output-drsurfer.labwindows-cvi-tools-%231-LabWindows%2FCVI' } } as any;

    assert.strictEqual(isCpptoolsOutputChannelDocument(cppDoc), true);
    assert.strictEqual(isCpptoolsOutputChannelDocument(cppWarnDoc), true);
    assert.strictEqual(isCpptoolsOutputChannelDocument(gitDoc), false);
    assert.strictEqual(isCpptoolsOutputChannelDocument(mainDoc), false);

    const origWindow = vscode.window as any;
    const origOnDidChangeVisible = origWindow.onDidChangeVisibleTextEditors;
    const visibleChangeEmitter = new MockEventEmitter<any>();
    origWindow.onDidChangeVisibleTextEditors = visibleChangeEmitter.event;

    try {
      const showCalls: Array<boolean | undefined> = [];
      const targetOutput: any = {
        name: 'LabWindows/CVI',
        show: (preserveFocus?: boolean) => showCalls.push(preserveFocus)
      };
      const disposables: vscode.Disposable[] = [];
      const guard = installStartupOutputChannelGuard(targetOutput, disposables, 40);

      // Unrelated channel -> must not restore
      visibleChangeEmitter.fire([{ document: gitDoc }]);
      assert.strictEqual(showCalls.length, 0);

      // C/C++ channel -> must restore with preserveFocus=true
      visibleChangeEmitter.fire([{ document: cppDoc }]);
      assert.deepStrictEqual(showCalls, [true]);

      // C/C++ Configuration Warnings -> must restore with preserveFocus=true
      visibleChangeEmitter.fire([{ document: cppWarnDoc }]);
      assert.deepStrictEqual(showCalls, [true, true]);

      // After startup window expires -> must no longer steal focus
      await new Promise((resolve) => setTimeout(resolve, 65));
      visibleChangeEmitter.fire([{ document: cppDoc }]);
      assert.strictEqual(showCalls.length, 2);

      guard.dispose();
    } finally {
      origWindow.onDidChangeVisibleTextEditors = origOnDidChangeVisible;
      visibleChangeEmitter.dispose();
    }
  });
});
