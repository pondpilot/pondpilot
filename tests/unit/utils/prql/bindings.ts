import type { PrqlBindings } from '@utils/prql/compiler';
import * as prqlc from 'prqlc';

/** The real compiler, in its build for Node. */
export const bindings: PrqlBindings = {
  compile: (source) => {
    const options = new prqlc.CompileOptions();
    options.target = 'sql.duckdb';
    options.signature_comment = false;
    return prqlc.compile(source, options);
  },
  parse: prqlc.prql_to_pl,
  print: prqlc.pl_to_prql,
};
