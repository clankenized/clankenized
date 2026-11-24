/**
 * The 0x quote issues.
 *
 * The keeper refused every quote before this was fixed: `blockingIssues`
 * returned the *keys* of the issues object, so a clean quote — which always
 * carries `simulationIncomplete: false` and `invalidSourcesPassed: []` — was
 * read as a flagged quote.
 *
 *   npm run test:zeroex
 */
import { blockingIssues, quoteWarnings, isUsableQuote } from '../api/zeroex.js';

const ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';

let failures = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`}`);
};

// what the allowance holder flow always looks like: the taker holds no
// tokens and has no allowance at quote time
const clean = {
  buyAmount: '1674438312715005',
  transaction: { to: ALLOWANCE_HOLDER },
  issues: {
    balance: { token: '0x9f8', actual: '0', expected: '100' },
    allowance: { actual: '0', spender: ALLOWANCE_HOLDER },
    simulationIncomplete: false,
    invalidSourcesPassed: [],
  },
};

check('a clean quote has no blocking issues', blockingIssues(clean), []);
check('a clean quote has no warnings', quoteWarnings(clean), []);
check('a clean quote is usable', isUsableQuote(clean), true);
check(
  'the balance and the allowance issue are expected, not blocking',
  blockingIssues({
    issues: { balance: { actual: '0' }, allowance: { actual: '0' } },
  }),
  [],
);
check(
  'an incomplete simulation is a warning, not a blocker',
  blockingIssues({ issues: { simulationIncomplete: true, invalidSourcesPassed: [] } }),
  [],
);
check(
  'an incomplete simulation is reported as a warning',
  quoteWarnings({ issues: { simulationIncomplete: true } }),
  [['simulationIncomplete', true]],
);
check(
  'a route through a source we do not trust blocks',
  blockingIssues({ issues: { invalidSourcesPassed: ['cowswap'] } }),
  [['invalidSourcesPassed', ['cowswap']]],
);
check(
  'an unknown issue with a value blocks',
  blockingIssues({ issues: { somethingNew: 'boom' } }),
  [['somethingNew', 'boom']],
);
check('no issues at all is fine', blockingIssues({}), []);
check('a quote without issues is fine', blockingIssues(undefined), []);
check(
  'a route that does not call the AllowanceHolder is not usable',
  isUsableQuote({ ...clean, transaction: { to: '0x1111111111111111111111111111111111111111' } }),
  false,
);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
