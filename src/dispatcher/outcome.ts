/**
 * What is known about something the dispatcher tried to do. It lives in its own file, without imports, because the server
 * reads the errors of older dispatchers with it.
 *
 * - Never tried: Lines has no attempt on record. Go ahead.
 * - Refused: it certainly didn't happen. It can be tried again, or reported as a failure.
 * - Done: only Lines still has to be told.
 * - Unknown: it may have happened. Look first, and never repeat it blindly.
 */

/** It certainly didn't happen. Any other error leaves that open. */
export class Refused extends Error {}
/** The dispatcher didn't even try: what it was for isn't there any more. */
export class Changed extends Refused {}

/** What a look at T3 Code or GitHub says. `later`: it can't be told yet. `never`: it can't be told at all. */
export type Seen = "yes" | "no" | "later" | "never";

const CERTAIN = [
  // The command didn't start, or stopped before it called anybody. The last one is the dispatcher's own check.
  /\bENOENT\b|gh auth login|This isn't a |changed since Lines prepared/,
  // GitHub's answers. 408 and everything from 500 up can come after the work is done.
  /\bHTTP 4(?!08)\d\d\b/,
  /\bGraphQL: (?!Something went wrong|.*time(?:d )?-?out)/i,
];
/** Whether an error of `gh` proves that GitHub did nothing. */
export const refused = (error: string) => CERTAIN.some((r) => r.test(error));
