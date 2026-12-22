import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from './cdp.mjs';

const execFileAsync = promisify(execFile);
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'ZLibHelper';

export function createLogger(logDir) {
  const file = path.join(logDir, 'app.log');
  fs.mkdirSync(logDir, { recursive: true });
  return function log(level, message, extra = {}) {
    const line = `${new Date().toISOString()} [${String(level).toUpperCase()}] ${message}${Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''}\n`;
    try { fs.appendFileSync(file, line, 'utf8'); } catch {}
    if (process.stdout.isTTY) process.stdout.write(line);
  };
}

export function isAutostartEnabled() {
  try {
    execFileSync('reg.exe', ['query', RUN_KEY, '/v', RUN_VALUE], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    return true;
  } catch { return false; }
}

export async function setAutostart(enabled, appDir) {
  if (!enabled) {
    try {
      await execFileAsync('reg.exe', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], { windowsHide: true, timeout: 6000 });
    } catch (err) {
      // 原本就没有这一项时，reg delete 会返回非零；按最终状态判断即可。
      if (isAutostartEnabled()) throw new AppError('关闭开机自启失败，请稍后再试', 'AUTOSTART_WRITE_FAILED', 500);
    }
    return { enabled: isAutostartEnabled() };
  }
  const launcher = path.join(appDir, '启动.vbs');
  if (!fs.existsSync(launcher)) throw new AppError('启动脚本缺失，无法设置开机自启', 'LAUNCHER_MISSING', 500);
  const command = `wscript.exe //B //Nologo "${launcher.replace(/"/g, '')}"`;
  try {
    await execFileAsync('reg.exe', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'], { windowsHide: true, timeout: 6000 });
  } catch (err) {
    throw new AppError('开启开机自启失败，请稍后再试', 'AUTOSTART_WRITE_FAILED', 500);
  }
  if (!isAutostartEnabled()) throw new AppError('开启开机自启失败，系统没有保存这一项', 'AUTOSTART_WRITE_FAILED', 500);
  return { enabled: isAutostartEnabled() };
}

export function openInDefaultBrowser(url) {
  try {
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function openPathWithShell(targetPath) {
  const child = spawn('explorer.exe', [targetPath], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}
