import { strict as assert } from 'assert';
import '../setup';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, test } from 'node:test';
import * as vscode from 'vscode';

const REPO_ROOT = path.resolve(__dirname, '../../..');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const truth = require(path.join(REPO_ROOT, 'media', 'webviews', 'truth-table-designer', 'client.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const numConv = require(path.join(REPO_ROOT, 'media', 'webviews', 'number-bit-converter', 'client.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const charTable = require(path.join(REPO_ROOT, 'media', 'webviews', 'character-table', 'client.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const colorPicker = require(path.join(REPO_ROOT, 'media', 'webviews', 'color-value-picker', 'client.js'));

describe('Truth Table Designer, Utility Webviews, Outline & Dialog Consistency Tests', () => {
  test('Truth table helpers generate valid combinations, DNF/CNF, Markdown, CSV, and C lookup tables', () => {
    assert.deepStrictEqual(truth.splitNames('enable, fault; 1bad-name\nenable'), ['enable', 'fault', '1bad_name', 'enable']);
    assert.deepStrictEqual(truth.unique(['a', 'b', 'a', 'c']), ['a', 'b', 'c']);
    assert.strictEqual(truth.cIdent('1flag-name'), '_1flag_name');
    assert.strictEqual(truth.cIdent('okFlag'), 'okFlag');

    assert.deepStrictEqual(truth.comboRows(0), [[]]);
    assert.deepStrictEqual(truth.comboRows(2), [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1]
    ]);
    assert.strictEqual(truth.comboRows(10).length, 1024);

    const flags = ['enable', 'fault'];
    const outputs = new Map<string, string>([
      ['00', '0'],
      ['01', 'X'], // don't-care
      ['10', '1'],
      ['11', '0']
    ]);

    assert.strictEqual(truth.dnfExpr('c', flags, outputs), '(enable && !fault)');
    assert.strictEqual(truth.dnfExpr('python', flags, outputs), '(enable and not fault)');
    assert.strictEqual(truth.cnfExpr(flags, outputs), '(enable || fault) && (!enable || !fault)');

    // Degenerate all-zero and empty-flag outputs
    assert.strictEqual(truth.dnfExpr('c', [], new Map()), '0');
    assert.strictEqual(truth.cnfExpr([], new Map()), '1');
    assert.strictEqual(truth.dnfExpr('python', flags, new Map([['00', '0'], ['01', '0'], ['10', '0'], ['11', '0']])), 'False');
    assert.strictEqual(truth.cnfExpr(flags, new Map([['00', '1'], ['01', '1'], ['10', '1'], ['11', '1']])), '1');

    const md = truth.markdownTruth(flags, 'allowStart', outputs);
    assert.ok(md.includes('| enable | fault | allowStart |'));
    assert.ok(md.includes('| 0 | 1 | X |'));
    assert.ok(md.includes('| 1 | 0 | 1 |'));

    const csv = truth.csvTruth(flags, 'allowStart', outputs);
    assert.strictEqual(csv.split('\n')[0], 'enable,fault,allowStart');
    assert.strictEqual(csv.split('\n')[3], '1,0,1');

    const lookup = truth.cLookup(flags, '1out', outputs);
    assert.ok(lookup.includes('static const uint8_t _1out_table[4] = { 0, 0, 1, 0 };'));
    assert.ok(lookup.includes('uint8_t compute__1out(uint8_t enable, uint8_t fault)'));
  });

  test('Mealy and Moore FSM generators produce complete sanitized C skeletons', () => {
    const states = ['IDLE', 'RUN', 'ERROR-1'];
    const inputs = ['start', 'stop', '1fault'];

    const mealyMap = new Map<string, { next: string; output: string }>([
      ['IDLE|start', { next: 'RUN', output: '1' }],
      ['RUN|stop', { next: 'IDLE', output: '0' }],
      ['RUN|1fault', { next: 'ERROR-1', output: '-1' }]
    ]);
    const mealyCode = truth.buildMealyCode(states, inputs, mealyMap);
    assert.ok(mealyCode.includes('STATE_IDLE,'));
    assert.ok(mealyCode.includes('STATE_ERROR_1'));
    assert.ok(mealyCode.includes('EV__1FAULT'));
    assert.ok(mealyCode.includes('case EV_START: if (output) *output = 1; return STATE_RUN;'));
    assert.ok(mealyCode.includes('case EV__1FAULT: if (output) *output = -1; return STATE_ERROR_1;'));

    const outs = truth.parseMooreOutputMap('IDLE: 0\nRUN: 42\nERROR-1: 99');
    assert.deepStrictEqual(outs, { IDLE: '0', RUN: '42', ERROR_1: '99' });
    const mooreMap = new Map<string, string>([
      ['IDLE|start', 'RUN'],
      ['RUN|stop', 'IDLE']
    ]);
    const mooreCode = truth.buildMooreCode(states, inputs, outs, mooreMap);
    assert.ok(mooreCode.includes('int moore_output(state_t state)'));
    assert.ok(mooreCode.includes('case STATE_RUN: return 42;'));
    assert.ok(mooreCode.includes('case STATE_ERROR_1: return 99;'));
    assert.ok(mooreCode.includes('case EV_START: return STATE_RUN;'));
  });

  test('Number / bit converter supports 8..256-bit bases, Gray code, bitwise ops, and byte arrays', () => {
    const conv8 = numConv.computeBaseConversion({ input: '-5', base: 'dec', width: 8, signed: true });
    assert.strictEqual(conv8.dec, '-5');
    assert.strictEqual(conv8.hex, '0xFB');
    assert.strictEqual(conv8.binmsb, '0b1111 1011');
    assert.strictEqual(conv8.binlsb, '0b1101 1111');
    assert.strictEqual(conv8.byteshex, '0xFB');

    // Gray round-trip
    const grayConv = numConv.computeBaseConversion({ input: '0b1111', base: 'gray', width: 8, signed: false });
    assert.strictEqual(grayConv.dec, '10'); // 0b1010 -> Gray 0b1111

    // 128-bit literal with C suffix and underscores
    const conv128 = numConv.computeBaseConversion({ input: '0x1234_5678_9ABC_DEF0_0000_0000_0000_0001ULL', base: 'auto', width: 128, signed: false });
    assert.strictEqual(conv128.hex, '0x123456789ABCDEF00000000000000001');

    // Bit operations
    assert.strictEqual(numConv.computeBitOperation({ a: '0xF0', b: '0x0F', op: 'or', width: 8 }).hex, '0xFF');
    assert.strictEqual(numConv.computeBitOperation({ a: '0xA5', b: '0x0F', op: 'and', width: 8 }).hex, '0x05');
    assert.strictEqual(numConv.computeBitOperation({ a: '0x81', b: '1', op: 'rol', width: 8 }).hex, '0x03');
    assert.strictEqual(numConv.computeBitOperation({ a: '0x81', b: '1', op: 'ror', width: 8 }).hex, '0xC0');
    assert.strictEqual(numConv.computeBitOperation({ a: '0xFF', b: '3', op: 'mask', width: 8 }).hex, '0x07');
    assert.strictEqual(numConv.computeBitOperation({ a: '0x0F', b: '0', op: 'not', width: 8 }).hex, '0xF0');

    // Byte array / endianness / bit order
    const arrBig = numConv.computeByteArray({ raw: '0x12 0x34', inputMode: 'auto', direction: 'normal', bitOrder: 'msb', aggregateEndian: 'big' });
    assert.strictEqual(arrBig.hexText, '0x1234');
    assert.strictEqual(arrBig.bitsText, '00010010 00110100');

    const arrLittleRev = numConv.computeByteArray({ raw: 'AB', inputMode: 'text', direction: 'reverse', bitOrder: 'lsb', aggregateEndian: 'little' });
    assert.strictEqual(arrLittleRev.bytesText, '0x42, 0x41');
    assert.strictEqual(arrLittleRev.hexText, '0x4142');
  });

  test('Character table handles code points, UTF-8, UTF-16, and numeric token parsing', () => {
    assert.deepStrictEqual(charTable.valuesFromText('Aé', 'codepoint'), [65, 233]);
    assert.deepStrictEqual(charTable.valuesFromText('Aé', 'utf8'), [65, 195, 169]);
    assert.deepStrictEqual(charTable.valuesFromText('😀', 'utf16'), [55357, 56832]);

    assert.strictEqual(charTable.textFromValues([65, 195, 169], 'utf8'), 'Aé');
    assert.strictEqual(charTable.textFromValues([55357, 56832], 'utf16'), '😀');
    assert.strictEqual(charTable.textFromValues([65, 66, 67], 'codepoint'), 'ABC');

    assert.deepStrictEqual(charTable.parseValues('65, 0x42; 0b1000011', 'auto'), [65, 66, 67]);
    assert.strictEqual(charTable.parseValues('not-a-number', 'decimal'), undefined);
    assert.strictEqual(charTable.formatValue(65, 'hexadecimal'), '0x41');
    assert.strictEqual(charTable.formatValue(65, 'binary'), '0b01000001');
  });

  test('Color value picker matches CviColorValueService formatting and opens without an active editor', async () => {
    const { CviColorValueService, formatColorValueForTest } = await import('../../services/cviColorValueService');
    const formats = [
      'hex-css',
      'hex-0x',
      'decimal-rgb-int',
      'rgb-function',
      'rgba-function',
      'c-rgb-list',
      'c-rgba-list',
      'c-rgb-brace',
      'c-rgba-brace',
      'cvi-make-color',
      'vba-rgb'
    ] as const;

    for (const fmt of formats) {
      assert.strictEqual(
        colorPicker.formatValue(fmt, '#1E90FF', 128),
        formatColorValueForTest(fmt, '#1E90FF', 128),
        `Client and server color format mismatch for ${fmt}`
      );
    }

    const origCreate = (vscode.window as any).createWebviewPanel;
    const origEditor = (vscode.window as any).activeTextEditor;
    let openedTitle = '';
    (vscode.window as any).activeTextEditor = undefined;
    (vscode.window as any).createWebviewPanel = (_viewType: string, title: string) => {
      openedTitle = title;
      return {
        title,
        webview: {
          html: '',
          cspSource: 'vscode-webview:',
          asWebviewUri: (uri: any) => uri,
          onDidReceiveMessage: () => ({ dispose: () => undefined })
        },
        onDidDispose: () => ({ dispose: () => undefined }),
        dispose: () => undefined
      };
    };

    try {
      const svc = new CviColorValueService(vscode.Uri.file(REPO_ROOT));
      await svc.openColorValuePicker();
      assert.strictEqual(openedTitle, 'Insert color value');
    } finally {
      (vscode.window as any).createWebviewPanel = origCreate;
      (vscode.window as any).activeTextEditor = origEditor;
    }
  });

  test('Tool webviews omit CVI prefix from tab titles and webviews do not use native alert/confirm/prompt', async () => {
    const { CviContextToolsService } = await import('../../services/cviContextToolsService');
    const origCreate = (vscode.window as any).createWebviewPanel;
    const origEditor = (vscode.window as any).activeTextEditor;
    const titles: string[] = [];
    (vscode.window as any).activeTextEditor = undefined;
    (vscode.window as any).createWebviewPanel = (_viewType: string, title: string) => {
      titles.push(title);
      return {
        title,
        webview: {
          html: '',
          cspSource: 'vscode-webview:',
          asWebviewUri: (uri: any) => uri,
          onDidReceiveMessage: () => ({ dispose: () => undefined })
        },
        onDidDispose: () => ({ dispose: () => undefined }),
        dispose: () => undefined
      };
    };

    try {
      const svc = new CviContextToolsService({ extensionUri: vscode.Uri.file(REPO_ROOT) } as any);
      await svc.openCharacterTable();
      await svc.openNumberConverter();
      await svc.openTruthTableDesigner();
      await svc.openDigitalFilterDesigner();
      assert.deepStrictEqual(titles, [
        'Character table / converter',
        'Number / bit converter',
        'Truth table / FSM designer',
        'Digital filter designer'
      ]);
      for (const title of titles) {
        assert.ok(!/^CVI:/i.test(title), `Tool tab title "${title}" must not have CVI: prefix`);
      }
    } finally {
      (vscode.window as any).createWebviewPanel = origCreate;
      (vscode.window as any).activeTextEditor = origEditor;
    }

    const jcLibSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'jcLibEmbedded.ts'), 'utf8');
    assert.ok(!/\b(alert|confirm|prompt)\s*\(/.test(jcLibSource), 'jcLibEmbedded webview scripts must use VS Code messages instead of browser alert/confirm/prompt');
    assert.ok(jcLibSource.includes("type: 'showAlert'"), 'jcLibEmbedded should route alerts through showAlert message');
  });

  test('CviFileSymbolsProvider and syncOutlineWithEditors reset Outline to empty state when all source windows close', async () => {
    const { CviFileSymbolsProvider, syncOutlineWithEditors } = await import('../../providers/cviFileSymbolsProvider');
    const { CviSymbolService } = await import('../../services/cviSymbolService');
    const provider = new CviFileSymbolsProvider(new CviSymbolService(REPO_ROOT, {} as any));
    const view: any = { description: '' };
    provider.attachView(view);

    // Initial empty state
    assert.strictEqual(provider.getSelectedFile(), undefined);
    assert.strictEqual(view.description, 'No file selected');
    const initialNodes = await provider.getChildren();
    assert.strictEqual(initialNodes.length, 1);
    assert.strictEqual((initialNodes[0] as any).kind, 'placeholder');

    // Open main.c
    const cEditor: any = { document: { uri: vscode.Uri.file('C:\\work\\main.c') } };
    syncOutlineWithEditors(provider, cEditor, ['C:\\work\\main.c']);
    assert.strictEqual(provider.getSelectedFile(), path.normalize('C:\\work\\main.c'));
    assert.strictEqual(view.description, 'main.c');

    // Focus webview while main.c is still open in background tab -> keep main.c
    syncOutlineWithEditors(provider, undefined, ['C:\\work\\main.c']);
    assert.strictEqual(provider.getSelectedFile(), path.normalize('C:\\work\\main.c'));

    // Close main.c (only .prj or no source windows remain) -> reset to initial empty state
    syncOutlineWithEditors(provider, undefined, ['C:\\work\\Demo.prj']);
    assert.strictEqual(provider.getSelectedFile(), undefined);
    assert.strictEqual(view.description, 'No file selected');
    const clearedNodes = await provider.getChildren();
    assert.strictEqual((clearedNodes[0] as any).kind, 'placeholder');
  });

  test('Outline declaration double-click and findImplementation navigate to same-file and cross-file definitions', async () => {
    const { CviFileSymbolsProvider } = await import('../../providers/cviFileSymbolsProvider');
    const { CviSymbolService } = await import('../../services/cviSymbolService');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-outline-impl-'));
    const cPath = path.join(tmpDir, 'module.c');
    const hPath = path.join(tmpDir, 'module.h');
    fs.writeFileSync(
      cPath,
      [
        'static int HelperFunc(int x);',
        'int PublicFunc(int y);',
        '',
        'static int HelperFunc(int x) {',
        '    return x + 1;',
        '}',
        '',
        'int PublicFunc(int y) {',
        '    return HelperFunc(y);',
        '}'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(hPath, 'int PublicFunc(int y);\n', 'utf8');

    const origOpen = vscode.workspace.openTextDocument;
    const origShow = vscode.window.showTextDocument;
    const visited: Array<{ file: string; line: number }> = [];
    (vscode.workspace as any).openTextDocument = async (uri: vscode.Uri) => ({ uri });
    (vscode.window as any).showTextDocument = async (doc: any) => {
      const editor: any = {
        document: doc,
        _sel: undefined,
        set selection(sel: any) {
          this._sel = sel;
          const pos = sel?.active ?? sel?.start ?? { line: 0 };
          visited.push({ file: path.resolve(doc.uri.fsPath), line: pos.line });
        },
        get selection() {
          return this._sel;
        },
        revealRange: () => undefined
      };
      return editor;
    };

    try {
      const svc = new CviSymbolService(REPO_ROOT, {} as any);
      const provider = new CviFileSymbolsProvider(svc);
      const cSymbols = await svc.symbolsForFile(cPath);
      const helperDecl = cSymbols.find((s) => s.name === 'HelperFunc' && s.isDeclaration);
      const helperDef = cSymbols.find((s) => s.name === 'HelperFunc' && s.isDefinition);
      assert.ok(helperDecl && helperDef, 'Expected both declaration and definition of HelperFunc');

      const declItem = provider.getTreeItem(helperDecl);
      assert.strictEqual(declItem.contextValue, 'cviFileSymbolDeclaration');
      assert.ok(String(declItem.tooltip).includes('Double-click to go to implementation'));

      // Single click reveals declaration; second click within 450 ms jumps to implementation
      await provider.reveal(helperDecl, 1000);
      assert.deepStrictEqual(visited[0], { file: path.resolve(cPath), line: helperDecl.line });
      await provider.reveal(helperDecl, 1200);
      assert.deepStrictEqual(visited[1], { file: path.resolve(cPath), line: helperDef.line });

      // Cross-file lookup from module.h -> module.c
      const hSymbols = await svc.symbolsForFile(hPath);
      const pubDecl = hSymbols.find((s) => s.name === 'PublicFunc' && s.isDeclaration);
      assert.ok(pubDecl, 'Expected PublicFunc declaration in module.h');
      const pubImpl = await svc.findImplementation(pubDecl);
      assert.ok(pubImpl, 'Expected PublicFunc implementation in module.c');
      assert.strictEqual(path.resolve(pubImpl.filePath), path.resolve(cPath));
      assert.strictEqual(pubImpl.line, 7);

      // Verify Ctrl+Shift+B keybinding in package.json
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      const buildKey = pkg.contributes.keybindings.find(
        (k: any) => k.key === 'ctrl+shift+b' && k.command === 'labwindowsCvi.build'
      );
      assert.ok(buildKey, 'package.json must map ctrl+shift+b to labwindowsCvi.build');
      assert.strictEqual(buildKey.when, 'labwindowsCvi.activeProjectExists && !inDebugMode');
    } finally {
      (vscode.workspace as any).openTextDocument = origOpen;
      (vscode.window as any).showTextDocument = origShow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('HomePanel renders configuration tag to the right of target type using unified format and aligns installation buttons with path', async () => {
    const { HomePanel } = await import('../../views/homePanel');
    const origCreate = (vscode.window as any).createWebviewPanel;
    const origGetConfig = vscode.workspace.getConfiguration;
    let renderedHtml = '';

    (vscode.window as any).createWebviewPanel = () => ({
      title: 'Home',
      iconPath: undefined,
      webview: {
        get html() { return renderedHtml; },
        set html(v: string) { renderedHtml = v; },
        cspSource: 'vscode-webview:',
        asWebviewUri: (uri: any) => uri,
        onDidReceiveMessage: () => ({ dispose: () => undefined })
      },
      onDidDispose: () => ({ dispose: () => undefined }),
      reveal: () => undefined,
      dispose: () => undefined
    });
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, def?: any) => {
        if (key === 'customBuildConfiguration') return '';
        if (key === 'showHomeOnStartup') return true;
        if (key === 'buildEngine') return 'ninja';
        return def;
      },
      update: async () => undefined
    });

    try {
      const ref = { index: 1, name: 'App', relativePath: 'App.prj', absolutePath: 'C:\\work\\App.prj', exists: true };
      const home = new HomePanel(
        { extensionUri: vscode.Uri.file(REPO_ROOT), extensionPath: REPO_ROOT, extension: { packageJSON: { version: '0.1.0' } } } as any,
        {
          currentWorkspace: { path: 'C:\\work\\App.cws', name: 'App', activeProjectIndex: 1, projects: [ref] },
          activeProjectRef: ref,
          getProject: () => ({ targetType: 'Executable' }),
          onDidChange: () => ({ dispose: () => undefined })
        } as any,
        { buildMode: 'debug' } as any,
        { getActiveInstallation: () => ({ root: 'C:\\CVI2020', label: 'CVI2020', version: '20.0' }) } as any
      );
      home.show();
      assert.ok(renderedHtml.includes('<span class="tag">Executable</span><span class="tag">Debug x86</span>'), 'Mode tag must appear to the right of target type with formatted label');
      assert.ok(renderedHtml.includes('class="installation-path-row"'), 'Installation path and buttons must share the aligned row container');
      home.dispose();
    } finally {
      (vscode.window as any).createWebviewPanel = origCreate;
      (vscode.workspace as any).getConfiguration = origGetConfig;
    }
  });
});
