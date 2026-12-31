import { Stack, Text } from '@mantine/core';
import { setDataTestId } from '@utils/test-id';

interface JsonOptionsProps {
  format: 'json' | 'ndjson';
}

export function JsonOptions({ format }: JsonOptionsProps) {
  return (
    <Stack gap="md" data-testid={setDataTestId(`export-${format}-options`)}>
      <Text size="sm" c="text-secondary">
        {format === 'json'
          ? 'Exports one JSON array of row objects, readable by most tools.'
          : 'Exports one JSON object per line (JSON Lines), better for large files and streaming tools.'}
      </Text>
      <Text size="sm" c="text-secondary">
        Uses DuckDB&apos;s native export. Binary values are Base64-encoded, and NaN or Infinity
        become null.
      </Text>
    </Stack>
  );
}
