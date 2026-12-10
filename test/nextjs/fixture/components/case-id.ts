// The scenario id that the test runner puts in the query string. Call it only
// in the browser (event handlers, effects, client-only renders).
export function caseId(): string {
  return new URLSearchParams(window.location.search).get('case') ?? 'no-case';
}
