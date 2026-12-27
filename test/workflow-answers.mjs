// The workflow returns the part of a clerk's step answer that it reads.
export function fieldsTheScriptReads({ status, counts, plan, review, publication, correction }) {
  const { captured, reused, sameDocument } = counts;
  return {
    status,
    counts: { captured, reused, sameDocument },
    plan: { status: plan.status, items: plan.items.map(({ kind, index, code }) => ({ kind, index, code })) },
    review: { status: review.status },
    ...(publication === undefined ? {} : { publication: { status: publication.status } }),
    ...(correction === undefined ? {} : { correction }),
  };
}
