import type { GoogleSheetLink } from './google-sheets';

const FOLDER = 'google-sheets';

/** The two kinds of links have different IDs, but nothing says that they never match. */
const getFolderName = ({ spreadsheetId, isPublished }: GoogleSheetLink) =>
  `${isPublished ? 'published' : 'shared'}-${spreadsheetId}`;

/** Each spreadsheet has its own folder, so that two of them can have the same title. */
export async function openGoogleSheetFile(
  link: GoogleSheetLink,
  title: string,
): Promise<FileSystemFileHandle> {
  const root = await navigator.storage.getDirectory();
  const sheets = await root.getDirectoryHandle(FOLDER, { create: true });
  const folder = await sheets.getDirectoryHandle(getFolderName(link), { create: true });
  return folder.getFileHandle(`${title}.xlsx`, { create: true });
}

export async function writeGoogleSheetFile(
  handle: FileSystemFileHandle,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
  } catch (error) {
    // The file keeps its old content.
    await writable.abort().catch(console.warn);
    throw error;
  }
  await writable.close();
}

export async function removeGoogleSheetFile(link: GoogleSheetLink): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    const sheets = await root.getDirectoryHandle(FOLDER);
    await sheets.removeEntry(getFolderName(link), { recursive: true });
  } catch (error) {
    console.warn('Could not remove the stored Google Sheet:', error);
  }
}
