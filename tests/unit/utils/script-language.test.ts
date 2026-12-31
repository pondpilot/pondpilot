import { describe, expect, it } from '@jest/globals';
import type { SQLScript, SQLScriptId } from '@models/sql-script';
import {
  getLanguageFromFileName,
  getScriptFileName,
  getScriptLanguage,
} from '@utils/script-language';
import { decodeBase64ToScript, encodeScriptToBase64 } from '@utils/script-sharing';

const script: SQLScript = { id: 'id' as SQLScriptId, name: 'sales', content: 'from sales' };

describe('script language', () => {
  it('is SQL for scripts that were saved before PRQL support', () => {
    expect(getScriptLanguage(script)).toBe('sql');
    expect(getScriptFileName(script)).toBe('sales.sql');
  });

  it('gives a PRQL script its extension and reads it back', () => {
    const name = getScriptFileName({ ...script, language: 'prql' });
    expect(name).toBe('sales.prql');
    expect(getLanguageFromFileName(name)).toBe('prql');
    expect(getLanguageFromFileName('SALES.PRQL')).toBe('prql');
    expect(getLanguageFromFileName('prql.sql')).toBe('sql');
  });

  it('is part of a shared link only for PRQL', () => {
    const share = (value: SQLScript) => decodeBase64ToScript(encodeScriptToBase64(value));
    expect(share({ ...script, language: 'prql' })).toEqual({
      name: 'sales',
      content: 'from sales',
      language: 'prql',
    });
    expect(share(script)).toEqual({ name: 'sales', content: 'from sales' });
  });

  it('rejects a shared link in an unknown language', () => {
    const encoded = encodeScriptToBase64({ name: 'a', content: 'b' });
    expect(decodeBase64ToScript(encoded)).not.toBeNull();
    const unknown = btoa(encodeURIComponent('{"name":"a","content":"b","language":"python"}'));
    expect(decodeBase64ToScript(unknown)).toBeNull();
  });
});
