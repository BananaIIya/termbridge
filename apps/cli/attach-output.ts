import { decodeCursor, encodeCursor, ReasonCode } from "../../packages/protocol/index.js";

/** Cursor catch-up is bounded by the announced gap, never by the current tail. */
export async function replayGap(input: {
  id: string; generation: number; fromSeq: number; toSeq: number;
  read: (cursor: string) => Promise<{ ok: boolean; code?: string; content?: string; next_cursor?: string }>;
  write: (text: string) => void;
}): Promise<number> {
  let cursor = encodeCursor({ terminalId: input.id, generation: input.generation, nextSeq: input.fromSeq });
  let complete = input.fromSeq - 1;
  while (complete < input.toSeq) {
    const result = await input.read(cursor);
    if (!result.ok && result.code !== ReasonCode.OUTPUT_GAP) throw new Error("Unable to recover attach output gap");
    if (result.ok && result.content) {
      const events = JSON.parse(result.content) as Array<{ seq: number; text: string }>;
      for (const event of events) if (event.seq <= input.toSeq) input.write(event.text);
    }
    const next = result.next_cursor && decodeCursor(result.next_cursor);
    if (!next || result.next_cursor === cursor) throw new Error("Attach gap read made no progress");
    complete = next.nextSeq - 1;
    cursor = result.next_cursor!;
  }
  return input.toSeq;
}
