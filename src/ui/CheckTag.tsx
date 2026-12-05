// The tests panels' marks as visible text (Ruling P10; plan Task 6.2): the tablet's tests app has no devtools, so the
// two-device check reads its panel from the screen, where each answer also shows as ⟦mark=value⟧. Only the tests
// panels draw it (they exist only in the tests app); a value is a state, a kind, a count, a digest or the join code.

export function CheckTag({ a, x }: { readonly a: string; readonly x: string | undefined }) {
  return x === undefined ? null : <span className="meta" data-tag={a} style={{ display: 'block', fontSize: 11 }}>{`⟦${a}=${x}⟧`}</span>;
}
