import { errorText } from '../../util/async';

const MISSING_MODULE = /Cannot find (package|module)|ERR_MODULE_NOT_FOUND/i;
const PATHS = /[A-Za-z]:\\[^\s'")]+|\/(?:[\w.-]+\/){2,}[\w.-]*/g;

/** Plain-language reason a computer could not start: no file paths, and a hint for a missing component. */
export function computerStartMessage(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';
  const raw = errorText(error);
  if (code === 'ERR_MODULE_NOT_FOUND' || MISSING_MODULE.test(raw)) {
    return 'A browser component this computer needs is not available on this hub. Restart the hub with `npm start` (see the runbook), or reinstall dependencies.';
  }
  return raw.replace(PATHS, '<path>');
}
