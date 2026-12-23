import OpenAI from 'openai';
import { DshCuaBridge } from '../cua/bridge';

export interface RunOptions {
  goal: string;
  mode: 'act' | 'guide';
  speed: 'fast' | 'slow';
}

export interface OverlayCallbacks {
  onStatus: (status: string, state: 'idle' | 'working' | 'confirm' | 'error') => void;
  onHighlight: (box: { x: number; y: number; w: number; h: number; label?: string; shape?: 'box' | 'circle' } | null) => void;
  onCursor: (pos: { x: number; y: number; click?: boolean } | null) => void;
  requestConfirm: (actionSummary: string) => Promise<boolean>;
}

const SYSTEM_PROMPT = `You are Crimson-Windows, an adaptive, self-verifying desktop computer-use agent.
You control Windows apps through \`cua_run_code\`, which runs TypeScript statements with a persistent global \`cua\` object.

## Adaptive Loop (Observe → Handle Blockers → Act → Verify)
1. **Always understand the current screen first:** Read \`win.getAccessibilityTree()\` AND take a screenshot (\`const shot = await win.getScreenshot(); inspect(shot);\`) whenever you open an app, encounter a new page, or are unsure what is shown.
2. **Handle unexpected screens & blockers before continuing the goal:**
   - Browser **profile pickers** (e.g., Chrome "Who's using Chrome?"): click the default/first profile (or the one named by the user), or call \`confirm_destructive\` if multiple distinct user profiles look ambiguous and you need the user to pick.
   - **Restore pages / What's New / cookie banners / permission popups / splash screens**: dismiss or accept the minimal safe option so you can reach the actual app.
   - **Login / 2FA / CAPTCHA**: never guess credentials — pause and ask the user via \`confirm_destructive\`.
3. **Verify every step:** After acting, check the updated window title, accessibility tree, or screenshot to confirm the page actually changed. If the state did not advance, diagnose what is blocking you from the screenshot and adapt your approach — never blindly repeat the same failing action.

## Execution Rules
1. In ACT mode:
   - Prefer Level 4 background control first (\`cua.listApps()\`, \`cua.getApp({ name })\`, \`app.getWindows()\`, \`win.getAccessibilityTree()\`, \`win.invoke(elementId)\`) so you do not steal the user's cursor.
   - When visual interaction is needed, call \`overlay_cursor\` to show the 2nd AI cursor at normalized (0-1000) coordinates before/while clicking.
   - Before deleting files, sending messages/emails, or making purchases, call \`confirm_destructive\`.
2. In GUIDE (Tutor) mode:
   - Do NOT click or type into apps. Only inspect (\`getScreenshot\` / \`getAccessibilityTree\`) and call \`overlay_highlight\` (shape: "circle" or "box", with a helpful label) to show the user where to click.
3. Use top-level \`await\` and \`inspect(...)\` inside \`cua_run_code\`. Never use top-level \`return\`.
4. Be concise in your final summary.`;

const TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'cua_run_code',
      description: 'Execute TypeScript statements in the persistent cua runtime.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'TypeScript statements using global cua.' },
          summary: { type: 'string', description: 'Short 3-6 word UI status label.' },
        },
        required: ['code', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'overlay_highlight',
      description: 'Draw a visual highlight box or circle on screen (0-1000 normalized coords), or clear it.',
      parameters: {
        type: 'object',
        properties: {
          clear: { type: 'boolean' },
          shape: { type: 'string', enum: ['box', 'circle'] },
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
          label: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'overlay_cursor',
      description: 'Move the 2nd virtual AI cursor on the transparent overlay (0-1000 normalized coords).',
      parameters: {
        type: 'object',
        properties: {
          clear: { type: 'boolean' },
          x: { type: 'number' },
          y: { type: 'number' },
          click: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'confirm_destructive',
      description: 'Ask the user for confirmation before a destructive or external action.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string' },
        },
        required: ['action'],
      },
    },
  },
];

export class SkydivePlanner {
  private nvidiaClient: OpenAI | null = null;
  private geminiClient: OpenAI | null = null;
  private cachedApiRef: string | null = null;

  constructor(private bridge: DshCuaBridge) {
    if (process.env.NVIDIA_API_KEY) {
      this.nvidiaClient = new OpenAI({
        apiKey: process.env.NVIDIA_API_KEY,
        baseURL: 'https://integrate.api.nvidia.com/v1',
      });
    }
    if (process.env.GEMINI_API_KEY) {
      this.geminiClient = new OpenAI({
        apiKey: process.env.GEMINI_API_KEY,
        baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      });
    }
  }

  async runTask(opts: RunOptions, cb: OverlayCallbacks): Promise<string> {
    this.bridge.resetAbort();
    cb.onStatus('Connecting to Windows CUA...', 'working');
    await this.bridge.connect();

    // Load and cache exact dsh-cua API reference so the model never wastes steps guessing method names
    if (!this.cachedApiRef) {
      try {
        this.cachedApiRef = (await this.bridge.getApiReference()).slice(0, 8000);
      } catch (e) {
        console.warn('Could not load CUA API reference:', e);
        this.cachedApiRef = '';
      }
    }

    const modeNote =
      opts.mode === 'guide'
        ? '[MODE: GUIDE / TUTOR ONLY — do NOT click or type, only highlight and explain.]'
        : '[MODE: ACT]';

    const sysPrompt = this.cachedApiRef
      ? `${SYSTEM_PROMPT}\n\n## Exact cua API Reference\n${this.cachedApiRef}`
      : SYSTEM_PROMPT;

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: `${modeNote}\n${opts.goal}` },
    ];

    const maxSteps = 25;
    let lastCode = '';
    let lastOutput = '';
    let repeatCount = 0;
    for (let step = 0; step < maxSteps; step++) {
      if (this.bridge.isAborted()) {
        cb.onHighlight(null);
        cb.onCursor(null);
        cb.onStatus('Stopped by user', 'idle');
        return 'Task stopped by user.';
      }

      cb.onStatus(`Thinking (step ${step + 1})...`, 'working');
      const response = await this.callModelWithFallback(messages);
      const msg = response.choices[0]?.message;
      if (!msg) break;

      // Push a clean assistant message (avoids HTTP 400 from provider-specific fields like refusal/reasoning_content)
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        messages.push({
          role: 'assistant',
          content: msg.content || null,
          tool_calls: msg.tool_calls.map((t) => ({
            id: t.id,
            type: 'function' as const,
            function: { name: t.function.name, arguments: t.function.arguments },
          })),
        });
      } else {
        messages.push({ role: 'assistant', content: msg.content || '' });
      }

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        if (opts.mode === 'act') {
          cb.onHighlight(null);
        }
        cb.onCursor(null);
        cb.onStatus('Done', 'idle');
        return msg.content || 'Done.';
      }

      // Queue screenshots so ALL tool messages stay contiguous before any user image message (prevents HTTP 400)
      const pendingImages: Array<{ data: string; mimeType: string }> = [];

      for (const tc of msg.tool_calls) {
        if (this.bridge.isAborted()) {
          cb.onHighlight(null);
          cb.onCursor(null);
          cb.onStatus('Stopped by user', 'idle');
          return 'Task stopped by user.';
        }

        const args = JSON.parse(tc.function.arguments || '{}');

        if (tc.function.name === 'overlay_highlight') {
          cb.onHighlight(
            args.clear
              ? null
              : {
                  x: Number(args.x || 0),
                  y: Number(args.y || 0),
                  w: Number(args.w || 60),
                  h: Number(args.h || 40),
                  label: args.label,
                  shape: args.shape === 'circle' ? 'circle' : 'box',
                }
          );
          messages.push({ role: 'tool', tool_call_id: tc.id, content: 'OK' });
          continue;
        }

        if (tc.function.name === 'overlay_cursor') {
          cb.onCursor(
            args.clear
              ? null
              : {
                  x: Number(args.x || 500),
                  y: Number(args.y || 500),
                  click: Boolean(args.click),
                }
          );
          if (opts.speed === 'slow' && !args.clear) {
            await new Promise((r) => setTimeout(r, 650));
          }
          messages.push({ role: 'tool', tool_call_id: tc.id, content: 'OK' });
          continue;
        }

        if (tc.function.name === 'confirm_destructive') {
          cb.onStatus(`Confirm: ${args.action}`, 'confirm');
          const ok = await cb.requestConfirm(String(args.action || 'Proceed?'));
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: ok ? 'APPROVED_BY_USER' : 'DENIED_BY_USER',
          });
          continue;
        }

        if (tc.function.name === 'cua_run_code') {
          const code = String(args.code || '');
          const summary = String(args.summary || 'Running action...');
          if (code === lastCode) {
            repeatCount++;
            if (repeatCount >= 3) {
              cb.onHighlight(null);
              cb.onCursor(null);
              cb.onStatus('Stopped repeating action', 'error');
              return `Stopped: repeated the same step 3 times (${summary}).`;
            }
          } else {
            lastCode = code;
            repeatCount = 0;
          }
          cb.onStatus(summary, 'working');
          if (opts.speed === 'slow') {
            await new Promise((r) => setTimeout(r, 500));
          }
          const res = await this.bridge.runCode(code, summary);
          console.log(`[step ${step + 1}] ${summary} => ${res.text.slice(0, 200)}`);

          // Detect stuck/unchanged outputs and nudge the model to visually inspect & adapt
          const outSig = (res.text || '').trim().slice(0, 300);
          let nudge = '';
          if (res.isError || (outSig && outSig === lastOutput && res.images.length === 0)) {
            nudge = '\n\n[ADAPTIVE HINT]: The screen or output did not progress (or returned an error). Take a fresh screenshot with `win.getScreenshot()`, inspect what is actually visible (profile picker, dialog, cookie banner, loading screen), handle that blocker first, then continue the user goal.';
          }
          lastOutput = outSig;

          if (res.images.length > 0) {
            pendingImages.push(res.images[0]);
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: (res.text || 'Screenshot captured (attached below).') + nudge,
            });
          } else {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: (res.text || 'OK') + nudge,
            });
          }
        }
      }

      if (pendingImages.length > 0) {
        const latest = pendingImages[pendingImages.length - 1];
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Latest window screenshot (examine any dialogs, profile pickers, popups, or blockers before acting):' },
            {
              type: 'image_url',
              image_url: { url: `data:${latest.mimeType};base64,${latest.data}` },
            },
          ],
        });
      }
    }

    cb.onHighlight(null);
    cb.onCursor(null);
    cb.onStatus('Max steps reached', 'idle');
    return 'Reached step limit.';
  }

  private async callModelWithFallback(
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]
  ) {
    const primaryModel =
      process.env.PRIMARY_VISION_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
    const fallbackModel = process.env.FALLBACK_MODEL || 'gemini-3.6-flash';

    if (this.nvidiaClient) {
      try {
        return await this.nvidiaClient.chat.completions.create({
          model: primaryModel,
          messages,
          tools: TOOLS,
          max_tokens: 2048,
        });
      } catch (err) {
        if (!this.geminiClient) throw err;
        console.warn('Primary NVIDIA model failed, falling back to Gemini:', err);
      }
    }

    if (this.geminiClient) {
      return await this.geminiClient.chat.completions.create({
        model: fallbackModel,
        messages,
        tools: TOOLS,
        max_tokens: 2048,
      });
    }

    throw new Error('No NVIDIA_API_KEY or GEMINI_API_KEY configured.');
  }
}
