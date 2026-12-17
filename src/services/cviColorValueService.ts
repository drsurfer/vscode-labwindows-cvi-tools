import * as vscode from 'vscode';
import { escapeHtml } from '../utils/textUtils';
import { renderWebviewTemplate, safeScriptJson, webviewLocalResourceRoots } from '../utils/webviewUtils';
import { insertTextAtEditorSelections } from './cviContextToolsService';

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

type ColorFormat =
  | 'hex-css'
  | 'hex-0x'
  | 'decimal-rgb-int'
  | 'rgb-function'
  | 'rgba-function'
  | 'c-rgb-list'
  | 'c-rgba-list'
  | 'c-rgb-brace'
  | 'c-rgba-brace'
  | 'cvi-make-color'
  | 'vba-rgb';

interface ColorFormatDefinition {
  value: ColorFormat;
  label: string;
  description: string;
}

export class CviColorValueService {
  constructor(private readonly extensionUri?: vscode.Uri) {}

  async openColorValuePicker(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const selectedText = editor && !editor.selection.isEmpty
      ? editor.document.getText(editor.selection).trim()
      : '';
    const initialHex = /^#?[0-9A-Fa-f]{6}$/.test(selectedText) || /^0x[0-9A-Fa-f]{6}$/.test(selectedText)
      ? normalizeColorHexInput(selectedText)
      : '#000000';

    const initialFormat = inferInitialFormat(selectedText);
    const panel = vscode.window.createWebviewPanel(
      'cviColorValuePicker',
      'Insert color value',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: webviewLocalResourceRoots(this.extensionUri)
      }
    );

    panel.webview.html = buildColorValuePickerHtml(panel.webview, this.extensionUri, initialHex, initialFormat, 255);
    panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== 'object') {
        return;
      }
      const payload = message as { type?: unknown; text?: unknown };
      if (payload.type === 'cancel') {
        panel.dispose();
        return;
      }
      if (payload.type === 'copyColor' && typeof payload.text === 'string') {
        await vscode.env.clipboard.writeText(payload.text);
        vscode.window.showInformationMessage('Copied color value to clipboard.');
        return;
      }
      if (payload.type === 'insertColor' && typeof payload.text === 'string') {
        const activeEditor = vscode.window.activeTextEditor || editor;
        if (!activeEditor) {
          void vscode.window.showErrorMessage('Open a text editor before inserting a color value.');
          return;
        }
        await insertTextAtEditorSelections(activeEditor, payload.text);
        panel.dispose();
      }
    });
  }
}

function inferInitialFormat(selectedText: string): ColorFormat {
  const value = selectedText.trim();
  if (/^0x[0-9A-Fa-f]{6}$/.test(value)) {
    return 'hex-0x';
  }
  if (/^rgba\s*\(/i.test(value)) {
    return 'rgba-function';
  }
  if (/^rgb\s*\(/i.test(value)) {
    return 'rgb-function';
  }
  if (/^MakeColor\s*\(/i.test(value)) {
    return 'cvi-make-color';
  }
  if (/^RGB\s*\(/.test(value)) {
    return 'vba-rgb';
  }
  return 'hex-css';
}

function clampColorByte(value: unknown): number {
  const numeric = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.max(0, Math.min(255, numeric));
}

function normalizeColorHexInput(value: unknown): string {
  const trimmed = String(value ?? '').trim();
  const cleaned = trimmed.replace(/^#/, '').replace(/^0x/i, '');
  if (/^[0-9A-Fa-f]{6}$/.test(cleaned)) {
    return `#${cleaned.toUpperCase()}`;
  }
  return '#000000';
}

function rgbFromHex(hex: string): RgbColor {
  const normalized = normalizeColorHexInput(hex).slice(1);
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16)
  };
}

function buildColorValuePickerHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri | undefined,
  initialHex: string,
  initialFormat: ColorFormat,
  initialAlpha: number
): string {
  const safeInitialHex = normalizeColorHexInput(initialHex);
  const safeInitialFormat = String(initialFormat || 'hex-css');
  const safeInitialAlpha = clampColorByte(initialAlpha);
  const formats: ColorFormatDefinition[] = [
    { value: 'hex-css', label: '#RRGGBB', description: 'CSS / HTML / generic hexadecimal value' },
    { value: 'hex-0x', label: '0xRRGGBB', description: 'C/CVI hexadecimal integer notation' },
    { value: 'decimal-rgb-int', label: 'Decimal RGB integer', description: '24-bit RGB decimal value: R*65536 + G*256 + B' },
    { value: 'rgb-function', label: 'rgb(r, g, b)', description: 'CSS-style RGB function' },
    { value: 'rgba-function', label: 'rgba(r, g, b, a)', description: 'CSS-style RGBA function with alpha normalized to 0..1' },
    { value: 'c-rgb-list', label: 'r, g, b', description: 'Decimal channel list for C/CVI function arguments' },
    { value: 'c-rgba-list', label: 'r, g, b, a', description: 'Decimal channel list with alpha' },
    { value: 'c-rgb-brace', label: '{ r, g, b }', description: 'C initializer-style RGB list' },
    { value: 'c-rgba-brace', label: '{ r, g, b, a }', description: 'C initializer-style RGBA list' },
    { value: 'cvi-make-color', label: 'MakeColor(r, g, b)', description: 'LabWindows/CVI MakeColor helper-style value' },
    { value: 'vba-rgb', label: 'RGB(r, g, b)', description: 'RGB macro/helper style value, useful for Win32/VBA-like APIs' }
  ];
  const optionHtml = formats
    .map((entry) => `<option value="${escapeHtml(entry.value)}" title="${escapeHtml(entry.description)}"${entry.value === safeInitialFormat ? ' selected' : ''}>${escapeHtml(entry.label)}</option>`)
    .join('');

  return renderWebviewTemplate(webview, extensionUri, 'color-value-picker', {
    INITIAL_HEX: escapeHtml(safeInitialHex),
    INITIAL_ALPHA: String(safeInitialAlpha),
    FORMAT_OPTIONS: optionHtml,
    INITIAL_STATE: safeScriptJson({ initialHex: safeInitialHex })
  });
}

export function formatColorValueForTest(format: ColorFormat, hex: string, alphaValue = 255): string {
  const normalized = normalizeColorHexInput(hex);
  const { r, g, b } = rgbFromHex(normalized);
  const a = clampColorByte(alphaValue);
  const bareHex = normalized.slice(1);
  const decimal = (r << 16) + (g << 8) + b;
  switch (format) {
    case 'hex-0x': return `0x${bareHex}`;
    case 'decimal-rgb-int': return String(decimal);
    case 'rgb-function': return `rgb(${r}, ${g}, ${b})`;
    case 'rgba-function': return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3).replace(/0+$/,'').replace(/\.$/,'')})`;
    case 'c-rgb-list': return `${r}, ${g}, ${b}`;
    case 'c-rgba-list': return `${r}, ${g}, ${b}, ${a}`;
    case 'c-rgb-brace': return `{ ${r}, ${g}, ${b} }`;
    case 'c-rgba-brace': return `{ ${r}, ${g}, ${b}, ${a} }`;
    case 'cvi-make-color': return `MakeColor(${r}, ${g}, ${b})`;
    case 'vba-rgb': return `RGB(${r}, ${g}, ${b})`;
    case 'hex-css':
    default: return normalized;
  }
}
