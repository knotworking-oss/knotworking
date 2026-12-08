/** Who a contract is with, in words: the linked customer and supplier, then the named party. */
export function partyLabel(c: {
  customerId: string | null;
  supplierId: string | null;
  partyName: string | null;
  customer: { name: string } | null;
  supplier: { name: string } | null;
}) {
  const names = [
    c.customer?.name ?? (c.customerId ? "A customer" : null),
    c.supplier?.name ?? (c.supplierId ? "A supplier" : null),
    c.partyName,
  ].filter((n): n is string => Boolean(n));
  return names.length ? [...new Set(names)].join(" · ") : "No party";
}
