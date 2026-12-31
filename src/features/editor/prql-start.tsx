import { Button, Group, Text } from '@mantine/core';
import type { SchemaMetadata } from '@pondpilot/flowscope-core';
import { getTableNames } from '@utils/prql/completion';
import { setDataTestId } from '@utils/test-id';

interface PrqlStartProps {
  schema?: SchemaMetadata;
  onPick: (table: string) => void;
}

const MAX_TABLES = 8;

/** What an empty PRQL query shows, so that nobody has to know how to begin. */
export const PrqlStart = ({ schema, onPick }: PrqlStartProps) => {
  const names = getTableNames(schema);

  return (
    <div
      // The editor stays usable around the buttons.
      className="absolute left-[72px] top-9 right-8 z-10 pointer-events-none"
      data-testid={setDataTestId('prql-start')}
    >
      <Text c="text-secondary" size="sm">
        {names.length > 0
          ? 'Pick a table to start with:'
          : 'Add a file to start with, or read one from the web: from `https://…/data.parquet`'}
      </Text>
      <Group gap={8} mt={8}>
        {names.slice(0, MAX_TABLES).map((name) => (
          <Button
            key={name}
            size="xs"
            variant="outline"
            className="pointer-events-auto"
            onClick={() => onPick(name)}
          >
            {name.replaceAll('`', '')}
          </Button>
        ))}
        {names.length > MAX_TABLES && (
          <Text c="text-secondary" size="sm">
            and {names.length - MAX_TABLES} more
          </Text>
        )}
      </Group>
    </div>
  );
};
