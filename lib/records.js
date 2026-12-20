export function buildRecordSig(r) {
  const parts = [r.consumerId, r.sender, r.type, r.content, r.file, r.time].map((v) => (v == null ? '' : String(v)))
  const shop = String(r.shop ?? '').trim()
  return shop ? JSON.stringify([shop, ...parts]) : parts.join('\u0001')
}

export function buildRecordAnchor(record) {
  return buildRecordSig(record.legacyUnassigned ? { ...record, shop: '' } : record)
}
