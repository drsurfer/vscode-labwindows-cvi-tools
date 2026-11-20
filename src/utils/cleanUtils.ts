import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export interface CviCleanConfig {
  cleanPaths?: string[];
}

/**
 * Performs extended clean based on .vscode/cvi-clean.json and always removes .build directories.
 * Returns the number of removed files / directories.
 */
export function executeExtendedClean(
  workspaceRoot: string,
  projectDir: string,
  output?: vscode.OutputChannel
): number {
  let removedCount = 0;

  // 1. Always delete project-level .build directory
  if (projectDir) {
    const projectBuild = path.win32.normalize(path.win32.join(projectDir, '.build'));
    if (fs.existsSync(projectBuild)) {
      try {
        fs.rmSync(projectBuild, { recursive: true, force: true });
        removedCount++;
        output?.appendLine(`  [OK] Cleaned build directory: ${projectBuild}`);
      } catch (err: any) {
        output?.appendLine(`  [X] Failed to clean ${projectBuild}: ${err?.message || err}`);
      }
    }
  }

  // 2. Always delete workspace-level .build directory if different
  if (workspaceRoot) {
    const wsBuild = path.win32.normalize(path.win32.join(workspaceRoot, '.build'));
    const projBuild = projectDir ? path.win32.normalize(path.win32.join(projectDir, '.build')) : '';
    if (wsBuild.toLowerCase() !== projBuild.toLowerCase() && fs.existsSync(wsBuild)) {
      try {
        fs.rmSync(wsBuild, { recursive: true, force: true });
        removedCount++;
        output?.appendLine(`  [OK] Cleaned workspace build directory: ${wsBuild}`);
      } catch (err: any) {
        output?.appendLine(`  [X] Failed to clean ${wsBuild}: ${err?.message || err}`);
      }
    }
  }

  // 3. If .vscode/cvi-clean.json exists in workspaceRoot, parse and delete cleanPaths
  if (workspaceRoot) {
    const cleanConfigFile = path.win32.join(workspaceRoot, '.vscode', 'cvi-clean.json');
    if (fs.existsSync(cleanConfigFile)) {
      try {
        const rawJson = fs.readFileSync(cleanConfigFile, 'utf8');
        const parsed: CviCleanConfig = JSON.parse(rawJson);
        const cleanPaths = Array.isArray(parsed.cleanPaths) ? parsed.cleanPaths : [];

        for (const rawPattern of cleanPaths) {
          if (!rawPattern || typeof rawPattern !== 'string') continue;
          const trimmed = rawPattern.trim();
          if (!trimmed) continue;

          // Check if pattern contains wildcards
          if (trimmed.includes('*') || trimmed.includes('?')) {
            const matchedPaths = matchWorkspaceGlob(workspaceRoot, trimmed);
            for (const matched of matchedPaths) {
              if (fs.existsSync(matched)) {
                try {
                  fs.rmSync(matched, { recursive: true, force: true });
                  removedCount++;
                  output?.appendLine(`  [OK] Cleaned path (${trimmed}): ${matched}`);
                } catch {
                  // Silently ignore
                }
              }
            }
          } else {
            // Direct file or folder path
            const target = path.win32.isAbsolute(trimmed)
              ? path.win32.normalize(trimmed)
              : path.win32.normalize(path.win32.join(workspaceRoot, trimmed));
            if (fs.existsSync(target)) {
              try {
                fs.rmSync(target, { recursive: true, force: true });
                removedCount++;
                output?.appendLine(`  [OK] Cleaned path: ${target}`);
              } catch {
                // Silently ignore
              }
            }
          }
        }
      } catch (err: any) {
        output?.appendLine(`  [X] Could not parse .vscode/cvi-clean.json: ${err?.message || err}`);
      }
    }
  }

  return removedCount;
}

/**
 * Matches files and folders inside root against a glob pattern.
 */
export function matchWorkspaceGlob(root: string, globPattern: string): string[] {
  const normPattern = globPattern.replace(/\\/g, '/').replace(/^\/+/, '');
  const isDirOnly = normPattern.endsWith('/');
  const cleanPat = isDirOnly ? normPattern.slice(0, -1) : normPattern;

  const regexStr = '^' + cleanPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '§§DOUBLE§§')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/§§DOUBLE§§/g, '.*') + '$';
  const regex = new RegExp(regexStr, 'i');

  const matches: string[] = [];

  function walk(currentDir: string, relPath: string): void {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const entryRel = relPath ? `${relPath}/${entry.name}` : entry.name;
      const fullPath = path.win32.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (regex.test(entryRel)) {
          matches.push(fullPath);
        } else {
          walk(fullPath, entryRel);
        }
      } else if (!isDirOnly && regex.test(entryRel)) {
        matches.push(fullPath);
      }
    }
  }

  walk(root, '');
  return matches;
}
