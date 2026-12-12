import * as vscode from 'vscode';
import { escapeHtml } from '../utils/textUtils';
import { renderWebviewTemplate, safeScriptJson, webviewLocalResourceRoots } from '../utils/webviewUtils';

/**
 * Inserts or replaces text at every active selection in `editor`.
 */
export async function insertTextAtEditorSelections(editor: vscode.TextEditor, text: string): Promise<void> {
  const selections = editor.selections.length > 0 ? editor.selections : [editor.selection];
  await editor.edit((editBuilder) => {
    for (const selection of selections) {
      if (selection.isEmpty) {
        editBuilder.insert(selection.active, text);
      } else {
        editBuilder.replace(selection, text);
      }
    }
  });
}

type CharacterValueMode = 'codepoint' | 'utf8' | 'utf16';

function codePointLabel(value: number): string {
    if (value === 0x20) return 'SPACE';
    if (value === 0x09) return 'TAB';
    if (value === 0x0A) return 'LF';
    if (value === 0x0D) return 'CR';
    if (value < 0x20 || value === 0x7F) return `CTRL ${value}`;
    try { return String.fromCodePoint(value); } catch { return '?'; }
}

function stringToNumericValues(value: string, mode: CharacterValueMode): number[] {
    const text = String(value ?? '');
    if (mode === 'utf8') return Array.from(Buffer.from(text, 'utf8'));
    if (mode === 'utf16') {
        const values: number[] = [];
        for (let index = 0; index < text.length; index += 1) values.push(text.charCodeAt(index));
        return values;
    }
    return Array.from(text).map((character) => character.codePointAt(0) ?? 0);
}

function normalizeNumericToken(token: string, preferredBase: 'auto' | 'decimal' | 'hexadecimal' | 'binary' = 'auto'): number | undefined {
    const clean = String(token || '').trim().replace(/[,;]+$/g, '').replace(/_/g, '');
    if (!clean) return undefined;
    const signed = clean.match(/^([+-]?)(.*)$/);
    const sign = signed?.[1] === '-' ? -1 : 1;
    const body = signed?.[2] ?? clean;
    let parsed: number;
    if (preferredBase === 'hexadecimal' || /^0x[0-9a-f]+$/i.test(body) || /^[0-9a-f]+h$/i.test(body)) {
        const hex = body.replace(/^0x/i, '').replace(/h$/i, '');
        if (!/^[0-9a-f]+$/i.test(hex)) return undefined;
        parsed = Number.parseInt(hex, 16);
    } else if (preferredBase === 'binary' || /^0b[01]+$/i.test(body) || /^[01]+b$/i.test(body)) {
        const bin = body.replace(/^0b/i, '').replace(/b$/i, '');
        if (!/^[01]+$/.test(bin)) return undefined;
        parsed = Number.parseInt(bin, 2);
    } else {
        if (!/^[0-9]+$/.test(body)) return undefined;
        parsed = Number.parseInt(body, 10);
    }
    if (!Number.isFinite(parsed)) return undefined;
    return sign * parsed;
}

function numericValuesToString(values: number[], mode: CharacterValueMode): string | undefined {
    if (mode === 'utf8') {
        if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 0xFF)) return undefined;
        return Buffer.from(values).toString('utf8');
    }
    if (mode === 'utf16') {
        if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 0xFFFF)) return undefined;
        return String.fromCharCode(...values);
    }
    if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 0x10FFFF)) return undefined;
    try { return String.fromCodePoint(...values); } catch { return undefined; }
}

function parseNumericValues(text: string, preferredBase: 'auto' | 'decimal' | 'hexadecimal' | 'binary' = 'auto'): number[] | undefined {
    const tokens = String(text || '').trim().split(/[\\s,;|]+/).filter(Boolean);
    if (!tokens.length) return undefined;
    const values: number[] = [];
    for (const token of tokens) {
        const value = normalizeNumericToken(token, preferredBase);
        if (value === undefined) return undefined;
        values.push(value);
    }
    return values;
}

async function convertSelectedTextToDecimalValues(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selections.length === 0 || editor.selections.every((selection) => selection.isEmpty)) {
        void vscode.window.showInformationMessage('Select a character or string before converting it to decimal values.');
        return;
    }
    const encoding = await vscode.window.showQuickPick([
        { label: 'Unicode code points', description: 'A → 65, é → 233, 😀 → 128512', value: 'codepoint' as CharacterValueMode },
        { label: 'UTF-8 bytes', description: 'é → 195 169', value: 'utf8' as CharacterValueMode },
        { label: 'UTF-16 code units', description: '😀 → 55357 56832', value: 'utf16' as CharacterValueMode }
    ], { title: 'Convert selected text to decimal values', ignoreFocusOut: true });
    if (!encoding) return;
    await editor.edit((builder) => {
        for (const selection of editor.selections) {
            if (selection.isEmpty) continue;
            const selected = editor.document.getText(selection);
            const values = stringToNumericValues(selected, encoding.value).map((value) => String(value)).join(' ');
            builder.replace(selection, values);
        }
    });
}

async function convertSelectedNumbersToText(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selections.length === 0 || editor.selections.every((selection) => selection.isEmpty)) {
        void vscode.window.showInformationMessage('Select decimal values before converting them to text.');
        return;
    }
    const mode = await vscode.window.showQuickPick([
        { label: 'Unicode code points', description: '65 66 67 → ABC', value: 'codepoint' as CharacterValueMode },
        { label: 'UTF-8 bytes', description: '195 169 → é', value: 'utf8' as CharacterValueMode },
        { label: 'UTF-16 code units', description: '55357 56832 → 😀', value: 'utf16' as CharacterValueMode }
    ], { title: 'Convert decimal values to text', ignoreFocusOut: true });
    if (!mode) return;
    const replacements = editor.selections.map((selection) => {
        if (selection.isEmpty) return undefined;
        const selectedText = editor.document.getText(selection);
        const leadingWhitespace = selectedText.match(/^\s*/)?.[0] ?? '';
        const trailingWhitespace = selectedText.match(/\s*$/)?.[0] ?? '';
        const values = parseNumericValues(selectedText.trim(), 'auto');
        const converted = values ? numericValuesToString(values, mode.value) : undefined;
        return converted === undefined ? undefined : { selection, text: `${leadingWhitespace}${converted}${trailingWhitespace}` };
    });
    if (replacements.some((entry) => !entry)) {
        void vscode.window.showErrorMessage('The selected text must contain supported decimal, hexadecimal or binary numeric values separated by spaces, commas or semicolons.');
        return;
    }
    await editor.edit((builder) => {
        for (const replacement of replacements) if (replacement) builder.replace(replacement.selection, replacement.text);
    });
}

function buildCharacterTableHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  initialText: string
): string {
  const safeInitialText = String(initialText || 'A');
  const toHexLocal = (value: number, width = 2): string => '0x' + Number(value).toString(16).toUpperCase().padStart(width, '0');
  const toBinLocal = (value: number, width = 8): string => '0b' + Number(value).toString(2).padStart(width, '0');
  const controlNames = ['NUL', 'SOH', 'STX', 'ETX', 'EOT', 'ENQ', 'ACK', 'BEL', 'BS', 'TAB', 'LF', 'VT', 'FF', 'CR', 'SO', 'SI', 'DLE', 'DC1', 'DC2', 'DC3', 'DC4', 'NAK', 'SYN', 'ETB', 'CAN', 'EM', 'SUB', 'ESC', 'FS', 'GS', 'RS', 'US'];
  const describeCodeLocal = (value: number): string => {
    if (value < 32) return controlNames[value] || 'CTRL';
    if (value === 32) return 'SPACE';
    if (value === 127) return 'DEL';
    if (value === 160) return 'NO-BREAK SPACE';
    return '';
  };
  const printableCharLocal = (value: number): string => {
    if (value === 32) return '␠';
    if (value < 32 || value === 127) return '␀';
    try { return String.fromCodePoint(value); } catch { return '?'; }
  };
  const cEscapeLocal = (value: number): string => {
    if (value === 9) return '\\t';
    if (value === 10) return '\\n';
    if (value === 13) return '\\r';
    if (value === 0) return '\\0';
    if (value === 34) return '\\"';
    if (value === 39) return "\\'";
    if (value === 92) return '\\\\';
    if (value < 32 || value === 127) return '\\x' + value.toString(16).toUpperCase().padStart(2, '0');
    try { return String.fromCodePoint(value); } catch { return '?'; }
  };
  const utf8BytesForCodePointLocal = (codePoint: number): number[] => Array.from(Buffer.from(String.fromCodePoint(codePoint), 'utf8'));
  const tableData = Array.from({ length: 256 }, (_unused, value) => ({
    char: printableCharLocal(value),
    name: describeCodeLocal(value),
    dec: String(value),
    hex: toHexLocal(value, 2),
    binary: toBinLocal(value, 8),
    cEscape: cEscapeLocal(value),
    utf8: utf8BytesForCodePointLocal(value).map((byte) => toHexLocal(byte, 2)).join(' '),
    utf16: toHexLocal(value, 4)
  }));
  const renderFallbackRow = (row: typeof tableData[number]): string =>
    `<tr><td>${escapeHtml(row.char)}</td><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.dec)}</td><td>${escapeHtml(row.hex)}</td><td>${escapeHtml(row.binary)}</td><td>${escapeHtml(row.cEscape)}</td><td>${escapeHtml(row.utf8)}</td><td>${escapeHtml(row.utf16)}</td></tr>`;
  const initialValues = stringToNumericValues(safeInitialText, 'codepoint').map((value) => String(value)).join(' ');
  const fallbackRows = tableData.slice(0, 128).map(renderFallbackRow).join('');

  return renderWebviewTemplate(webview, extensionUri, 'character-table', {
    INITIAL_TEXT: escapeHtml(safeInitialText),
    INITIAL_VALUES: escapeHtml(initialValues),
    FALLBACK_ROWS: fallbackRows,
    INITIAL_STATE: safeScriptJson({ initialText: safeInitialText, tableData })
  });
}

async function openCharacterTable(context: vscode.ExtensionContext): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const initialText = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : 'A';
  const panel = vscode.window.createWebviewPanel(
    'cviCharacterTable',
    'CVI: Character table / converter',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: webviewLocalResourceRoots(context.extensionUri) }
  );
  panel.webview.html = buildCharacterTableHtml(panel.webview, context.extensionUri, initialText);
  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'copyCharacterValue' && typeof message.text === 'string') {
      await vscode.env.clipboard.writeText(message.text);
      void vscode.window.showInformationMessage('Copied character conversion value to clipboard.');
      return;
    }
    if (message.type === 'insertCharacterValue' && typeof message.text === 'string') {
      const activeEditor = vscode.window.activeTextEditor || editor;
      if (!activeEditor) {
        void vscode.window.showErrorMessage('Open a text editor before inserting a character conversion value.');
        return;
      }
      await insertTextAtEditorSelections(activeEditor, message.text);
      panel.dispose();
    }
  });
}

async function openNumberConverter(context: vscode.ExtensionContext): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const initialText = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : '0x2A';
  const initial = escapeHtml(initialText && initialText.trim() ? initialText.trim() : '0x2A');
  const panel = vscode.window.createWebviewPanel(
    'cviNumberBitConverter',
    'CVI: Number / bit converter',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: webviewLocalResourceRoots(context.extensionUri) }
  );
  panel.webview.html = renderWebviewTemplate(panel.webview, context.extensionUri, 'number-bit-converter', {
    INITIAL: initial
  });
  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'copyNumberValue' && typeof message.text === 'string') {
      await vscode.env.clipboard.writeText(message.text);
      void vscode.window.showInformationMessage('Copied number conversion value to clipboard.');
      return;
    }
    if (message.type === 'insertNumberValue' && typeof message.text === 'string') {
      const activeEditor = vscode.window.activeTextEditor || editor;
      if (!activeEditor) {
        void vscode.window.showErrorMessage('Open a text editor before inserting a number conversion value.');
        return;
      }
      await insertTextAtEditorSelections(activeEditor, message.text);
      panel.dispose();
    }
  });
}

async function openTruthTableDesigner(context: vscode.ExtensionContext): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const panel = vscode.window.createWebviewPanel(
    'cviTruthTableDesigner',
    'CVI: Truth table / FSM designer',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: webviewLocalResourceRoots(context.extensionUri) }
  );
  panel.webview.html = renderWebviewTemplate(panel.webview, context.extensionUri, 'truth-table-designer');
  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'copyLogicValue' && typeof message.text === 'string') {
      await vscode.env.clipboard.writeText(message.text);
      void vscode.window.showInformationMessage('Copied logic/FSM artifact to clipboard.');
      return;
    }
    if (message.type === 'insertLogicValue' && typeof message.text === 'string') {
      const activeEditor = vscode.window.activeTextEditor || editor;
      if (!activeEditor) {
        void vscode.window.showErrorMessage('Open a text editor before inserting a logic/FSM artifact.');
        return;
      }
      await insertTextAtEditorSelections(activeEditor, message.text);
      panel.dispose();
    }
  });
}

async function openDigitalFilterDesigner(context: vscode.ExtensionContext): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const initialText = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : '';
  const panel = vscode.window.createWebviewPanel(
    'cviDigitalFilterDesigner',
    'CVI: Digital filter designer',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: webviewLocalResourceRoots(context.extensionUri) }
  );
  panel.webview.html = renderWebviewTemplate(panel.webview, context.extensionUri, 'digital-filter-designer', {
    INITIAL_STATE: safeScriptJson({ seedText: initialText || '' })
  });
  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'copyFilterValue' && typeof message.text === 'string') {
      await vscode.env.clipboard.writeText(message.text);
      void vscode.window.showInformationMessage('Copied digital filter artifact to clipboard.');
      return;
    }
    if (message.type === 'insertFilterValue' && typeof message.text === 'string') {
      const activeEditor = vscode.window.activeTextEditor || editor;
      if (!activeEditor) {
        void vscode.window.showErrorMessage('Open a text editor before inserting a digital filter artifact.');
        return;
      }
      await insertTextAtEditorSelections(activeEditor, message.text);
      panel.dispose();
    }
  });
}




export class CviContextToolsService {
  constructor(private readonly context: vscode.ExtensionContext) {}

  openCharacterTable(): Promise<void> {
    return openCharacterTable(this.context);
  }

  convertSelectedTextToDecimalValues(): Promise<void> {
    return convertSelectedTextToDecimalValues();
  }

  convertSelectedNumbersToText(): Promise<void> {
    return convertSelectedNumbersToText();
  }

  openNumberConverter(): Promise<void> {
    return openNumberConverter(this.context);
  }

  openTruthTableDesigner(): Promise<void> {
    return openTruthTableDesigner(this.context);
  }

  openDigitalFilterDesigner(): Promise<void> {
    return openDigitalFilterDesigner(this.context);
  }
}
