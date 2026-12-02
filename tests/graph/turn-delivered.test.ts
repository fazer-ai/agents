import { describe, expect, test } from "bun:test";
import {
  answerDeliveryOf,
  type HandoffTurnState,
  type TurnState,
  turnDeliveredToCustomer,
  turnReachedTheCustomer,
} from "@/graph/tools/native";

// O critério é o do operador, e é de superfície: ESTE TURNO botou alguma coisa na frente do cliente?
// A transferência com `customerMessage` e a imagem entregue respondem que sim; a reação e a
// transferência que declarou não ter o que dizer respondem que não. Ler o NOME da ferramenta
// ("transferiu, logo respondeu") erra justamente na transferência muda. Este arquivo existe separado
// do rótulo porque o rótulo é consequência, e isto é a pergunta.

function turno(over: Partial<TurnState> = {}): TurnState {
  return {
    resolveRequested: false,
    pendingAttachments: [],
    imagesInFlight: 0,
    documentsInFlight: 0,
    attachmentsSeq: 0,
    ...over,
  };
}

function anexo(): TurnState["pendingAttachments"][number] {
  return {
    bytes: new ArrayBuffer(1),
    mime: "image/jpeg",
    fileName: "cardapio.jpg",
    order: 0,
    tool: "send_image",
    kind: "image",
  };
}

const transferiu = (
  over: Partial<HandoffTurnState> = {},
): HandoffTurnState => ({
  customerMessage: null,
  completed: false,
  ...over,
});

describe("o turno botou alguma coisa na frente do cliente?", () => {
  test("transferência com mensagem ao cliente: sim", () => {
    expect(
      turnDeliveredToCustomer(
        turno(),
        transferiu({
          customerMessage: "Já chamo uma pessoa.",
          completed: true,
        }),
      ),
    ).toBe(true);
  });

  // Uma transferência que morreu no meio deixa a linha composta sem ninguém para entregá-la, e o
  // turno segue com o texto do próprio modelo. Não houve entrega desta.
  test("transferência que não concluiu: não", () => {
    expect(
      turnDeliveredToCustomer(
        turno(),
        transferiu({ customerMessage: "Já chamo uma pessoa." }),
      ),
    ).toBe(false);
  });

  test("imagem na fila de entrega: sim", () => {
    expect(
      turnDeliveredToCustomer(
        turno({ pendingAttachments: [anexo()] }),
        undefined,
      ),
    ).toBe(true);
  });

  // A reserva é tomada ANTES do download, e é justamente a janela em que a fila ainda está vazia e o
  // turno já decidiu mandar. Ler só a fila responderia "nada" no meio do lote.
  test("imagem reservada mas ainda baixando: sim", () => {
    expect(
      turnDeliveredToCustomer(turno({ imagesInFlight: 1 }), undefined),
    ).toBe(true);
  });

  test("documento reservado: sim", () => {
    expect(
      turnDeliveredToCustomer(turno({ documentsInFlight: 1 }), undefined),
    ).toBe(true);
  });

  // NOTE: reagir não é escrever. O turno de fato não botou mensagem nenhuma na thread, então aqui a
  // frase "decidiu não responder" não é falsa.
  test("reação e nada mais: não", () => {
    expect(turnDeliveredToCustomer(turno(), transferiu())).toBe(false);
  });

  // NOTE: o silêncio declarado não é só "a linha de fechamento está vazia": o runtime dropa a fila de
  // anexos junto (`handoffDeclaredSilence`, src/graph/runtime.ts). Um turno que enfileirou uma
  // imagem E declarou silêncio não entrega nada, e ler só a fila responderia que entregou.
  test("silêncio declarado leva a fila junto: não", () => {
    expect(
      turnDeliveredToCustomer(
        turno({ pendingAttachments: [anexo()] }),
        transferiu({
          customerMessage: "",
          completed: true,
          declinedToSpeak: true,
        }),
      ),
    ).toBe(false);
  });

  // E ele responde ANTES do silêncio declarado, porque a ordem aqui é a da irreversibilidade: o
  // silêncio declarado dropa a fila e o texto, que ainda não saíram, e não tem como des-enviar uma
  // mensagem que já está no telefone do cliente.
  test("aviso já entregue e silêncio declarado depois: sim", () => {
    expect(
      turnDeliveredToCustomer(
        turno({ spokeOutsideTheReply: true, pendingAttachments: [anexo()] }),
        transferiu({
          customerMessage: "",
          completed: true,
          declinedToSpeak: true,
        }),
      ),
    ).toBe(true);
  });

  test("turno sem estado nenhum: não", () => {
    expect(turnDeliveredToCustomer(undefined, undefined)).toBe(false);
  });
});

// O PAR DA PERGUNTA ACIMA, feito quando o turno acaba: o que de fato chegou ao cliente. São três
// fontes porque as três formas de alcançar um cliente são contadas em unidades diferentes — texto em
// balões, arquivo pelo laço de entrega, e o aviso de ferramenta lenta em nenhuma das duas, porque ele
// sai direto pelo cliente do Chatwoot.
describe("o que chegou ao cliente, quando o turno acabou", () => {
  const nada = { balloons: null, attachment: false };

  test("nenhuma das três: não", () => {
    expect(turnReachedTheCustomer(nada)).toBe(false);
    expect(
      turnReachedTheCustomer({ ...nada, spokeOutsideTheReply: false }),
    ).toBe(false);
  });

  // Zero balões é uma entrega que ACONTECEU e não rendeu balão nenhum? Não: o contador só deixa de
  // ser nulo quando alguma coisa saiu, então zero é um caso que o runtime não produz. O que importa
  // aqui é que a pergunta seja sobre a AUSÊNCIA do contador, e não sobre ele ser positivo.
  test("o contador de balões é lido pela ausência, não pelo sinal", () => {
    expect(turnReachedTheCustomer({ ...nada, balloons: 0 })).toBe(true);
  });

  test("anexo entregue: sim", () => {
    expect(turnReachedTheCustomer({ ...nada, attachment: true })).toBe(true);
  });

  test("aviso de ferramenta lenta: sim", () => {
    expect(
      turnReachedTheCustomer({ ...nada, spokeOutsideTheReply: true }),
    ).toBe(true);
  });
});

// O QUE LIQUIDA UMA MENSAGEM ANTIGA COMO RESPONDIDA, que é mais estreito que a pergunta acima: o aviso
// de ferramenta lenta chegou ao cliente e não respondeu nada. E um envio recusado cuja releitura
// falhou pode ter chegado, então ele não é nem resposta nem silêncio.
describe("se uma resposta chegou ao cliente", () => {
  const nada = { balloons: null, attachment: false, sendUnconfirmed: false };

  test.each([
    ["nada saiu", nada, null],
    [
      "só o aviso de ferramenta lenta",
      { ...nada, spokeOutsideTheReply: true },
      null,
    ],
    ["um balão", { ...nada, balloons: 1 }, "delivered"],
    ["um anexo da fila", { ...nada, attachment: true }, "delivered"],
    [
      "um arquivo que a ferramenta entregou",
      { ...nada, answeredOutsideTheReply: true },
      "delivered",
    ],
    [
      "um envio sem confirmação",
      { ...nada, sendUnconfirmed: true },
      "unconfirmed",
    ],
    [
      "um envio sem confirmação e um anexo entregue",
      { ...nada, sendUnconfirmed: true, attachment: true },
      "delivered",
    ],
  ] as const)("%s", (_label, sent, expected) => {
    expect(answerDeliveryOf(sent)).toBe(expected);
  });
});
