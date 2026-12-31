/** Says what came out of adding or refreshing a spreadsheet. */
export function describeGoogleSheetResult({
  tableCount,
  skippedTabs,
}: {
  tableCount: number;
  skippedTabs: string[];
}): string {
  const tables = `${tableCount} ${tableCount === 1 ? 'table' : 'tables'}.`;
  return skippedTabs.length > 0
    ? `${tables} Tabs without data were left out: ${skippedTabs.join(', ')}.`
    : tables;
}
