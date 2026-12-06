import type { Txn } from '../types';

/** A memo Mani wrote from Amazon data (as opposed to one you typed). Mirrors AUTO_MEMO in server/amazon.ts. */
const AUTO_MEMO = /^Amazon( refund)?( \(charge (\d+) of (\d+)\))?(: .*)?$/;

/** The memo to show next to a transaction: yours if you wrote one; Mani's Amazon summary is replaced by the full item list. */
/**
 * What the bank itself called a transaction, when that says more than the tidy payee name does: an Etsy order shows as
 * the shop's name, and only the bank's wording ("Etsy.com*ThirdLayerCo") says it came through Etsy.
 */
/** Matched to an Amazon order with its items listed: those say what it was, so the bank's own details are left out. */
export function hasAmazonItems(t: Txn | null | undefined): boolean {
  return !!t?.amazon?.items.length;
}

export function bankWording(t: Txn): string | null {
  if (hasAmazonItems(t)) return null;
  const text = t.importDetails?.description ?? t.importedPayee;
  if (!text) return null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const others = t.importDetails?.others?.length ? ` · with ${t.importDetails.others.join(', ')}` : '';
  if (norm(text) === norm(t.payeeName ?? '') && !others) return null;
  return text + others;
}

export function displayMemo(t: Txn): string {
  return t.amazon?.items.length && AUTO_MEMO.test(t.memo) ? '' : t.memo;
}

/** Full Amazon item names for a transaction matched to an Amazon order (nothing otherwise). */
export default function AmazonItems({ t, className = '' }: { t: Txn; className?: string }) {
  if (!t.amazon?.items.length) return null;
  const part = AUTO_MEMO.exec(t.memo);
  const partNote = part?.[3] ? ` · charge ${part[3]} of ${part[4]}` : '';
  return (
    <div className={`amz-items ${className}`}>
      <span className="amz-label">
        Amazon{t.amount > 0 ? ' refund' : ''}
        {partNote}
      </span>
      <ul>
        {t.amazon.items.map((it) => (
          <li key={it}>{it}</li>
        ))}
      </ul>
    </div>
  );
}
