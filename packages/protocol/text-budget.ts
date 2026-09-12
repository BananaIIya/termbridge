/** UTF-8-safe prefix bounded by the encoded JSON string body, including escapes. */
export function jsonTextPrefix(text: string, budget: number): string {
  const fits = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2 <= budget;
  if (fits(text)) return text;
  let low = 0, high = text.length;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    // Only compare whole code points: a lone high surrogate JSON-escapes to
    // six bytes, while its complete pair may need only four UTF-8 bytes.
    if (mid < text.length && /[\uD800-\uDBFF]/.test(text[mid - 1]!) && /[\uDC00-\uDFFF]/.test(text[mid]!)) mid++;
    if (fits(text.slice(0, mid))) low = mid;
    else {
      high = mid - 1;
      if (high > 0 && /[\uD800-\uDBFF]/.test(text[high - 1]!) && /[\uDC00-\uDFFF]/.test(text[high]!)) high--;
    }
  }
  return text.slice(0, low);
}

export function utf8Prefix(text: string, maxBytes: number, maxLines = Number.MAX_SAFE_INTEGER): string {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  let lines = 0;
  for (let i = 0; i < end; i++) if (bytes[i] === 10 && ++lines >= maxLines) { end = i + 1; break; }
  return bytes.subarray(0, end).toString("utf8");
}
