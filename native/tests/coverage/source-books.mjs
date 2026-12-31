// Fixture format from tests/integration/fixtures/file-picker.ts. Headerless
// SheetJS cells and its representation of an empty sheet matter to DuckDB.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as XLSX from 'xlsx';

function write(name, sheets) {
  const book = XLSX.utils.book_new();
  for (const [sheet, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows, { skipHeader: true }), sheet);
  }
  writeFileSync(
    join(process.argv[2], name),
    XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
  );
}

write('a.xlsx', { testSheet: [{ col: 'dataXLSX1' }] });
write('test.xlsx', {
  Employees: [
    { id: 1, name: 'Alice', department: 'Engineering' },
    { id: 2, name: 'Bob', department: 'Marketing' },
    { id: 3, name: 'Charlie', department: 'Sales' },
  ],
  Products: [
    { product: 'Widget', price: 19.99, stock: 42 },
    { product: 'Gadget', price: 24.99, stock: 27 },
    { product: 'Doohickey', price: 14.99, stock: 15 },
  ],
  EmptySheet: [{}],
});
write('Sales.xlsx', {
  'West "net"': [{ n: 17 }],
  'East "gross"': [{ n: 29 }],
});
