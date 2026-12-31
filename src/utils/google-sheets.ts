import type { GoogleSheetOrigin } from '@models/file-system';

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_TITLE_LENGTH = 100;

export type GoogleSheetLink = Pick<GoogleSheetOrigin, 'spreadsheetId' | 'isPublished'>;

/** An error whose message is for the user. */
export class GoogleSheetError extends Error {}

/**
 * Finds the spreadsheet in a link, as in the address bar, from "Share", or from
 * "Publish to web". Those of the last kind have another ID, after `/d/e/`.
 */
export function parseGoogleSheetLink(text: string): GoogleSheetLink | null {
  const match =
    /^(?:https?:\/\/)?docs\.google\.com\/(?:a\/[^/]+\/)?spreadsheets\/(?:u\/\d+\/)?d\/(e\/)?([\w-]{20,})(?:[/?#]|$)/i.exec(
      text.trim(),
    );
  return match ? { spreadsheetId: match[2], isPublished: !!match[1] } : null;
}

export const getGoogleSheetUrl = ({ spreadsheetId, isPublished }: GoogleSheetLink): string =>
  isPublished
    ? `https://docs.google.com/spreadsheets/d/e/${spreadsheetId}/pubhtml`
    : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

const getDownloadUrl = ({ spreadsheetId, isPublished }: GoogleSheetLink): string =>
  isPublished
    ? `https://docs.google.com/spreadsheets/d/e/${spreadsheetId}/pub?output=xlsx`
    : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=xlsx`;

/** The title of the spreadsheet, as a name that files can have. */
export function getTitleFromHeader(contentDisposition: string | null): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition ?? '')?.[1];
  const plain = /filename="([^"]*)"/i.exec(contentDisposition ?? '')?.[1];
  let name = plain ?? '';
  try {
    if (encoded) name = decodeURIComponent(encoded);
  } catch {
    // Not encoded correctly, so the plain name has to do.
  }
  const title = name
    .replace(/\.xlsx$/i, '')
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...title].slice(0, MAX_TITLE_LENGTH).join('').trim() || 'Google Sheet';
}

const isXlsx = (bytes: Uint8Array): boolean => bytes[0] === 0x50 && bytes[1] === 0x4b;

const NOT_SHARED =
  'Google did not let PondPilot read this sheet. In Google Sheets, open "Share" and set the access to "Anyone with the link". If it is shared already, check your internet connection.';

/** Downloads all tabs of a spreadsheet as one Excel file. No account is involved. */
export async function downloadGoogleSheet(
  link: GoogleSheetLink,
): Promise<{ title: string; bytes: Uint8Array<ArrayBuffer> }> {
  let response: Response;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    response = await fetch(getDownloadUrl(link), {
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if ((error as Error)?.name === 'TimeoutError') {
      throw new GoogleSheetError('Google took too long to send this sheet. Try again later.');
    }
    // For a private sheet, Google goes to its login page, which a browser only
    // reports as a failed request, like a missing connection.
    throw new GoogleSheetError(NOT_SHARED);
  }
  if (response.status === 404 || response.status === 410) {
    throw new GoogleSheetError('Google cannot find this sheet. Check the link.');
  }
  if (response.status === 429 || response.status >= 500) {
    throw new GoogleSheetError(
      'Google could not send this sheet now. Try again in a few minutes. Very large sheets can also cause this.',
    );
  }
  if (!response.ok || !isXlsx(bytes)) throw new GoogleSheetError(NOT_SHARED);
  return { title: getTitleFromHeader(response.headers.get('content-disposition')), bytes };
}
