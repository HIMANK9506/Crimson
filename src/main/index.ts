import { app, BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as dotenv from 'dotenv';
import { DshCuaBridge } from '../cua/bridge';
import { SkydivePlanner } from '../agent/planner';

// Load local .env and fallback to Hermes .env for existing keys
dotenv.config();
const hermesEnv = 'C:\\Users\\Techcho\\AppData\\Local\\hermes\\.env';
if (fs.existsSync(hermesEnv)) {
  dotenv.config({ path: hermesEnv, override: false });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let pillWin: BrowserWindow | null = null;
let overlayWin: BrowserWindow | null = null;
let bridge: DshCuaBridge;
let planner: SkydivePlanner;
let lastEscTime = 0;
let pendingConfirmResolver: ((ok: boolean) => void) | null = null;
let overlayState = { highlight: false, cursor: false, confirm: false };

function syncOverlayVisibility() {
  if (!overlayWin) return;
  if (overlayState.highlight || overlayState.cursor || overlayState.confirm) {
    if (!overlayWin.isVisible()) overlayWin.showInactive();
  } else {
    if (overlayWin.isVisible()) overlayWin.hide();
  }
}

function createWindows() {
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;

  // 1. Transparent click-through visual overlay (hidden when idle to avoid Windows 11 DWM white-bar glitches)
  overlayWin = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height,
    title: '',
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    thickFrame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    hasShadow: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  overlayWin.removeMenu();
  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  overlayWin.loadFile(path.join(__dirname, '../../src/renderer/overlay.html'));

  // 2. Floating bottom-center Crimson capsule pill (compact footprint, keeps top taskbar clear)
  const pillW = 440;
  const pillH = 128;
  const iconPath = path.join(__dirname, '../../assets/crimson.ico');
  pillWin = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - pillW) / 2),
    y: wa.y + wa.height - pillH - 12,
    width: pillW,
    height: pillH,
    title: '',
    icon: iconPath,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    thickFrame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    hasShadow: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  pillWin.removeMenu();
  pillWin.loadFile(path.join(__dirname, '../../src/renderer/pill.html'));
}

app.whenReady().then(() => {
  bridge = new DshCuaBridge();
  planner = new SkydivePlanner(bridge);
  createWindows();

  const hotkey = process.env.ACTIVATION_HOTKEY || 'CommandOrControl+Space';
  globalShortcut.register(hotkey, () => {
    if (!pillWin) return;
    if (pillWin.isVisible() && pillWin.isFocused()) {
      pillWin.hide();
    } else {
      pillWin.show();
      pillWin.focus();
      pillWin.webContents.send('focus-input');
    }
  });

  // Double-Esc emergency kill-switch
  globalShortcut.register('Escape', () => {
    const now = Date.now();
    if (now - lastEscTime < 500) {
      bridge.abort();
      globalShortcut.unregister('Tab');
      overlayState = { highlight: false, cursor: false, confirm: false };
      overlayWin?.webContents.send('highlight', null);
      overlayWin?.webContents.send('ai-cursor', null);
      overlayWin?.webContents.send('pause-confirm', null);
      syncOverlayVisibility();
      pillWin?.webContents.send('status', { text: 'Emergency Stop (Esc×2)', state: 'idle' });
      if (pendingConfirmResolver) {
        pendingConfirmResolver(false);
        pendingConfirmResolver = null;
      }
    }
    lastEscTime = now;
  });
});

ipcMain.handle('run-task', async (_event, payload: { goal: string; mode: 'act' | 'guide'; speed: 'fast' | 'slow' } | string) => {
  const opts = typeof payload === 'string'
    ? { goal: payload, mode: 'act' as const, speed: 'fast' as const }
    : payload;
  try {
    return await planner.runTask(opts, {
      onStatus: (text, state) => {
        pillWin?.webContents.send('status', { text, state });
      },
      onHighlight: (box) => {
        overlayState.highlight = Boolean(box);
        overlayWin?.webContents.send('highlight', box);
        syncOverlayVisibility();
      },
      onCursor: (pos) => {
        overlayState.cursor = Boolean(pos);
        overlayWin?.webContents.send('ai-cursor', pos);
        syncOverlayVisibility();
      },
      requestConfirm: (actionSummary) =>
        new Promise((resolve) => {
          pendingConfirmResolver = resolve;
          pillWin?.show();
          pillWin?.webContents.send('confirm-request', actionSummary);
          overlayState.confirm = true;
          overlayWin?.webContents.send('pause-confirm', { label: 'Tab to confirm' });
          syncOverlayVisibility();
          globalShortcut.register('Tab', () => {
            if (pendingConfirmResolver) {
              const r = pendingConfirmResolver;
              pendingConfirmResolver = null;
              globalShortcut.unregister('Tab');
              overlayState.confirm = false;
              overlayWin?.webContents.send('pause-confirm', null);
              syncOverlayVisibility();
              pillWin?.webContents.send('confirm-resolved');
              r(true);
            }
          });
        }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    globalShortcut.unregister('Tab');
    overlayState.confirm = false;
    overlayWin?.webContents.send('pause-confirm', null);
    syncOverlayVisibility();
    pillWin?.webContents.send('status', { text: `Error: ${msg}`, state: 'error' });
    return `Error: ${msg}`;
  }
});

ipcMain.handle('transcribe-audio', async (_event, payload: { base64: string; mimeType: string }) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { error: 'GEMINI_API_KEY not set' };
  const models = [
    'gemini-3.5-flash',
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
  ];
  let lastStatus = 0;
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: 'Transcribe this spoken command verbatim. Return ONLY the plain command text, no quotes or commentary.' },
              { inlineData: { mimeType: payload.mimeType || 'audio/webm', data: payload.base64 } },
            ],
          }],
        }),
      });
      lastStatus = res.status;
      if (!res.ok) continue;
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      if (text) return { text };
    } catch {
      continue;
    }
  }
  return { error: `Gemini STT HTTP ${lastStatus || 'ERR'}` };
});

ipcMain.on('stop-task', () => {
  bridge.abort();
  globalShortcut.unregister('Tab');
  overlayState = { highlight: false, cursor: false, confirm: false };
  overlayWin?.webContents.send('highlight', null);
  overlayWin?.webContents.send('ai-cursor', null);
  overlayWin?.webContents.send('pause-confirm', null);
  syncOverlayVisibility();
  pillWin?.webContents.send('status', { text: 'Stopped', state: 'idle' });
});

ipcMain.on('confirm-response', (_event, ok: boolean) => {
  globalShortcut.unregister('Tab');
  overlayState.confirm = false;
  overlayWin?.webContents.send('pause-confirm', null);
  syncOverlayVisibility();
  if (pendingConfirmResolver) {
    pendingConfirmResolver(ok);
    pendingConfirmResolver = null;
  }
});

app.on('will-quit', async () => {
  globalShortcut.unregisterAll();
  await bridge?.close();
});
