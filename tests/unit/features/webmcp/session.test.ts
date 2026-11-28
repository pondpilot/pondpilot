import { requestQueryApproval, setAgentAccess, useWebMCPSession } from '@features/webmcp/session';
import { afterEach, describe, expect, it } from '@jest/globals';

afterEach(() => setAgentAccess(false));

describe('WebMCP session consent', () => {
  it('aborts a pending approval and clears sharing when access is revoked', async () => {
    setAgentAccess(true);
    useWebMCPSession.setState({ shareRows: true });
    const approval = requestQueryApproval('SELECT 1', 'Query', new AbortController().signal);
    setAgentAccess(false);
    await expect(approval).rejects.toThrow('declined or cancelled');
    expect(useWebMCPSession.getState()).toMatchObject({
      enabled: false,
      shareRows: false,
      approval: null,
    });
  });
  it('rejects overlapping approvals and removes the dialog on cancellation', async () => {
    const controller = new AbortController();
    const approval = requestQueryApproval('SELECT 1', 'Query', controller.signal);
    expect(() => requestQueryApproval('SELECT 2', 'Other', controller.signal)).toThrow(
      'Another query',
    );
    controller.abort();
    await expect(approval).rejects.toThrow('declined or cancelled');
    expect(useWebMCPSession.getState().approval).toBeNull();
  });
});

it('ignores an old dialog response after a newer approval opens', async () => {
  const first = requestQueryApproval('SELECT 1', 'First', new AbortController().signal);
  const oldDialog = useWebMCPSession.getState().approval!;
  oldDialog.respond(true);
  await first;
  const second = requestQueryApproval('SELECT 2', 'Second', new AbortController().signal);
  oldDialog.respond(false);
  expect(useWebMCPSession.getState().approval?.name).toBe('Second');
  useWebMCPSession.getState().approval!.respond(true);
  await second;
});
