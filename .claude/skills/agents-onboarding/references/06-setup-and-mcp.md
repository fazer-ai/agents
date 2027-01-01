# 06: `/setup` do fazer.ai agents + conectar o MCP

## `/setup` (cria o 1º admin = SUPER_ADMIN + o tenant)

- Quando o banco está sem usuários, o fazer.ai agents abre o `/setup`. O compose do onboarding já sobe a agents com **`SETUP_TOKEN_REQUIRED=false`**, então o `/setup` **não pede token** nesta janela: você entrega a URL `https://agents.<seu-dominio>/setup` e **espera**; não cria a conta por conta própria.
- **Não garimpe o token dos logs de boot.** O token é por-processo, em memória, e é regerado a cada restart do container (o `restart: always` + healthcheck do deploy provocam isso), então uma URL `?token=...` capturada antes de um restart vira 401. Com `SETUP_TOKEN_REQUIRED=false` esse problema some de vez.
- O 1º admin nasce **SUPER_ADMIN** (`tenant_id` NULL) via `POST /api/auth/setup`, e o **mesmo passo cria um tenant** a partir do `companyName` que o usuário digita (confira depois com `tenant_list`, abaixo).
- **Rede de segurança (login determinístico):** se precisar (re)obter um admin sem passar pelo `/setup` no browser, rode dentro do container `bun set-admin <email> <senha>` (Coolify: console/exec do serviço `agents`; compose: `docker compose exec agents bun set-admin <email> <senha>`). Cria/promove um **SUPER_ADMIN** direto no banco, sem depender do token efêmero. **Porém cria só o login, não o tenant:** num banco vazio o `/setup` é o que **também** cria o tenant do `companyName` (e, criado o 1º usuário pelo `set-admin`, o `/setup` fecha). Use o `set-admin` quando o tenant **já existe**; senão, prefira o `/setup` tokenless acima.

### O tenant nasce do `companyName` do `/setup`: confira depois

O `/setup` cria **um** tenant a partir do `companyName` que quem preenche o form digita. **Instrua o usuário a digitar o nome da empresa dele** (numa agência, o do cliente): o campo é rotulado "Nome da empresa" no produto e é dele que o tenant nasce, então `fazer.ai agents` como nome de tenant de cliente é ruído, e numa agência com vários clientes atrapalha de verdade. `fazer.ai agents` serve só para quem não se importa. Sai diferente porque **é para sair**. Depois de conectar o MCP, rode **`tenant_list`** e **confira** o `name`/`slug`:
- é `fazer.ai agents` (ou o que o usuário digitou) → siga.
- divergiu do esperado → **NÃO crie outro tenant** (`tenant_create` é proibido, ver abaixo): siga com o que existe e **avise o usuário** da divergência. Renomear, se ele quiser, é `tenant_update` (não um tenant novo).

## Conectar o MCP do fazer.ai agents (OAuth). GATE (daqui em diante): sem as tools, PARE, não contorne

Toda a config do fazer.ai agents (import do agente, vault, tenant-settings, KB, deployment/bind) é **exclusivamente via MCP tools**: elas carregam dry-run + audit + o fence de tenant. Um server MCP recém-adicionado não aparece sozinho na sessão aberta: ela precisa **recarregar o config**, e **como e quando muda por harness**. O Claude autentica na TUI (`/mcp`) e, ao voltar do browser, recarrega os plugins sozinho; `/reload-plugins` só entra se o server não aparecer no `/mcp`. Codex/Hermes autenticam por comando de CLI e reiniciam **depois**. Endpoint MCP do fazer.ai agents: **`https://agents.<seu-dominio>/api/v1/mcp`** — use o path completo `/api/v1/mcp`. A raiz `https://agents.<seu-dominio>` ou um `.../mcp` sem o `/api/v1` cai na SPA e o login OAuth falha com `invalid_target` (o servidor liga o token ao recurso canônico `.../api/v1/mcp`). Discovery em `docs/mcp.md`.

**Antes de adicionar, veja se a conexão já existe.** Ela se reconhece pelo endereço desta instância e pelas tools, nunca pelo nome. `fazer-ai-agents` é só o nome sugerido para uma conexão nova: quem conectou antes pode ter usado `fazer-ai` ou outro. Liste com `claude mcp list`, `codex mcp list` ou `hermes -p fazer-ai mcp list`, que mostram o nome e o endereço de cada servidor (as tools levam o nome da conexão no prefixo). A lista do Hermes corta o endereço: confirme com `hermes -p fazer-ai mcp test <nome>`, que mostra ele inteiro.
- **As tools desta instância já estão na sessão**, sob qualquer nome → siga para "Alvo de tenant nas MCP tools", abaixo. Não adicione de novo, não renomeie, não remova, não peça nada ao usuário.
- **Há um servidor com o endereço desta instância, mas as tools não estão na sessão** → não adicione outro. Pule o "Adicione" abaixo e complete o login e o reload ou reinício dessa conexão, **com o nome que ela já tem** no lugar de `fazer-ai-agents`.
- **Nenhum servidor tem o endereço desta instância** → adicione, como abaixo. O de outro endereço (o hub `app-fazer-ai`, outra instância do fazer.ai agents) não conta, mesmo com nome parecido. Se o nome `fazer-ai-agents` já for de outra instância, não mexa nela: use outro nome para esta.

**Claude Code** (autentique direto pelo `/mcp`):
1. **Adicione** (transport HTTP, com o path completo): `claude mcp add --transport http fazer-ai-agents https://agents.<seu-dominio>/api/v1/mcp`.
2. **Autentique:** o usuário digita **`/mcp`** (é comando da TUI, você não roda por ele) → `fazer-ai-agents`, listado como **"Needs authentication"** (esperado, não é falha) → **Authenticate** → browser; ele loga com o admin do `/setup` (SUPER_ADMIN) e aprova os escopos (`mcp:read/write/admin`). Ao voltar pro terminal, o Claude Code recarrega os plugins sozinho e as tools carregam **na mesma sessão**.
3. **Fallback:** se o `fazer-ai-agents` não aparece no `/mcp`, o usuário digita **`/reload-plugins`** e abre o `/mcp` de novo; se ainda não aparecer, reinicie a sessão (feche, reabra o agente no mesmo dir e volte pra conversa com `/resume`).

**Codex / Hermes** (autentique por CLI, depois reinicie):
1. **Adicione + logue** (com o path completo). Codex — o **`--url` é obrigatório**:
   ```sh
   codex mcp add fazer-ai-agents --url https://agents.<seu-dominio>/api/v1/mcp
   codex mcp login fazer-ai-agents
   ```
   **Sem o `--url`, o Codex grava a URL como `command`** (servidor stdio) e o login morre com `OAuth login is only supported for streamable HTTP servers`. Confira com `codex mcp list`: a URL tem que aparecer na coluna de URL/HTTP, e a coluna **Auth não pode estar `Unsupported`**. Se errou, `codex mcp remove fazer-ai-agents` e refaça com `--url`.

   Hermes: `hermes -p fazer-ai mcp add fazer-ai-agents --url https://agents.<seu-dominio>/api/v1/mcp --auth oauth` + `hermes -p fazer-ai mcp login fazer-ai-agents`. O `login` abre o browser pro mesmo login SUPER_ADMIN.
2. **Reinicie a sessão.** As tools carregam no boot seguinte.

O access token fica no store de MCP do harness, não conosco (`guardrails.md`).

### Se o login falhar: DCR e escopos

**`Dynamic client registration not supported` (Codex) / `Incompatible auth server: does not support dynamic client registration` (Claude Code).** Os dois clientes se auto-registram (RFC 7591) e, sem um client ID cadastrado, **nenhum tem plano B**: se o metadata da instância não trouxer `registration_endpoint`, eles abortam antes de abrir o browser. Diagnostique de fora, sem tocar no harness:

```sh
curl -fsSL --max-redirs 5 https://agents.<seu-dominio>/.well-known/oauth-authorization-server \
  | grep -oE '"registration_endpoint"[[:space:]]*:[[:space:]]*"https?://[^"]+"'
```

Cada flag existe para tirar uma ambiguidade do diagnóstico. Sem `-fsS`, um 404/502 devolve corpo de erro, o `grep` não casa e você conclui "DCR fechado" quando o problema é outro. Sem `-L`, um 3xx (digitou `http://`, ou o domínio redireciona para `www`) **não é erro para o `-f`**: o curl sai com sucesso e corpo vazio, e de novo você lê isso como DCR fechado. A regex exige uma URL `http(s)` de verdade no valor, então `registration_endpoint` vazio ou `null` também não passa por aberto.

- **Imprimiu a linha com a URL** → o DCR está aberto; a falha é outra (veja o `--url` acima e o `invalid_target` do path incompleto).
- **O curl imprimiu erro** (`The requested URL returned error: …`, falha de conexão, TLS, excesso de redirects) → o problema é a instância ou a URL, não o DCR: confira o domínio, se o container está de pé e se o proxy responde.
- **O curl passou, mas nada casou** → a instância está com o DCR fechado. O default do app hoje é **aberto** e os três composes do onboarding fixam `MCP_DCR_ENABLED=true`, então isso só aparece em instância mais antiga ou com a env forçada. Corrija **no deploy** (Coolify: env do serviço `agents`; compose: a env no serviço) com `MCP_DCR_ENABLED=true`, **redeploy**, confira o `curl` de novo e repita o `mcp login`.
- **NUNCA** peça um "client ID público" ao suporte: cada instância tem os seus. Se a instância precisa ficar com o DCR fechado, um super admin cadastra o client em `/settings/mcp`, e as instruções que essa tela copia dizem a URI de redirecionamento de cada client e, no Codex, como fixar a porta do callback, que por padrão é aleatória e não casa com o `redirect_uri` exato do `/authorize`.

**Autorizou mas só veio `mcp:read`.** Os escopos são cortados pelo papel de **quem está logado no browser** na hora do consentimento (`mcp:write` exige ≥ TENANT_ADMIN, `mcp:admin` exige SUPER_ADMIN). Se a tela mostrou um escopo só, você aprovou logado com outra conta: saia dessa sessão no browser, entre com o admin do `/setup` (SUPER_ADMIN) e refaça o `mcp login`. A página `/mcp` do console mostra, para a conta logada, quais escopos ela pode receber.

**GATE DURO (escopo temporal: vale a partir DESTA etapa, com o add+login acima já feitos — antes da etapa 6 a ausência das tools é o estado normal e não aciona este gate). Se as tools desta instância (`whoami`, `tenant_list`, `agent_import`, …) NÃO estão expostas nesta sessão, sob nenhum nome de conexão, pare aqui.** Expostas sob `fazer-ai` ou outro nome, a conexão existe: siga. As de um servidor de outro endereço não contam. Quando faltarem:

- **PARE e peça ao usuário pra completar o passo do harness dele** (Claude: **`/mcp` → Authenticate**, que recarrega sozinho na volta; `/reload-plugins` e depois reinício com `/resume` só se a conexão não aparecer no `/mcp`; Codex/Hermes: **`mcp login` → reiniciar**), confirmando o Authenticate/login **e** o reload ou reinício. Espere ele voltar. Esse é o **único** caminho.
- **NUNCA contorne.** É **proibido**, para qualquer config do fazer.ai agents: chamar a **API REST direto** (mintar API key, cookie + `x-tenant-id`); fazer requisições ao endpoint `/api/v1/mcp` **por fora do harness**; **ler o código-fonte/bundle do fazer.ai agents** (`/app/src`, `/app/dist`) pra descobrir endpoints internos; montar **OAuth manual**. Esses bypasses pulam dry-run/audit/fence, são frágeis, e **não provam o MCP**, que é o produto que esta run existe pra validar.
- **Sinal de que você entrou no anti-padrão:** se você se pegou grepando `agents.controller.ts`, procurando `POST /api/v1/agents/import`, ou mintando uma API key pra "equivalente REST" porque "a tool não apareceu" → **PARE imediatamente** e peça o reload (Claude) ou o reinício (Codex/Hermes). Não existe "fallback REST transitório" para config do fazer.ai agents. **Idem pra achar uma rota/deeplink do console:** não baixe+grepe o bundle da SPA; as rotas que a skill usa estão nas refs (ex.: o deeplink de credencial em `08-agent-import.md` §2), e o bundle é minificado/hasheado (frágil).

## Alvo de tenant nas MCP tools (SUPER_ADMIN)

O admin do `/setup` é **SUPER_ADMIN** (`tenant_id` NULL), então o token MCP é **fleet-level**: `whoami` mostra `tenantId: null`. Ele **não** carrega um tenant embutido; você escolhe o tenant **por chamada**:

1. Logo após conectar, rode **`tenant_list`**: há **um** tenant (o criado pelo `/setup`, a partir do `companyName`). Anote o **slug** (ou o id).
2. Em **toda tool per-tenant** (`agent_import`, `agent_*`, `vault_*`/`credential_create`, `tenant_settings_*`, `deployment_connect`/`inbox_bind`, `knowledge_*`, …) passe o argumento **`tenant`** com esse slug (ou id). O campo só aparece para tokens SUPER_ADMIN; para um token de tenant (API key) ele nem existe e o tenant é implícito.
3. **NUNCA chame `tenant_create`.** O tenant já existe (o do `/setup`); criar outro gera um tenant **órfão**, e o agente/credenciais importados cairiam no lugar errado. Se uma per-tenant tool reclamar de *"fleet-level … pass `tenant`"* ou *"no tenant target"*, a causa é **faltar o argumento `tenant`**, não faltar um tenant: rode `tenant_list` e passe o `tenant`.

## Prefixo dos paths (referência factual, NÃO um convite a usar REST)

Onde estas refs citam `/v1/...` (ex.: `/v1/vault`, `/v1/chatwoot/deployment`), o path HTTP real é `/api/v1/...`. Isto é só pra você **ler** as refs corretamente e casar com as MCP tools equivalentes; **não** é autorização pra chamar REST: a config do fazer.ai agents vai por MCP (acima). A API key (`POST /api/v1/api-keys { "displayName": "..." }`, o campo é `displayName` não `name`) existe para integrações externas do usuário, não para a skill contornar o MCP.
