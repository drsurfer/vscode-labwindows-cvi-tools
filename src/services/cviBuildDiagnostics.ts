import * as path from 'path';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { formatWindowsLocalDateTime } from '../utils/win32Utils';

export interface ParsedCviDiagnostic {
  severity: 'error' | 'warning' | 'note';
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
  sourceLine?: string;
  hint?: string;
  toolLabel: string;
  rawLine: string;
}

export function formatConfigurationLabel(mode: string, customConfig?: string): string {
  const trimmed = customConfig?.trim();
  if (trimmed) {
    return trimmed;
  }
  switch (mode) {
    case 'debug':
      return 'Debug x86';
    case 'release':
      return 'Release x86';
    case 'debug64':
      return 'Debug x64';
    case 'release64':
      return 'Release x64';
    default:
      return mode;
  }
}

export function formatCviDiagnosticConcise(diagnostic: ParsedCviDiagnostic): string {
  if (diagnostic.rawLine && /line\s+\d+/i.test(diagnostic.rawLine)) {
    return diagnostic.rawLine.trim();
  }
  const fileStr = diagnostic.file ? `"${diagnostic.file}"` : '<unknown>';
  const lineStr = diagnostic.line !== undefined ? `, line ${diagnostic.line}` : '';
  const colStr = diagnostic.column !== undefined ? `, column ${diagnostic.column}` : '';
  const sevStr = diagnostic.severity === 'error' ? 'error' : diagnostic.severity === 'warning' ? 'warning' : 'note';
  return `${fileStr}${lineStr}${colStr}: ${sevStr}: ${diagnostic.message}`;
}

export function countCompiledSources(files: Array<{ absolutePath: string; excluded: boolean; compileIntoObjectFile: boolean }>): number {
  return files.filter((file) => !file.excluded && file.compileIntoObjectFile && path.extname(file.absolutePath).toLowerCase() === '.c').length;
}

export function formatDateTime(date: Date): string {
  return formatWindowsLocalDateTime(date);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

export function indentBlock(text: string, prefix: string): string {
  return text.split(/\r?\n/).map((line) => `${prefix}${line}`).join('\n');
}

export function formatDiagnosticLocation(diagnostic: ParsedCviDiagnostic): string {
  if (!diagnostic.file) {
    return '';
  }
  if (diagnostic.line !== undefined && diagnostic.column !== undefined) {
    return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`;
  }
  if (diagnostic.line !== undefined) {
    return `${diagnostic.file}:${diagnostic.line}`;
  }
  return diagnostic.file;
}

export function parseCviDiagnostics(output: string, toolLabel: string, cwd?: string): ParsedCviDiagnostic[] {
  const diagnostics: ParsedCviDiagnostic[] = [];
  const lines = output.split(/\r?\n/);
  const compilingLine = /^\s*Compiling\s+(.+?\.(?:c|cpp|cc|cxx))\s*$/i;
  const compiledFiles = new Map<string, string>();
  let lastCompiledFile: string | undefined;
  const gccLocation = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/i;
  const gccLocationNoColumn = /^(.+?):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/i;
  const msvcLocation = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(fatal error|error|warning)\s*([A-Z]+\d+)?\s*:\s*(.+)$/i;
  const cviQuotedLocation = /^"?([^"\r\n]+?\.(?:c|h|uir|prj))"?\s*,?\s*line\s+(\d+)(?:\s*,?\s*column\s+(\d+))?\s*[:\-]\s*(fatal error|error|warning|note)\s*[:\-]?\s*(.+)$/i;
  const cviLocation = /^(.+?\.(?:c|h|uir|prj))\s*\((\d+)(?:\s*,\s*(\d+))?\)\s*[:\-]\s*(fatal error|error|warning|note)\s*[:\-]?\s*(.+)$/i;
  const cviCodeFirst = /^(fatal error|error|warning|note)\s*(?:([A-Z]+\d+|\-?\d+)\s*)?[:\-]\s*(.+)$/i;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const compilingMatch = line.match(compilingLine);
    if (compilingMatch) {
      const fullCompiledPath = resolveDiagnosticFile(compilingMatch[1], cwd);
      lastCompiledFile = fullCompiledPath;
      compiledFiles.set(path.basename(fullCompiledPath).toLowerCase(), fullCompiledPath);
      continue;
    }
    let match = line.match(gccLocation);
    if (match) {
      const message = match[5].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: Number(match[3]),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(gccLocationNoColumn);
    if (match) {
      const message = match[4].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[3]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(msvcLocation);
    if (match) {
      const message = match[6].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: match[3] ? Number(match[3]) : undefined,
        code: match[5]?.trim(),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(cviQuotedLocation) ?? line.match(cviLocation);
    if (match) {
      const message = match[5].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: match[3] ? Number(match[3]) : undefined,
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }

    const linkerDiagnostic = parseLinkerDiagnostic(line, toolLabel);
    if (linkerDiagnostic) {
      diagnostics.push(linkerDiagnostic);
      continue;
    }

    match = line.trim().match(cviCodeFirst);
    if (match && isLikelyCviDiagnosticLine(line)) {
      const message = match[3].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[1]),
        code: match[2]?.trim(),
        message,
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
    }
  }

  return coalesceDiagnostics(diagnostics);
}

export function resolveDiagnosticFile(
  rawFile: string,
  cwd?: string,
  compiledFiles?: Map<string, string>,
  lastCompiledFile?: string
): string {
  let cleaned = normalizeRuntimePath(rawFile.trim().replace(/^["']+|["']+$/g, '').trim());
  if (/^[\\/][^\\/]/.test(cleaned) && !/^[a-zA-Z]:/.test(cleaned)) {
    cleaned = cleaned.replace(/^[\\/]+/, '');
  }
  if (path.isAbsolute(cleaned)) {
    return cleaned;
  }
  const baseLower = path.basename(cleaned).toLowerCase();
  if (lastCompiledFile && path.basename(lastCompiledFile).toLowerCase() === baseLower) {
    return lastCompiledFile;
  }
  const fromCompiled = compiledFiles?.get(baseLower);
  if (fromCompiled) {
    return fromCompiled;
  }
  if (cwd && cleaned) {
    return path.resolve(cwd, cleaned);
  }
  return cleaned;
}

export function normalizeSeverity(value: string): ParsedCviDiagnostic['severity'] {
  if (/warning/i.test(value)) {
    return 'warning';
  }
  if (/note/i.test(value)) {
    return 'note';
  }
  return 'error';
}

export function findLikelySourceLine(lines: string[], start: number): string | undefined {
  for (let index = start; index < Math.min(lines.length, start + 3); index++) {
    const candidate = lines[index]?.trimEnd();
    if (!candidate || /^\s*\^/.test(candidate) || /^\s*~/.test(candidate)) {
      continue;
    }
    if (/^(?:In file included from|from )/i.test(candidate)) {
      continue;
    }
    if (/^.+?:\d+(:\d+)?:\s*(fatal error|error|warning|note):/i.test(candidate)) {
      continue;
    }
    return candidate;
  }
  return undefined;
}

export function parseLinkerDiagnostic(line: string, toolLabel: string): ParsedCviDiagnostic | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  const patterns: Array<{ regex: RegExp; message?: (match: RegExpMatchArray) => string }> = [
    { regex: /undefined reference to [`'](.+?)[`']/i, message: (match) => `undefined reference to ${match[1]}` },
    { regex: /unresolved external symbol\s+(.+)/i, message: (match) => `unresolved external symbol ${match[1]}` },
    { regex: /cannot find\s+(-l\S+)/i, message: (match) => `cannot find ${match[1]}` },
    { regex: /cannot open (?:input )?file\s+[`']?(.+?)[`']?$/i, message: (match) => `cannot open input file ${match[1]}` },
    { regex: /multiple definition of [`'](.+?)[`']/i, message: (match) => `multiple definition of ${match[1]}` },
    { regex: /ld(?:\.exe)?:\s+cannot find\s+(.+)/i, message: (match) => `cannot find ${match[1]}` },
    { regex: /collect2(?:\.exe)?: error: ld returned \d+ exit status/i },
    { regex: /link(?:\.exe)?\s*:\s*fatal error/i }
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern.regex);
    if (match) {
      const message = pattern.message ? pattern.message(match) : trimmed;
      return {
        severity: 'error',
        message,
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      };
    }
  }
  return undefined;
}

export function hintForDiagnostic(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (lower.includes('undeclared identifier') || lower.includes('not declared in this scope')) {
    return 'The identifier is used without a visible declaration. Check the variable name, include the declaring header, or use the correct object/member scope.';
  }
  if (lower.includes('missing prototype') || lower.includes('implicit declaration')) {
    return 'A function is called without a visible prototype. Include the correct header or generate/update prototypes for the CVI source file.';
  }
  if (lower.includes('incompatible pointer') || lower.includes('different levels of indirection')) {
    return 'Check pointer type, address-of/dereference usage and CVI API parameter types. This often comes from passing a value where a pointer is expected, or the reverse.';
  }
  if (lower.includes('too few arguments') || lower.includes('too many arguments') || lower.includes('argument') && lower.includes('incompatible')) {
    return 'The call does not match the function prototype. Check argument count, order, pointer/reference usage and CVI control/panel handle types.';
  }
  if (lower.includes('undefined reference') || lower.includes('unresolved external symbol')) {
    return 'This is a linker error. Add the source/object/library that defines the symbol, or add the missing .lib/.obj/.c file in the CVI project build settings.';
  }
  if (lower.includes('cannot find -l') || lower.includes('cannot open input file')) {
    return 'The linker cannot locate a required library or object file. Check library paths, x86/x64 architecture, generated import libraries and project dependencies.';
  }
  if (lower.includes('no such file or directory') || lower.includes('cannot open include file') || lower.includes('could not open include file')) {
    return 'A header or file path is missing. Check include paths, generated files, external SDK installation paths and CVI project-relative paths.';
  }
  if (lower.includes('multiple definition') || lower.includes('already defined')) {
    return 'The same symbol is defined in more than one translation unit. Move definitions to one .c file, or make header-local helpers static when appropriate.';
  }
  if (lower.includes('module machine type') || lower.includes('x86') && lower.includes('x64') || lower.includes('architecture')) {
    return 'This looks like an architecture mismatch. Check the active CVI build mode and ensure every .lib/.obj/.dll import library matches x86 or x64.';
  }
  if (lower.includes('winmain') || lower.includes('main')) {
    return 'The selected target type or subsystem may not match the entry point. Check whether the CVI project is configured as EXE, DLL or static library and verify the expected entry function.';
  }
  return undefined;
}

export function isLikelyCviDiagnosticLine(line: string): boolean {
  const lower = line.toLowerCase();
  return lower.includes('error') || lower.includes('warning') || lower.includes('fatal');
}

export function coalesceDiagnostics(diagnostics: ParsedCviDiagnostic[]): ParsedCviDiagnostic[] {
  const seen = new Set<string>();
  const result: ParsedCviDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = [diagnostic.severity, diagnostic.file ?? '', diagnostic.line ?? '', diagnostic.column ?? '', diagnostic.code ?? '', diagnostic.message].join('|');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(diagnostic);
  }
  return result;
}
