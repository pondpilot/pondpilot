import { useTabCoordinationContext } from '@features/tab-coordination-context';
import { Badge, Button, Code, Group, Modal, Stack, Text } from '@mantine/core';
import { useAppStore } from '@store/app-store';
import { useEffect, useRef } from 'react';

import { setAgentAccess, useWebMCPSession } from './session';
import { createWebMCPTools } from './tools';
import { getModelContext, registerTools } from './types';

export const WebMCPConnector = () => {
  const enabled = useWebMCPSession((state) => state.enabled);
  const approval = useWebMCPSession((state) => state.approval);
  const appLoadState = useAppStore.use.appLoadState();
  const { isTabBlocked } = useTabCoordinationContext();
  const blockedRef = useRef(isTabBlocked);
  blockedRef.current = isTabBlocked;

  useEffect(() => {
    if (isTabBlocked) setAgentAccess(false);
    if (!enabled || isTabBlocked || appLoadState !== 'ready') {
      useWebMCPSession.setState({ status: 'disabled' });
      return;
    }
    const context = getModelContext();
    if (!context) {
      useWebMCPSession.setState({ status: 'unavailable' });
      return;
    }
    const controller = new AbortController();
    const assertAvailable = () => {
      if (
        blockedRef.current ||
        useAppStore.getState().appLoadState !== 'ready' ||
        useWebMCPSession.getState().status !== 'ready'
      )
        throw new Error('Workspace is not ready.');
    };
    useWebMCPSession.setState({ status: 'registering' });
    registerTools(context, createWebMCPTools(controller.signal, assertAvailable), controller.signal)
      .then(() => {
        if (!controller.signal.aborted) useWebMCPSession.setState({ status: 'ready' });
      })
      .catch((error) => {
        console.warn('WebMCP registration failed:', error);
        if (!controller.signal.aborted) useWebMCPSession.setState({ status: 'error' });
      });
    return () => controller.abort();
  }, [enabled, appLoadState, isTabBlocked]);

  return (
    <Modal
      opened={approval !== null}
      onClose={() => approval?.respond(false)}
      title="Run agent query?"
      size="lg"
      centered
    >
      {approval && (
        <Stack>
          <Group>
            <Text fw={600}>{approval.name}</Text>
            <Badge variant="light">Agent request</Badge>
          </Group>
          <Text size="sm">
            Review the exact SQL before running it. SQL can access connected sources and remote
            URLs. Query results are shared only when you enable result sharing.
          </Text>
          <Code block style={{ maxHeight: '45vh', overflow: 'auto', whiteSpace: 'pre-wrap' }}>
            {approval.sql}
          </Code>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => approval.respond(false)}>
              Decline
            </Button>
            <Button onClick={() => approval.respond(true)}>Approve and run</Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
};
