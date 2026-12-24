/** Turn a stored `snake_case` or `kebab-case` token into a Title Case label. */
export function titleCaseToken(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}
