import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface CuaExecutionResult {
  text: string;
  images: Array<{ data: string; mimeType: string }>;
  isError?: boolean;
}

const DEFAULT_DSH_BIN =
  process.env.DSH_BIN ||
  'C:\\Users\\Techcho\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js';
const DEFAULT_DSH_HOME =
  process.env.DSH_HOME || 'C:\\Users\\Techcho\\.dsh-cua-mcp';

/**
 * Wraps DeepSeek Harness's official MIT-licensed CUA MCP stdio server
 * (`dsh --profile cua-mcp`) with clean lifecycle and abort support.
 */
export class DshCuaBridge {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private aborted = false;

  async connect(): Promise<void> {
    if (this.client) return;

    this.transport = new StdioClientTransport({
      command: 'node',
      args: [DEFAULT_DSH_BIN, '--profile', 'cua-mcp'],
      env: {
        ...process.env,
        DSH_HOME: DEFAULT_DSH_HOME,
        DSH_CUA_CONSENT: 'allow',
      },
    });

    this.client = new Client(
      { name: 'skydive-clone', version: '0.1.0' },
      { capabilities: {} }
    );

    await this.client.connect(this.transport);
    this.aborted = false;
  }

  abort(): void {
    this.aborted = true;
  }

  resetAbort(): void {
    this.aborted = false;
  }

  isAborted(): boolean {
    return this.aborted;
  }

  async getApiReference(): Promise<string> {
    await this.connect();
    const res = await this.client!.callTool({
      name: 'cua_get_api_reference',
      arguments: {},
    });
    return this.extractText(res);
  }

  async runCode(code: string, description = 'Execute CUA action'): Promise<CuaExecutionResult> {
    if (this.aborted) {
      return { text: 'ABORTED_BY_USER', images: [], isError: true };
    }
    await this.connect();
    const res = await this.client!.callTool({
      name: 'cua_run_code',
      arguments: { code, description },
    });
    return this.parseResult(res);
  }

  async reset(): Promise<string> {
    await this.connect();
    const res = await this.client!.callTool({
      name: 'cua_reset',
      arguments: {},
    });
    return this.extractText(res);
  }

  async close(): Promise<void> {
    try {
      await this.client?.close();
    } finally {
      this.client = null;
      this.transport = null;
    }
  }

  private extractText(res: unknown): string {
    return this.parseResult(res).text;
  }

  private parseResult(res: unknown): CuaExecutionResult {
    const r = res as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    const texts: string[] = [];
    const images: Array<{ data: string; mimeType: string }> = [];

    for (const item of r.content ?? []) {
      if (item.type === 'text' && item.text) {
        texts.push(item.text);
      } else if (item.type === 'image' && item.data) {
        images.push({
          data: item.data,
          mimeType: item.mimeType || 'image/png',
        });
      }
    }

    return {
      text: texts.join('\n'),
      images,
      isError: Boolean(r.isError),
    };
  }
}
