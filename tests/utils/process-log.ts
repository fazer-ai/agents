import pino from "pino";
import logger from "@/api/lib/logger";

// The process log's lines as pino serialized them (serializers applied, `cause` chain and stack
// included), captured at the logger's own stream. A spy on `logger.warn` would see the object before
// the `err` serializer runs, which is where the text a provider wrote gets in or stays out.
export function captureProcessLog(): { lines: string[]; stop: () => void } {
  const stream = Reflect.get(logger, pino.symbols.streamSym) as {
    write: (chunk: string) => boolean;
  };
  const original = stream.write;
  const lines: string[] = [];
  stream.write = (chunk: string) => {
    lines.push(chunk);
    return true;
  };
  return {
    lines,
    stop: () => {
      stream.write = original;
    },
  };
}
