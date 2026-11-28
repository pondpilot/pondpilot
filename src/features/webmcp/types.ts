export type WebMCPTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    untrustedContentHint?: boolean;
    consequentialHint?: boolean;
  };
  execute: (input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<unknown>;
};

export type ModelContext = {
  registerTool: (tool: WebMCPTool, options: { signal: AbortSignal }) => Promise<void> | void;
};

// Keep the experimental browser API isolated from application code. A polyfill
// alone cannot make these tools discoverable to an external browser agent.
export function getModelContext(): ModelContext | undefined {
  return (document as Document & { modelContext?: ModelContext }).modelContext;
}

export async function registerTools(
  context: ModelContext,
  tools: WebMCPTool[],
  signal: AbortSignal,
) {
  const registration = new AbortController();
  const abort = () => registration.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    for (const tool of tools) {
      if (registration.signal.aborted) return;
      await context.registerTool(tool, { signal: registration.signal });
    }
  } catch (error) {
    registration.abort();
    signal.removeEventListener('abort', abort);
    throw error;
  }
}
