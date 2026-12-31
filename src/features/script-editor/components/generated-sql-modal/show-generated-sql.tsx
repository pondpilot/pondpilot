import { createSQLScript } from '@controllers/sql-script';
import { getOrCreateTabFromScript } from '@controllers/tab';
import { Button, Code, Group, ScrollArea, Stack } from '@mantine/core';
import { modals } from '@mantine/modals';
import type { SQLScript } from '@models/sql-script';
import { copyToClipboard } from '@utils/clipboard';
import { formatSQLSafe } from '@utils/sql-formatter';
import { setDataTestId } from '@utils/test-id';

/** Shows the SQL that a PRQL query compiles to. */
export const showGeneratedSql = (script: SQLScript, sql: string): void => {
  const text = formatSQLSafe(sql).result.trim();
  const modalId = modals.open({
    title: 'Generated SQL',
    size: 700,
    children: (
      <Stack>
        <ScrollArea.Autosize mah="60vh">
          <Code block data-testid={setDataTestId('generated-sql')}>
            {text}
          </Code>
        </ScrollArea.Autosize>
        <Group justify="end">
          <Button
            variant="transparent"
            c="text-secondary"
            onClick={() => copyToClipboard(text, { showNotification: true })}
          >
            Copy
          </Button>
          <Button
            onClick={() => {
              getOrCreateTabFromScript(
                createSQLScript(script.name, text, 'sql', script.isForeign),
                true,
              );
              modals.close(modalId);
            }}
          >
            Open as SQL Query
          </Button>
        </Group>
      </Stack>
    ),
  });
};
