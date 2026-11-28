import { Alert, Stack, Switch, Text } from '@mantine/core';

import { setAgentAccess, useWebMCPSession } from './session';
import { getModelContext } from './types';

export const AgentAccessSettings = () => {
  const { enabled, shareRows, status } = useWebMCPSession();
  const supported = !!getModelContext();
  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">
        Let your browser’s AI agent discover tables, draft SQL, request query execution, and
        configure charts in this workspace. Access expires when this tab reloads or closes.
      </Text>
      {!supported && (
        <Alert title="WebMCP is unavailable" color="yellow">
          Use a browser with WebMCP enabled. For local testing in Chrome, enable the WebMCP testing
          flag at chrome://flags/#enable-webmcp-testing.
        </Alert>
      )}
      <Switch
        label="Enable agent access for this session"
        checked={enabled}
        disabled={!supported}
        onChange={(event) => setAgentAccess(event.currentTarget.checked)}
      />
      <Switch
        aria-label="Allow sharing query results with the agent"
        label="Allow sharing query results with the agent"
        description="Schemas and returned rows may be sent to the agent’s model provider. Enable only for data you are comfortable sharing."
        checked={shareRows}
        disabled={!enabled}
        onChange={(event) => useWebMCPSession.setState({ shareRows: event.currentTarget.checked })}
      />
      {enabled && (
        <Text role="status" size="sm">
          {status === 'ready'
            ? 'Agent tools are ready.'
            : status === 'error'
              ? 'Agent tools could not be registered. Disable and re-enable access to retry.'
              : status === 'disabled'
                ? 'Waiting for the active workspace.'
                : 'Registering agent tools…'}
        </Text>
      )}
    </Stack>
  );
};
