import { showSuccess } from '@components/app-notifications';
import { addGoogleSheet } from '@controllers/google-sheets';
import { Button, Group, Stack, Text, TextInput } from '@mantine/core';
import { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { parseGoogleSheetLink } from '@utils/google-sheets';
import { describeGoogleSheetResult } from '@utils/google-sheets-messages';
import { sanitizeErrorMessage } from '@utils/sanitize-error';
import { setDataTestId } from '@utils/test-id';
import { FormEvent, useState } from 'react';

interface GoogleSheetsConfigProps {
  pool: AsyncDuckDBConnectionPool | null;
  onBack: () => void;
  onClose: () => void;
}

export function GoogleSheetsConfig({ pool, onBack, onClose }: GoogleSheetsConfigProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!pool || isLoading) return;
    const link = parseGoogleSheetLink(text);
    if (!link) {
      setError(
        'This is not a link to a Google Sheet. It starts with docs.google.com/spreadsheets.',
      );
      return;
    }
    setError(null);
    setIsLoading(true);
    try {
      const result = await addGoogleSheet(pool, link);
      onClose();
      showSuccess({ title: `Added ${result.name}`, message: describeGoogleSheetResult(result) });
    } catch (problem) {
      setError(sanitizeErrorMessage(problem instanceof Error ? problem.message : String(problem)));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <Stack gap={16}>
        <Text size="sm" c="text-secondary" className="pl-4">
          Every tab becomes a table. PondPilot keeps a copy in this browser, which you can refresh
          in the sidebar.
        </Text>
        <TextInput
          label="Link to the sheet"
          description='In Google Sheets, open "Share", set the access to "Anyone with the link", and copy the link.'
          placeholder="https://docs.google.com/spreadsheets/d/…"
          value={text}
          onChange={(event) => {
            setText(event.currentTarget.value);
            setError(null);
          }}
          error={error}
          disabled={isLoading}
          data-autofocus
          data-testid={setDataTestId('google-sheets-link-input')}
        />
        <Group justify="end" className="mt-4">
          <Button variant="transparent" onClick={onBack} disabled={isLoading}>
            Cancel
          </Button>
          <Button
            type="submit"
            loading={isLoading}
            disabled={!pool || !text.trim()}
            data-testid={setDataTestId('google-sheets-add-button')}
          >
            Add Sheet
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
