import { registerTools, WebMCPTool } from '@features/webmcp/types';
import { describe, expect, it, jest } from '@jest/globals';

const tool = {
  name: 'test',
  description: 'Test',
  inputSchema: {},
  execute: async () => null,
} as WebMCPTool;

describe('WebMCP registration lifecycle', () => {
  it('rolls back the whole registration batch if one tool fails', async () => {
    const signals: AbortSignal[] = [];
    const context = {
      registerTool: jest.fn(async (_tool: WebMCPTool, options: { signal: AbortSignal }) => {
        signals.push(options.signal);
        if (signals.length === 2) throw new Error('Registration failed');
      }),
    };
    await expect(
      registerTools(context, [tool, tool], new AbortController().signal),
    ).rejects.toThrow('Registration failed');
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
  it('unregisters every tool on revocation and ignores an already cancelled mount', async () => {
    const lifetime = new AbortController();
    const signals: AbortSignal[] = [];
    const context = {
      registerTool: jest.fn(async (_tool: WebMCPTool, options: { signal: AbortSignal }) => {
        signals.push(options.signal);
      }),
    };
    await registerTools(context, [tool, tool], lifetime.signal);
    lifetime.abort();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    context.registerTool.mockClear();
    await registerTools(context, [tool], lifetime.signal);
    expect(context.registerTool).not.toHaveBeenCalled();
  });
});
