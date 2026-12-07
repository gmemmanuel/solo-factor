/**
 * The Board badge: how many finished tickets are waiting for the founder to
 * archive (they review and archives them to see throughput, and kept opening the
 * Board to check; 5 Dec 2026), green while tickets are moving. With nothing to
 * archive it is the plain green dot. app.tsx's REPLY_PILL_CSS keys the green on a label
 * ending " moving", so that part always comes last.
 */
export function boardBadge(items: { status: string }[]): { count?: number; label: string } | null {
  const moving = items.filter((item) => item.status === "running").length;
  const toArchive = items.filter((item) => item.status === "done").length;
  const movingLabel = moving === 0 ? null : `${moving} ticket${moving === 1 ? "" : "s"} moving`;
  if (toArchive === 0) return movingLabel === null ? null : { label: movingLabel };
  const archiveLabel = `${toArchive} finished to archive`;
  return { count: toArchive, label: movingLabel === null ? archiveLabel : `${archiveLabel}, ${movingLabel}` };
}
