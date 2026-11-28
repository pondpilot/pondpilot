import { create } from 'zustand';

export type QueryApproval = { sql: string; name: string; respond: (approved: boolean) => void };

// Consent is deliberately memory-only: refreshing or closing the tab revokes it.
export const useWebMCPSession = create<{
  enabled: boolean;
  shareRows: boolean;
  status: 'disabled' | 'registering' | 'ready' | 'unavailable' | 'error';
  approval: QueryApproval | null;
}>(() => ({ enabled: false, shareRows: false, status: 'disabled', approval: null }));

export function setAgentAccess(enabled: boolean) {
  useWebMCPSession.getState().approval?.respond(false);
  useWebMCPSession.setState({ enabled, shareRows: false });
}

export function requestQueryApproval(
  sql: string,
  name: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (useWebMCPSession.getState().approval) throw new Error('Another query is awaiting approval.');
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => respond(false);
    const respond = (approved: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      useWebMCPSession.setState({ approval: null });
      if (approved && !signal.aborted) resolve();
      else reject(new Error('Query execution was declined or cancelled.'));
    };
    signal.addEventListener('abort', abort, { once: true });
    useWebMCPSession.setState({ approval: { sql, name, respond } });
  });
}
