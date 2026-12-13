import { Predicate } from "effect";

/** The text to show for anything a `catch` or a failed effect hands back. */
export function messageFor(cause: unknown): string {
  return Predicate.isError(cause) ? cause.message : String(cause);
}
