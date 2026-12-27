/** Cancel the previous lookup before handing the caller its own controller. */
export function replaceRequest(ref: { current: AbortController | null }): AbortController {
  ref.current?.abort();
  ref.current = new AbortController();
  return ref.current;
}
