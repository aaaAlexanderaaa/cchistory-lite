export {
  asString,
  asNumber,
  asBoolean,
  asArray,
  isObject,
  safeJsonParse,
  truncate,
  compareFragments,
  compareTimeThenSeq,
  dedupeById,
  formatErrorMessage,
  sumDefinedNumbers,
  firstDefinedNumber,
  epochMillisToIso,
  coerceIso,
  sha1,
} from "@cchistory/domain";

/** Append items without spreading them onto the JS call stack. */
export function appendAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) {
    target.push(item);
  }
}
