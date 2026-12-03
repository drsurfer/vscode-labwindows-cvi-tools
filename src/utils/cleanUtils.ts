import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getProjectBuildRoot } from './pathUtils';

export interface CviCleanConfig {
  cleanPaths?: string[];
}

function removeBuildDirectoryIfExists(targetDir: string, label: string, output?: vscode.OutputChannel): number {
  const normalized = path.win32.normalize(targetDir);
  if (!fs.existsSync(normalized)) {
    return 0;
  }
  try {
    fs.rmSync(normalized, { recursive: true, force: true });
    output?.appendLine(`  [OK] Cleaned ${label}: ${normalized}`);
    return 1;
  } catch (err: any) {
    output?.appendLine(`  [X] Failed to clean ${normalized}: ${err?.message || err}`);
    return 0;
  }
}

/**
 * Performs extended clean based on .vscode/cvi-clean.json and always removes project/legacy .build directories.
 * Returns the number of removed files / directories.
 */
export function executeExtendedClean(
  workspaceRoot: string,
  projectDir: string,
  output?: vscode.OutputChannel,
  projectPath?: string
): number {
  let removedCount = 0;
  const cleanedDirs = new Set<string>();
  const cleanOnce = (dirPath: string, label: string): void => {
    const key = path.win32.normalize(dirPath).toLowerCase();
    if (!dirPath || cleanedDirs.has(key)) {
      return;
    }
    cleanedDirs.add(key);
    removedCount += removeBuildDirectoryIfExists(dirPath, label, output);
  };

  // 1. Delete isolated per-project .build.<project_name> directory when projectPath is known
  if (projectPath) {
    cleanOnce(getProjectBuildRoot(projectPath), 'project build directory');
  }

  // 2. Delete legacy shared .build directory in projectDir and workspaceRoot if present
  if (projectDir) {
    cleanOnce(path.win32.join(projectDir, '.build'), 'build directory');
  }
  if (workspaceRoot) {
    cleanOnce(path.win32.join(workspaceRoot, '.build'), 'workspace build directory');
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
