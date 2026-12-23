/**
 * What keeps text a person typed out of the database. PostgreSQL can't store a
 * NUL or half of a surrogate pair. Other control characters are stored, and
 * arrive unseen in text pasted from office documents and PDFs.
 */
export function typedTextProblem(value: string, maximum = Infinity): "long" | "characters" | undefined {
  if (value.length > maximum) return "long";
  return /\p{Cs}|\0/u.test(value) ? "characters" : undefined;
}
