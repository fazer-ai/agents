import { DATA_FENCE } from "@/graph/markers";
import { formatWithPattern } from "@/graph/time";
import { clipText } from "@/lib/text";
import type { ProactiveOption } from "./definition";

// What the agent reads about a proactive message: the send record written into its thread after the
// template goes out, and the fixed prompt section an agent with definitions carries. Portuguese, like
// every other marker the model reads (../../graph/markers.ts). Pure.

const RECORD_TEXT_MAX = 4000;
const DATA_VALUE_MAX = 300;
const DATA_FIELDS_MAX = 30;

function inline(s: string, max: number): string {
  return clipText(
    s
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars is the point.
      .replace(/[\u0000-\u001F\u007F]+/g, " ")
      .split(DATA_FENCE)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );
}

function block(s: string): string[] {
  return s
    .replace(/\r\n?/g, "\n")
    .split(DATA_FENCE)
    .join(" ")
    .split("\n")
    .map((l) =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars is the point.
      l.replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, " ").trimEnd(),
    )
    .filter((l, i, all) => !(l === "" && all[i - 1] === ""));
}

export interface SendRecordInput {
  name: string;
  key: string;
  description: string;
  // The text as the customer received it.
  text: string;
  data: Record<string, unknown>;
  options: ProactiveOption[];
  answerUntil: Date;
  timezone: string;
}

// What each behavior does, in the words the agent needs to act on a tap.
function behaviorText(option: ProactiveOption): string {
  switch (option.behavior.type) {
    case "agent":
      return "nenhuma ação automática. O toque chega a você como resposta do cliente, e você decide como seguir";
  }
}

// The customer's text and the dispatch data came from outside (the template's text has the data in
// it), so both ride between two fences, one line each quoted with `| `. The fence token is dropped from
// inside, so the closing fence cannot be forged. The block fits `max` characters with both fences:
// whole lines while they fit, the line that does not cut, the rest dropped. Null when not even the
// fences fit.
function fencedWithin(lines: string[], max: number): string | null {
  const shell = DATA_FENCE.length * 2 + 2;
  if (max < shell + 4) return null;
  const kept: string[] = [];
  let used = shell;
  for (const l of lines) {
    const quoted = `| ${l}`;
    const cost = quoted.length + 1;
    if (used + cost <= max) {
      kept.push(quoted);
      used += cost;
      continue;
    }
    const room = max - used - 1;
    if (room > 3) kept.push(clipText(quoted, room));
    break;
  }
  return [DATA_FENCE, ...kept, DATA_FENCE].join("\n");
}

// The record within RECORD_TEXT_MAX, by section: the parts the agent needs to read a reply (what it
// is, the options and the answer window) are always whole, and the variable sections (the text, the
// data, the operator's description) share what is left, in that order, each cut on its own and its
// fences kept.
export function renderSendRecord(r: SendRecordInput): string {
  const dataLines = Object.entries(r.data)
    .slice(0, DATA_FIELDS_MAX)
    .map(([k, v]) => {
      const value =
        typeof v === "string" || typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : JSON.stringify(v);
      return `${inline(k, 64)}: ${inline(value ?? "", DATA_VALUE_MAX)}`;
    });
  const until = formatWithPattern(
    r.answerUntil,
    r.timezone,
    "YYYY-MM-DD HH:mm",
  );
  const head = [
    "(Registro do sistema: mensagem automática enviada a este cliente pelo sistema da empresa. Não foi escrita por você nem por um atendente.)",
    `Tipo: ${inline(r.name, 120)} (${inline(r.key, 64)})`,
  ];
  const tail: string[] = [];
  if (r.options.length > 0) {
    tail.push(
      "Opções que o cliente pode tocar:",
      r.options
        .map((o) => `- "${inline(o.text, 64)}": ${behaviorText(o)}`)
        .join("\n"),
    );
  }
  tail.push(
    `Uma resposta do cliente conta como resposta a este envio até ${until} (${r.timezone}).`,
  );
  const size = (parts: string[]) => parts.reduce((n, p) => n + p.length + 1, 0);
  let left = RECORD_TEXT_MAX - size(head) - size(tail);

  const middle: string[] = [];
  const TEXT_LABEL = "Texto que o cliente recebeu:";
  const text = fencedWithin(block(r.text), left - TEXT_LABEL.length - 1);
  if (text) {
    middle.push(TEXT_LABEL, text);
    left -= size([TEXT_LABEL, text]);
  }
  const DATA_LABEL = "Dados do envio:";
  if (dataLines.length > 0) {
    const data = fencedWithin(dataLines, left - DATA_LABEL.length - 1);
    if (data) {
      middle.push(DATA_LABEL, data);
      left -= size([DATA_LABEL, data]);
    }
  }
  const DESCRIPTION_LABEL = "O que é e como agir nas respostas: ";
  const description = r.description.trim();
  const room = left - DESCRIPTION_LABEL.length - 1;
  // NOTE: the operator's description goes right after the type, and is the section that gives way.
  if (description && room > 0)
    head.push(`${DESCRIPTION_LABEL}${clipText(description, room)}`);
  return [...head, ...middle, ...tail].join("\n");
}

// The fixed section of the system prompt of an agent with at least one definition. It states the
// mechanism and one rule, and names no definition: the records carry what each message was.
export const PROACTIVE_PROMPT_SECTION = [
  "<mensagens-automaticas>",
  "O sistema da empresa pode enviar a um cliente mensagens automáticas, como lembretes e avisos, sem passar por você. Cada envio aparece no histórico como um registro do sistema, com o texto que o cliente recebeu, os dados do envio e as opções que ele pode tocar.",
  "- Use o registro para entender a que o cliente está respondendo e para responder perguntas sobre o que foi enviado (horário, data, valores).",
  "- Uma opção pode disparar uma ação fixa no sistema da empresa, que você não executa. Nunca diga que uma ação aconteceu (confirmação, cancelamento, remarcação) se nenhum registro no histórico disser que ela aconteceu.",
  "- Você não escreveu essas mensagens. Não peça desculpas por elas nem as repita como se fossem suas.",
  "</mensagens-automaticas>",
].join("\n");
