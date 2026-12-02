const { app, BrowserWindow, ipcMain } = require('electron');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Respuestas mínimas para que la barra de estado se vea como en la app real.
ipcMain.handle('config:load', () => null);
ipcMain.handle('config:save', () => ({ ok: true }));
ipcMain.handle('encoder:probe', () => ({
  available: true,
  path: 'ffmpeg',
  version: 'ffmpeg version 6.1.1-essentials_build',
  error: null,
  encoders: ['h264_nvenc', 'h264_qsv', 'libx264'],
}));
ipcMain.handle('system:info', () => ({
  platform: process.platform,
  arch: process.arch,
  cpuModel: (os.cpus()[0] || { model: 'CPU' }).model.trim(),
  cpuCount: os.cpus().length,
  memGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  recordingsDir: '',
  configPath: '',
  asrunPath: '',
}));
ipcMain.handle('system:stats', async () => {
  const mem = await process.getProcessMemoryInfo();
  return {
    cpuPercent: 0,
    appMemMB: Math.round(mem.private / 1024),
    systemMemPercent: 0,
    totalMemGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
  };
});

async function shoot(win, name) {
  await sleep(500);
  const image = await win.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, name), image.toPNG());
  console.log('[captura]', name);
}

const click = (win, script) => win.webContents.executeJavaScript(`(() => { ${script}; return true; })()`);

app.whenReady().then(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    show: true,
    backgroundColor: '#111512',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(root, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  await win.loadFile(path.join(root, 'dist', 'index.html'));
  await sleep(1200);
  await click(win, `const skip = document.querySelector('.login-skip'); if (skip) skip.click();`);
  await sleep(2200);
  await shoot(win, '01-estudio.png');

  await click(
    win,
    `const tab = Array.from(document.querySelectorAll('.tabs .tab')).find((el) => /Anuncios/i.test(el.textContent || '')); if (tab) tab.click();`,
  );
  await sleep(700);
  await shoot(win, '02-anuncios.png');

  await click(
    win,
    `const btn = Array.from(document.querySelectorAll('.topbar-actions button')).find((el) => /Ajustes/i.test(el.textContent || '')); if (btn) btn.click();`,
  );
  await sleep(800);
  await shoot(win, '03-ajustes.png');

  await click(win, `const close = document.querySelector('.modal .icon-btn'); if (close) close.click();`);
  await sleep(500);

  await click(
    win,
    `const btn = Array.from(document.querySelectorAll('.topbar-actions button')).find((el) => /Transmitir/i.test(el.textContent || '')); if (btn) btn.click();`,
  );
  await sleep(900);
  await shoot(win, '04-transmitir.png');

  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
