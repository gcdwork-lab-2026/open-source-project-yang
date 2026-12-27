import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface FolderPickResult {
  cancelled: boolean;
  path: string | null;
}

function resolveInitialDir(rawPath?: string | null): string | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  const st = fs.statSync(resolved, { throwIfNoEntry: false });
  if (st?.isDirectory()) return resolved;
  const parent = path.dirname(resolved);
  const parentSt = fs.statSync(parent, { throwIfNoEntry: false });
  if (parentSt?.isDirectory()) return parent;
  return null;
}

const WIN_PICKER_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true',
  '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
  '$owner.Width = 1',
  '$owner.Height = 1',
  '$owner.ShowInTaskbar = $false',
  '$owner.Opacity = 0',
  '$owner.Show()',
  '$owner.Activate()',
  '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
  '$dlg.Description = "选择或新建项目文件夹（选定后若无 Git 将自动初始化）"',
  '$dlg.ShowNewFolderButton = $true',
  'if ($env:GCDWORK_PICKER_INITIAL_PATH -and (Test-Path -LiteralPath $env:GCDWORK_PICKER_INITIAL_PATH -PathType Container)) {',
  '  $dlg.SelectedPath = $env:GCDWORK_PICKER_INITIAL_PATH',
  '}',
  'try {',
  '  $res = $dlg.ShowDialog($owner)',
  '  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {',
  '    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath))',
  '    Write-Output ("SELECTED_B64:" + $b64)',
  '  } else {',
  '    Write-Output "CANCELLED"',
  '  }',
  '} finally {',
  '  $dlg.Dispose()',
  '  $owner.Close()',
  '  $owner.Dispose()',
  '}'
].join('; ');

export function pickNativeFolder(initialPath?: string | null): Promise<FolderPickResult> {
  const startDir = resolveInitialDir(initialPath);

  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', WIN_PICKER_SCRIPT],
        {
          windowsHide: true,
          timeout: 300_000,
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            ...(startDir ? { GCDWORK_PICKER_INITIAL_PATH: startDir } : {})
          }
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`无法打开系统文件夹选择窗口：${stderr?.trim() || err.message}`));
            return;
          }
          const line = stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.startsWith('SELECTED_B64:'));
          if (!line) {
            resolve({ cancelled: true, path: null });
            return;
          }
          const decoded = Buffer.from(line.slice('SELECTED_B64:'.length), 'base64').toString('utf8').trim();
          if (!decoded) {
            resolve({ cancelled: true, path: null });
            return;
          }
          resolve({ cancelled: false, path: path.resolve(decoded) });
        }
      );
    });
  }

  if (process.platform === 'darwin') {
    const args = ['-e', 'POSIX path of (choose folder with prompt "Select or create project folder")'];
    return new Promise((resolve) => {
      execFile('osascript', args, { timeout: 300_000 }, (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve({ cancelled: true, path: null });
          return;
        }
        resolve({ cancelled: false, path: path.resolve(stdout.trim()) });
      });
    });
  }

  // Linux fallback (zenity)
  return new Promise((resolve) => {
    const args = ['--file-selection', '--directory', '--title=Select project folder'];
    if (startDir) args.push(`--filename=${startDir}/`);
    execFile('zenity', args, { timeout: 300_000 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve({ cancelled: true, path: null });
        return;
      }
      resolve({ cancelled: false, path: path.resolve(stdout.trim()) });
    });
  });
}
