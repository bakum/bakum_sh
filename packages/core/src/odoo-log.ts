import type { TestsResult } from '@bm/shared';

export interface OdooLogSummary {
  errors: number;
  criticals: number;
  warnings: number;
  /** First line of each traceback block / ERROR+ record, for the build error message. */
  problems: string[];
  tests: TestsResult | null;
}

const RECORD = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3} \d+ (DEBUG|INFO|WARNING|ERROR|CRITICAL) (\S+) ([\w.]+): (.*)$/;
// "0 failed, 1 error(s) of 12 tests when loading database 'x'" (Odoo 16–19)
const TEST_SUMMARY = /(\d+) failed, (\d+) error\(s\) of (\d+) tests/;
const TEST_FAIL = /^(FAIL|ERROR): (\S+)/;
/** Loggers of test code: `odoo.tests.*` and `odoo.addons.<module>.tests.*`. */
const TEST_LOGGER = /^odoo\.(tests|addons\.\w+\.tests)(\.|$)/;
/** `OdooTestResult.addSkip`: "skipped TestX.test_y : reason" (Odoo 16–19), logged by the test's own logger. */
const TEST_SKIP = /^skipped (.+?) : (.*)$/;
/**
 * Skip reasons of browser tests that cannot run in this image (`odoo/tests/common.py`): no websocket-client,
 * no Chrome executable, Chrome did not start or could not be reached.
 */
const NO_BROWSER = /websocket-client|chrom(e|ium)/i;

/**
 * Incremental parser of Odoo server output (spec 8.8): counts WARNING / ERROR / CRITICAL records, the test summary
 * line, FAIL: / ERROR: entries. Lines that are not log records (tracebacks) belong to the previous record. Test
 * warnings (orange status) are WARNING records of test loggers only: installing modules logs warnings of its own.
 */
export class OdooLogParser {
  private s: OdooLogSummary = { errors: 0, criticals: 0, warnings: 0, problems: [], tests: null };
  private total: number | null = null;
  private failed = 0;
  private errored = 0;
  private testWarnings = 0;
  private skipped = 0;
  private skippedRun = 0;
  private browserSkipped = 0;
  private failures = new Set<string>();

  push(raw: string): void {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    const m = RECORD.exec(line);
    if (m) {
      const [, level, , logger, msg] = m;
      if (level === 'WARNING') {
        this.s.warnings++;
        if (TEST_LOGGER.test(logger!)) this.testWarnings++;
      } else if (level === 'ERROR') {
        this.s.errors++;
        if (this.s.problems.length < 10) this.s.problems.push(`${logger}: ${msg}`);
      } else if (level === 'CRITICAL') {
        this.s.criticals++;
        if (this.s.problems.length < 10) this.s.problems.push(`${logger}: ${msg}`);
      }
      const t = TEST_SUMMARY.exec(msg!);
      if (t) {
        this.failed = Number(t[1]);
        this.errored = Number(t[2]);
        this.total = Number(t[3]);
      }
      const f = TEST_FAIL.exec(msg!);
      if (f) this.failures.add(`${f[1]}: ${f[2]}`);
      const sk = level === 'INFO' && TEST_LOGGER.test(logger!) ? TEST_SKIP.exec(msg!) : null;
      if (sk) {
        this.skipped++;
        // A test that started counts in "of N tests"; a skip in setUpClass ("setUpClass (x.TestY)") does not.
        if (!/\s/.test(sk[1]!)) this.skippedRun++;
        if (NO_BROWSER.test(sk[2]!)) this.browserSkipped++;
      }
      return;
    }
    const f = TEST_FAIL.exec(line);
    if (f) this.failures.add(`${f[1]}: ${f[2]}`);
  }

  result(): OdooLogSummary {
    const tests =
      this.total === null
        ? null
        : {
            // Odoo's "of N tests" includes the skipped ones.
            passed: Math.max(0, this.total - this.failed - this.errored - this.skippedRun),
            failed: this.failed,
            errors: this.errored,
            warnings: this.testWarnings,
            failures: [...this.failures],
            skipped: this.skipped,
            browserSkipped: this.browserSkipped,
          };
    return { ...this.s, problems: [...this.s.problems], tests };
  }
}

export function parseOdooLog(lines: Iterable<string>): OdooLogSummary {
  const p = new OdooLogParser();
  for (const l of lines) p.push(l);
  return p.result();
}
