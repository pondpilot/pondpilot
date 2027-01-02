import { showError } from '@components/app-notifications';
import { flushLiveScriptContent } from '@controllers/tab';
import { Stack, PasswordInput, Text, Button, Group, Anchor } from '@mantine/core';
import { PERSISTENT_DB_NAME } from '@models/db-persistence';
import { SESSION_STORAGE_KEYS } from '@models/local-storage';
import { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { toDuckDBIdentifier } from '@utils/duckdb/identifier';
import { fileSystemService } from '@utils/file-system-adapter';
import { setDataTestId } from '@utils/test-id';
import { useEffect, useRef, useState } from 'react';

import { useMotherDuckConnection } from '../hooks/use-motherduck-connection';

interface MotherDuckConfigProps {
  pool: AsyncDuckDBConnectionPool | null;
  onBack: () => void;
  onClose: () => void;
}

export function MotherDuckConfig({ onBack, onClose, pool }: MotherDuckConfigProps) {
  const [token, setToken] = useState('');

  const { isLoading, isTesting, testConnection, addConnection } = useMotherDuckConnection(pool);

  if (pool?.usesThreads) {
    return <MotherDuckReload pool={pool} onBack={onBack} />;
  }

  const isFormValid = token.trim().length > 0;

  const handleTest = () => {
    if (!isFormValid) {
      showError({
        title: 'Missing token',
        message: 'Please enter your MotherDuck access token',
      });
      return;
    }
    testConnection(token.trim());
  };

  const handleConnect = () => {
    if (!isFormValid) {
      showError({
        title: 'Missing token',
        message: 'Please enter your MotherDuck access token',
      });
      return;
    }
    addConnection(token.trim(), onClose);
  };

  return (
    <Stack gap={16}>
      <Text size="sm" c="text-secondary" className="pl-4">
        Connect to your MotherDuck cloud databases
      </Text>

      <Stack gap={12}>
        <PasswordInput
          label="Access Token"
          data-testid={setDataTestId('motherduck-token-input')}
          placeholder="your-motherduck-token"
          value={token}
          onChange={(event) => setToken(event.currentTarget.value)}
          description={
            <>
              {'Your MotherDuck service token. '}
              <Anchor
                href="https://app.motherduck.com/settings/tokens"
                target="_blank"
                rel="noopener noreferrer"
                size="xs"
              >
                Get a token
              </Anchor>
            </>
          }
          required
        />
      </Stack>

      <Group justify="end" className="mt-4">
        <Button variant="transparent" onClick={onBack}>
          Cancel
        </Button>
        <Button
          variant="outline"
          onClick={handleTest}
          loading={isTesting}
          disabled={!isFormValid || isLoading}
          data-testid={setDataTestId('test-motherduck-connection-button')}
        >
          Test Connection
        </Button>
        <Button
          onClick={handleConnect}
          loading={isLoading || isTesting}
          disabled={!isFormValid || isTesting}
          data-testid={setDataTestId('connect-motherduck-button')}
        >
          Connect
        </Button>
      </Group>
    </Stack>
  );
}

function MotherDuckReload({
  pool,
  onBack,
}: {
  pool: AsyncDuckDBConnectionPool;
  onBack: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = async () => {
    setSaving(true);
    try {
      // A scheduled checkpoint can still be in flight when forceCheckpoint
      // returns. Wait for an explicit checkpoint before leaving this page.
      await pool.query(`FORCE CHECKPOINT ${toDuckDBIdentifier(PERSISTENT_DB_NAME)};`);
      await flushLiveScriptContent();
      if (!mounted.current) return;
      sessionStorage.setItem(SESSION_STORAGE_KEYS.RESUME_MOTHERDUCK, 'true');
      window.location.reload();
    } catch {
      setSaving(false);
      showError({
        title: 'Could not prepare for reload',
        message: 'Check that your work is saved and try again.',
      });
    }
  };

  return (
    <Stack gap={16}>
      <Text size="sm">
        MotherDuck requires single-threaded DuckDB. PondPilot will save your scripts and local
        database, then reload and reopen this form. Temporary tables and session settings will be
        lost.
        {!fileSystemService.canPersistHandles() &&
          ' You will need to reselect any local files after reloading.'}
      </Text>
      <Group justify="end">
        <Button variant="transparent" onClick={onBack} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={reload} loading={saving}>
          Reload and continue
        </Button>
      </Group>
    </Stack>
  );
}
