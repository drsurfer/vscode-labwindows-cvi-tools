import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const templateCache = new Map<string, string>();

/**
 * Generates a cryptographically random 32-character alphanumeric nonce for Content Security Policy headers.
 */
export function makeNonce(): string {
  return crypto.randomBytes(24).toString('base64url').slice(0, 32);
}

/**
 * Serializes a value to JSON with `<`, `>`, and `&` escaped so it can be embedded safely inside `<script type="application/json">`.
 */
export function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/**
 * Resolves the extension root URI, falling back to the package root directory when invoked from headless unit tests.
 */
export function resolveExtensionUri(extensionUri?: vscode.Uri): vscode.Uri {
  if (extensionUri) {
    return extensionUri;
  }
  return vscode.Uri.file(path.resolve(__dirname, '..', '..'));
}

/**
 * Returns standard `localResourceRoots` restricting webview asset access to the extension's `media` directory.
 */
export function webviewLocalResourceRoots(extensionUri?: vscode.Uri, extraRoots: vscode.Uri[] = []): vscode.Uri[] {
  const root = resolveExtensionUri(extensionUri);
  const mediaUri = vscode.Uri.joinPath(root, 'media');
  return [mediaUri, ...extraRoots];
}

/**
 * Resolves the `asWebviewUri` for a file inside `media/webviews/<folder>/`, falling back cleanly in minimal test mocks.
 */
export function resolveWebviewAssetUri(
  webview: vscode.Webview,
  extensionUri: vscode.Uri | undefined,
  folder: string,
  filename: string
): string {
  const root = resolveExtensionUri(extensionUri);
  const fileUri = vscode.Uri.joinPath(root, 'media', 'webviews', folder, filename);
  return typeof webview.asWebviewUri === 'function'
    ? webview.asWebviewUri(fileUri).toString()
    : fileUri.toString();
}

/**
 * Loads an HTML template from `media/webviews/<folder>/index.html` and interpolates CSP, nonce, external asset URIs,
 * and panel-specific `{{TOKEN}}` placeholders.
 */
export function renderWebviewTemplate(
  webview: vscode.Webview,
  extensionUri: vscode.Uri | undefined,
  folder: string,
  tokens: Record<string, string> = {}
): string {
  const root = resolveExtensionUri(extensionUri);
  const templatePath = path.join(root.fsPath, 'media', 'webviews', folder, 'index.html');
  let template = templateCache.get(templatePath);
  if (template === undefined) {
    template = fs.readFileSync(templatePath, 'utf8');
    templateCache.set(templatePath, template);
  }

  const nonce = makeNonce();
  const cspSource = webview.cspSource ?? 'vscode-webview:';
  const styleUri = resolveWebviewAssetUri(webview, root, folder, 'styles.css');
  const scriptUri = resolveWebviewAssetUri(webview, root, folder, 'client.js');

  const allTokens: Record<string, string> = {
    CSP_SOURCE: cspSource,
    NONCE: nonce,
    STYLE_URI: styleUri,
    SCRIPT_URI: scriptUri,
    ...tokens
  };

  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(allTokens, key) ? allTokens[key] : match
  );
}
