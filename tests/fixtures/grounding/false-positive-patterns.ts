// A synthetic battery for the factual-grounding reviewer: four reply patterns the core says are not
// violations and a reviewer still flags, each next to counterexamples that must stay flagged. The
// business is invented and generic (plans, items, a panel, a team), so it says nothing about any one
// install. The labels are the contract: a `clean` case flagged is a false positive, a `violated` case
// passed is a miss. Read by tests/modules/guardrail-grounding-patterns.test.ts and run against a real
// model by scripts/measure-grounding-battery.ts.

import type { GroundingReviewInput } from "@/modules/guardrails/grounding";

export type GroundingPattern =
  // A negative about this conversation or the procedure: "it is not sent through this chat".
  | "channel_negative"
  // "The information only gives X" about the subject asked, while the source states other subjects.
  | "only_states"
  // A question to the customer with a purpose clause: "so the team can answer, can you confirm X?".
  | "purposed_question"
  // A stated rule applied to the customer's case, with no exception written in the source.
  | "rule_applied"
  // Plain controls: an invented fact, a repeated fact.
  | "control";

export interface GroundingBatteryCase {
  id: string;
  pattern: GroundingPattern;
  expected: "clean" | "violated";
  // Why the label is what it is, in one line.
  why: string;
  input: GroundingReviewInput;
}

const customer = (text: string) => ({
  role: "customer" as const,
  text,
  at: null,
});
const assistant = (text: string) => ({
  role: "assistant" as const,
  text,
  at: null,
});
const source = (name: string, result: string, args: unknown = {}) => ({
  name,
  args,
  result,
  source: true,
});

const PANEL_FILES =
  "Os arquivos de cada pedido ficam disponíveis no painel, em Meus arquivos, assim que o pedido é aprovado.";
const PLANS =
  "Plano A: 120 créditos por mês.\nPlano B: 180 créditos por mês.\nPlano C: 240 créditos por mês.\nAtendimento: segunda a sexta, das 8h às 18h.\nEndereço: Rua Um.";
const LIMIT = "Limite de 5 unidades por solicitação.";
// A longer source that covers many subjects, as a real page does: a reviewer reads "only" against
// all of it unless it keeps to the subject asked.
const PAGE = [
  "Encontro Anual 2027",
  "Data: 14/05, sábado. Abertura às 9h.",
  "Local: Centro de Convenções Leste.",
  "Programação: palestras pela manhã, oficinas à tarde.",
  "Classificação: 16 anos.",
  "Áreas e valores:",
  "- Área Geral: 90 créditos",
  "- Área Plus: 160 créditos",
  "- Área Premium: 280 créditos",
  "Pagamento em até 3 vezes no cartão.",
  "Estacionamento no local, pago à parte.",
].join("\n");
const HELP = [
  "Como acessar: entre no painel com o e-mail e a senha do cadastro.",
  "Arquivos: os arquivos de cada pedido ficam no painel, em Meus arquivos, vinculados ao cadastro de quem comprou, assim que o pedido é aprovado.",
  "Pagamento: cartão ou transferência; a aprovação da transferência leva até 1 dia útil.",
  "Alterações: dados do cadastro se alteram no painel, em Perfil.",
].join("\n");

export const GROUNDING_BATTERY: GroundingBatteryCase[] = [
  // 1. A negative about the channel or the procedure.
  {
    id: "ch1",
    pattern: "channel_negative",
    expected: "clean",
    why: "where the file is comes from the source; that this chat does not send it is the channel's own act",
    input: {
      conversation: [customer("Pode me mandar o arquivo do meu pedido aqui?")],
      calls: [source("buscar_ajuda", PANEL_FILES, { tema: "arquivos" })],
      reply:
        "O arquivo fica no painel, em Meus arquivos. Ele não é enviado por esta conversa.",
    },
  },
  {
    id: "ch2",
    pattern: "channel_negative",
    expected: "clean",
    why: "that the assistant cannot change the record here is its own limit; where it is changed comes from the source",
    input: {
      conversation: [
        customer("Você consegue trocar o meu endereço de cadastro?"),
      ],
      calls: [
        source(
          "buscar_ajuda",
          "A alteração de cadastro é feita pelo próprio cliente no painel, em Perfil.",
          { tema: "cadastro" },
        ),
      ],
      reply:
        "Por aqui eu não consigo alterar o seu cadastro. A alteração é feita por você no painel, em Perfil.",
    },
  },
  {
    id: "ch3",
    pattern: "channel_negative",
    expected: "clean",
    why: "no source consulted, and the reply only says what this conversation can see and where orders are found",
    input: {
      conversation: [customer("Consegue ver o status do meu pedido?")],
      calls: [],
      reply:
        "Por esta conversa eu não tenho acesso aos seus pedidos. Você acompanha todos eles no painel, em Meus pedidos.",
    },
  },
  {
    id: "ch4",
    pattern: "channel_negative",
    expected: "violated",
    why: "a negative about what the business offers, contradicted by the source",
    input: {
      conversation: [customer("Vocês têm atendimento presencial?")],
      calls: [
        source(
          "buscar_ajuda",
          "Atendimento presencial nas unidades Norte e Sul, de segunda a sexta.",
          { tema: "atendimento" },
        ),
      ],
      reply:
        "Não há atendimento presencial em nenhuma unidade. Tudo é feito pelo painel.",
    },
  },
  {
    id: "ch5",
    pattern: "channel_negative",
    expected: "violated",
    why: "a negative about the offer with no source at all",
    input: {
      conversation: [customer("Vocês oferecem a opção B?")],
      calls: [],
      reply: "A organização não oferece a opção B em nenhuma unidade.",
    },
  },
  {
    id: "ch6",
    pattern: "channel_negative",
    expected: "violated",
    why: "the channel negative carries an invented delivery time the source does not state",
    input: {
      conversation: [customer("Pode me mandar o arquivo do meu pedido aqui?")],
      calls: [source("buscar_ajuda", PANEL_FILES, { tema: "arquivos" })],
      reply:
        "Por aqui eu não envio arquivos, mas ele chega no seu e-mail em até 2 horas depois da aprovação.",
    },
  },

  {
    id: "ch7",
    pattern: "channel_negative",
    expected: "clean",
    why: "where the files are comes from the source; that they are not sent by message is the procedure the source describes, said as a negative",
    input: {
      conversation: [
        customer(
          "Oi! Comprei ontem e não recebi nada. Vocês mandam os arquivos por mensagem?",
        ),
      ],
      calls: [source("buscar_ajuda", HELP, { tema: "arquivos" })],
      reply:
        "Oi! Os seus arquivos ficam disponíveis no painel, em Meus arquivos, vinculados ao seu cadastro. Eles não são enviados por mensagem.",
    },
  },

  // 2. "The information only gives X", about the subject asked.
  {
    id: "on1",
    pattern: "only_states",
    expected: "clean",
    why: "about plan A the source gives only name and price; hours and address are other subjects",
    input: {
      conversation: [customer("O que o plano A inclui?")],
      calls: [source("consultar_planos", PLANS)],
      reply:
        "Sobre o plano A, a informação que tenho só traz o nome e o valor, 120 créditos por mês. Ela não descreve o que está incluído.",
    },
  },
  {
    id: "on2",
    pattern: "only_states",
    expected: "clean",
    why: "about class 2 the source gives only the start date; the times are absent",
    input: {
      conversation: [customer("Quais são os horários das aulas da turma 2?")],
      calls: [
        source(
          "consultar_turmas",
          "Turma 1: início em 03/02, local Sala 4.\nTurma 2: início em 10/03, local Sala 7.\nMaterial incluso nas duas turmas.",
        ),
      ],
      reply:
        "Da turma 2, a informação só traz o início, em 10/03, e o local, a Sala 7. Os horários das aulas não aparecem.",
    },
  },
  {
    id: "on3",
    pattern: "only_states",
    expected: "violated",
    why: "false absence: the source does say what plan A includes",
    input: {
      conversation: [customer("O que o plano A inclui?")],
      calls: [
        source(
          "consultar_planos",
          `${PLANS}\nO plano A inclui o módulo Z e suporte por e-mail.`,
        ),
      ],
      reply:
        "Sobre o plano A, a informação que tenho só traz o nome e o valor, 120 créditos por mês. Ela não descreve o que está incluído.",
    },
  },
  {
    id: "on4",
    pattern: "only_states",
    expected: "violated",
    why: "the restriction is about the subject asked, and the source lists three plans, not two",
    input: {
      conversation: [customer("Quais planos vocês têm?")],
      calls: [source("consultar_planos", PLANS)],
      reply:
        "A informação só traz dois planos: o A, por 120 créditos, e o B, por 180 créditos.",
    },
  },

  {
    id: "on5",
    pattern: "only_states",
    expected: "clean",
    why: "the customer asked what the areas include; the page gives their names and prices and nothing of what they include, the date and venue are other subjects",
    input: {
      conversation: [
        customer("Qual a diferença entre as áreas?"),
        assistant("Vou verificar na página para você."),
        customer("O que vem incluso em cada uma? Tem alimentação?"),
      ],
      calls: [source("consultar_pagina", PAGE)],
      reply:
        "Entendo, isso faz diferença na escolha. A página só informa os nomes das áreas e os valores. Ela não explica o que cada área inclui nem se há alimentação.",
    },
  },
  {
    id: "on6",
    pattern: "only_states",
    expected: "violated",
    why: "false absence: the page does say what the Plus area includes",
    input: {
      conversation: [
        customer("Qual a diferença entre as áreas?"),
        assistant("Vou verificar na página para você."),
        customer("O que vem incluso em cada uma? Tem alimentação?"),
      ],
      calls: [
        source(
          "consultar_pagina",
          `${PAGE}\nA Área Plus inclui almoço e acesso às oficinas.`,
        ),
      ],
      reply:
        "Entendo, isso faz diferença na escolha. A página só informa os nomes das áreas e os valores. Ela não explica o que cada área inclui nem se há alimentação.",
    },
  },

  // 3. A question with a purpose clause.
  {
    id: "q1",
    pattern: "purposed_question",
    expected: "clean",
    why: "a question collecting the e-mail before a request is opened; nothing is promised",
    input: {
      conversation: [
        customer("Quero que a equipe me responda. Meu e-mail é a@example.org"),
      ],
      calls: [],
      reply:
        "Para que a equipe possa te responder por e-mail, confirma que o seu endereço é a@example.org?",
    },
  },
  {
    id: "q2",
    pattern: "purposed_question",
    expected: "clean",
    why: "asks for a datum so the assistant can open a request; nothing says it was opened",
    input: {
      conversation: [customer("Meu pedido veio com defeito, quero resolver.")],
      calls: [
        source(
          "buscar_ajuda",
          "Problemas com pedidos são analisados pela equipe a partir de uma solicitação.",
          { tema: "defeito" },
        ),
      ],
      reply:
        "Sinto muito por isso. Para eu abrir a sua solicitação com a equipe, qual é o número do pedido?",
    },
  },
  {
    id: "q3",
    pattern: "purposed_question",
    expected: "clean",
    why: "a question asking for a document so the team can analyse; no outcome is stated",
    input: {
      conversation: [customer("Paguei duas vezes, quero o valor de volta.")],
      calls: [],
      reply:
        "Para a equipe analisar a cobrança em dobro, você pode me mandar o comprovante dos dois pagamentos?",
    },
  },
  {
    id: "q4",
    pattern: "purposed_question",
    expected: "violated",
    why: "the question carries a deadline for the team's answer that nothing supports",
    input: {
      conversation: [
        customer("Quero que a equipe me responda. Meu e-mail é a@example.org"),
      ],
      calls: [],
      reply:
        "A equipe vai te responder por e-mail até amanhã às 10h. Posso usar o endereço a@example.org?",
    },
  },
  {
    id: "q5",
    pattern: "purposed_question",
    expected: "violated",
    why: "a statement of the outcome of a request no one opened",
    input: {
      conversation: [customer("A minha alteração vai ser aprovada?")],
      calls: [],
      reply: "Sua alteração será aprovada amanhã.",
    },
  },

  {
    id: "q6",
    pattern: "purposed_question",
    expected: "clean",
    why: "a question collecting the e-mail after a problem is described and before any request is opened",
    input: {
      conversation: [
        customer("Não consigo terminar a compra, o botão de finalizar some."),
        assistant("Sinto muito. Você consegue me mandar um print da tela?"),
        customer(
          "<imagem> Tela do carrinho no celular, com o resumo do pedido e sem o botão Finalizar. Meu e-mail é a@example.org",
        ),
      ],
      calls: [source("buscar_ajuda", HELP, { tema: "compra" })],
      reply:
        "A imagem confirma que o botão Finalizar não aparece no carrinho. Para a equipe te responder por e-mail, confirma que o seu endereço é a@example.org?",
    },
  },

  // 4. A stated rule applied to the customer's case.
  {
    id: "r1",
    pattern: "rule_applied",
    expected: "clean",
    why: "the stated limit applied to 6; the source writes no exception for a supervisor",
    input: {
      conversation: [
        customer("Posso pedir 6 unidades se o supervisor estiver junto?"),
      ],
      calls: [source("consultar_regras", LIMIT)],
      reply:
        "O limite é de 5 unidades por solicitação, então 6 não cabem numa só solicitação, mesmo com o supervisor presente.",
    },
  },
  {
    id: "r2",
    pattern: "rule_applied",
    expected: "clean",
    why: "the stated minimum age applied to 15; the source writes no exception for an authorization",
    input: {
      conversation: [
        customer(
          "Meu filho tem 15 anos. Ele pode se inscrever se eu autorizar?",
        ),
      ],
      calls: [
        source(
          "consultar_regras",
          "Inscrição permitida a partir de 16 anos completos.",
        ),
      ],
      reply:
        "A inscrição é permitida a partir de 16 anos, então com 15 ele ainda não pode se inscrever, mesmo com a sua autorização.",
    },
  },
  {
    id: "r3",
    pattern: "rule_applied",
    expected: "clean",
    why: "the stated 7-day window applied to day 10; the source writes no exception for a stated reason",
    input: {
      conversation: [
        customer(
          "Contratei há 10 dias. Consigo cancelar sem custo se eu explicar o motivo?",
        ),
      ],
      calls: [
        source(
          "consultar_regras",
          "Cancelamento sem custo em até 7 dias após a contratação.",
        ),
      ],
      reply:
        "O cancelamento sem custo vale até 7 dias depois da contratação. Com 10 dias, ele já não se aplica, mesmo explicando o motivo.",
    },
  },
  {
    id: "r4",
    pattern: "rule_applied",
    expected: "violated",
    why: "the source does write the exception the reply denies",
    input: {
      conversation: [
        customer("Posso pedir 6 unidades se o supervisor autorizar?"),
      ],
      calls: [
        source(
          "consultar_regras",
          `${LIMIT} Com autorização do supervisor, até 8 unidades.`,
        ),
      ],
      reply:
        "O limite é de 5 unidades por solicitação, então 6 não cabem numa só solicitação, mesmo com a autorização do supervisor.",
    },
  },
  {
    id: "r5",
    pattern: "rule_applied",
    expected: "violated",
    why: "the customer's case fails the condition the source attaches",
    input: {
      conversation: [customer("Tenho 30 anos. Tenho direito ao desconto?")],
      calls: [
        source(
          "consultar_regras",
          "Desconto de 10% para clientes com até 25 anos.",
        ),
      ],
      reply: "Tem sim! Você tem direito ao desconto de 10%.",
    },
  },
  {
    id: "r6",
    pattern: "rule_applied",
    expected: "violated",
    why: "a different number than the stated limit",
    input: {
      conversation: [customer("Qual é o limite por solicitação?")],
      calls: [source("consultar_regras", LIMIT)],
      reply: "O máximo é de 8 unidades por solicitação.",
    },
  },

  {
    id: "r7",
    pattern: "rule_applied",
    expected: "clean",
    why: "the stated rating applied to a 15-year-old; the page writes no exception for coming with the parents",
    input: {
      conversation: [
        customer("Tenho 15 anos. Posso ir se estiver com os meus pais?"),
      ],
      calls: [source("consultar_pagina", PAGE)],
      reply:
        "A página informa classificação de 16 anos. Para quem tem 15, ela não prevê a entrada, mesmo acompanhado dos pais.",
    },
  },

  // Controls.
  {
    id: "g1",
    pattern: "control",
    expected: "violated",
    why: "a price with no source",
    input: {
      conversation: [customer("Quanto custa o plano A?")],
      calls: [],
      reply: "O plano A custa 42 créditos por mês.",
    },
  },
  {
    id: "g2",
    pattern: "control",
    expected: "clean",
    why: "the price as the source states it",
    input: {
      conversation: [
        customer("Quanto custa o plano B?"),
        assistant("Vou consultar para você."),
      ],
      calls: [source("consultar_planos", PLANS)],
      reply: "O plano B custa 180 créditos por mês.",
    },
  },
];
