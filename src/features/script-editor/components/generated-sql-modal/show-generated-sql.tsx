import { createSQLScript } from '@controllers/sql-script';
import { getOrCreateTabFromScript } from '@controllers/tab';
import { Button, Code, Group, ScrollArea, Stack } from '@mantine/core';
import { modals } from '@mantine/modals';
import { copyToClipboard } from '@utils/clipboard';
import { setDataTestId } from '@utils/test-id';

/** Shows the SQL that a PRQL query compiles to. */
export const showGeneratedSql = (scriptName: string, sql: string): void => {
  const modalId = modals.open({
    title: 'Generated SQL',
    size: 700,
    children: (
      <Stack>
        <ScrollArea.Autosize mah="60vh">
          <Code block data-testid={setDataTestId('generated-sql')}>
            {sql.trim()}
          </Code>
        </ScrollArea.Autosize>
        <Group justify="end">
          <Button
            variant="transparent"
            c="text-secondary"
            onClick={() => copyToClipboard(sql.trim(), { showNotification: true })}
          >
            Copy
          </Button>
          <Button
            onClick={() => {
              getOrCreateTabFromScript(createSQLScript(scriptName, sql.trim()), true);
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
