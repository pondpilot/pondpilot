import { PRQL_COMPILE_OPTIONS, PrqlBindings } from '@utils/prql/compiler';
import * as prqlc from 'prqlc';

/** The real compiler, in its build for Node. */
export const bindings: PrqlBindings = {
  compile: (source) =>
    prqlc.compile(source, Object.assign(new prqlc.CompileOptions(), PRQL_COMPILE_OPTIONS)),
  parse: prqlc.prql_to_pl,
  print: prqlc.pl_to_prql,
};
