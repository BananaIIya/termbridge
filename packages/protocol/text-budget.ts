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
