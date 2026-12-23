# Crimson

Windows AI desktop computer-use overlay powered by DeepSeek Harness's MIT-licensed CUA (`@deepseek-ai/dsh-cua` + `dsh-cua-windows`), Electron, and cloud multimodal models (**NVIDIA Nemotron-3.5-Super-VL** + **Google Gemini Flash**).

## Features
- **Floating Bottom-Center Pill (`Ctrl + Space`):** Compact obsidian-and-crimson liquid-glass bar with voice input (`MediaRecorder` + 4-model Gemini STT fallback), text input, and `Act` / `Guide` mode toggle.
- **Transparent Click-Through Overlay:** Renders the 2nd crimson AI cursor with click ripples, spotlight ring, Guide/Tutor callout arrows & cards, centered `||` pause badge, and `Tab` confirmation pill. Hidden when idle to avoid Windows 11 DWM white-bar glitches.
- **Adaptive Self-Verifying Planner:** Observe → Handle Blockers → Act → Verify loop for profile pickers, popups, and unexpected screens, with HTTP 400 message sanitization and loop-guard protection.
- **Background OS Execution:** Uses `dsh-cua-windows` (`dsh --profile cua-mcp`) to click Windows accessibility controls without hijacking your physical mouse, plus `Esc × 2` emergency stop.

## Setup
```powershell
npm install
node node_modules/electron/install.js
npm start
```

Configure `NVIDIA_API_KEY` and `GEMINI_API_KEY` in `.env` (see `.env.example`) or your Windows environment.

## Build Windows `.exe`
```powershell
npm run dist:win
```
