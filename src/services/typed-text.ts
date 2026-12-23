/**
 * What keeps text a person typed out of the database. PostgreSQL can't store a
 * NUL or half of a surrogate pair, and no other control character but a tab or
 * a line break is ever typed.
 */
export function typedTextProblem(value: string, maximum = Infinity): "long" | "characters" | undefined {
  if (value.length > maximum) return "long";
  return /\p{Cs}|(?![\t\n\r])\p{Cc}/u.test(value) ? "characters" : undefined;
}
