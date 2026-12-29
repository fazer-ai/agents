# 01c: Selecionar o tier de deploy + o contrato

Depois do inventário brownfield (1b) você sabe **o que já existe** na VPS. Agora escolha **a trilha de
deploy** (qual orquestrador sobe Chatwoot + fazer.ai agents + Langfuse com TLS) e siga só ela. As etapas 6 a 10 (a
**espinha**: `/setup` → MCP → import → bind → E2E) são **idênticas em qualquer tier**: elas
consomem o *resultado* do deploy, não se importam com *como* ele foi feito.

## Qual tier

O probe do 1b já revela o orquestrador instalado (fingerprint por imagem), e o `scripts/stack.py probe` diz se dá para conviver com ele. Mapeie, na ordem:

| Sinal na VPS (1b) | Tier | Trilha de deploy |
|---|---|---|
| **VPS sem painel** | **C**, o padrão | [`deploy-c-compose.md`](deploy-c-compose.md) |
| **Coolify já instalado**, saudável, e dá para usar a API dele | **A** | [`02-coolify.md`](02-coolify.md) → `03` → `04` → `05` |
| **Coolify já instalado**, mas quebrado, em versão antiga, sem acesso de admin, ou o usuário não quer mexer nele | **C**, no modo `coolify` | [`deploy-c-compose.md`](deploy-c-compose.md), seção 3 |
| **Portainer já instalado** | **B** | [`deploy-b-portainer.md`](deploy-b-portainer.md) |
| **Outro painel ou proxy** (Easypanel, Dokploy, CapRover, nginx, …) | **C**, no modo `host` | [`deploy-c-compose.md`](deploy-c-compose.md), seção 4 |

**Não instale painel nenhum numa VPS limpa**: Coolify e Portainer só entram quando já estão lá, ou quando o usuário pede pelo nome. Não ofereça a escolha a quem não perguntou.

**Com um Coolify saudável, a decisão é sua**, e o usuário só precisa saber qual foi: usar o Coolify deixa os serviços no painel que ele já conhece, e conviver não toca em nada dele. Vá de A quando o Coolify já hospeda serviços do usuário e ele consegue entrar como admin. Na dúvida sobre a saúde do Coolify, vá de C: ele não depende da API nem da fila do painel. Nunca atualize, conserte ou desinstale o Coolify para poder usá-lo.

## O contrato de deploy (o que a trilha entrega à espinha)

Qualquer que seja o tier, o segmento de deploy termina quando **entrega exatamente isto**. A espinha
(6-10) não pede mais nada e não olha pra dentro do orquestrador:

1. **Três URLs HTTPS públicas**, com **DNS resolvido + TLS válido** (Let's Encrypt):
   - `agents.<domínio>` → agents (`GET /api/health` = 200).
   - `chatwoot.<domínio>` → Chatwoot (Pro ou OSS).
   - `langfuse.<domínio>` → Langfuse (recomendado; o E2E valida traces).
2. **agents subida com as duas roles de DB** (superuser p/ bootstrap+migrate, runtime **não-superuser**) e o
   env mínimo: `PUBLIC_URL`, `JWT_SECRET`, `ENCRYPTION_KEY`, os dois pares de URL
   (`MIGRATION_DATABASE_URL` = superuser; `DATABASE_URL` + `LANGGRAPH_DATABASE_URL` = runtime),
   `BRANDING_STORAGE_DIR`/`DOCUMENTS_STORAGE_DIR` no volume persistente, **réplica única**. No Tier C o
   `scripts/stack.py prepare` gera os secrets + URLs, no B é o `scripts/gen-onboarding-env.ts`; os composes
   do repo já trazem o resto.
3. **agents acessível + `/setup` alcançável** em `${PUBLIC_URL}/setup` (o onboarding sobe com `SETUP_TOKEN_REQUIRED=false`, então o `/setup` **não pede token**; ver [`06-setup-and-mcp.md`](06-setup-and-mcp.md)).
4. **admin token do Chatwoot** obtível (via Rails runner) pro `deployment_connect`/bind da etapa 9.
5. **Langfuse com MinIO** (a ingestion v3 exige blob storage) + as chaves (public/secret) obtíveis.

Entregou os 5 → vá direto pra **etapa 6** (a mesma pra todos os tiers).

> **Chatwoot existente (`chatwootSource: existing` no marcador):** só **fazer.ai agents + Langfuse** a provisionar: `chatwoot.<domínio>` é a instância que **já está no ar** (não a crie nem lhe mexa; o item 1 e o deploy do Chatwoot da trilha do tier são pulados). O admin token (item 4) vem via **Rails runner** se a instância é on-box/alcançável por SSH; se for **off-box** (Chatwoot Cloud / outro host), o **usuário fornece** um admin API token (Chatwoot → Profile → Access Token). O bind (etapa 9) usa a URL pública + esse token.

## Invariantes (valem em todos os tiers)

- **`pgvector/pgvector:pg17`**, nunca Postgres puro: o schema roda `CREATE EXTENSION vector`.
- **Réplica única** do fazer.ai agents: os workers (scheduler/debounce/outbound) assumem um único líder; não escale o
  serviço `agents` pra >1 (ver o aviso no `templates/docker-compose.prod.yml`).
- **DNS antes do ACME**: o cert só emite com o A-record já resolvendo pro IP da VPS. Crie os A-records
  (etapa 1) e confirme a resolução com o poll `until [ "$(dig +short <sub>.<domínio> @1.1.1.1 | tail -1)" =
  "<VPS_IP>" ]; do sleep 15; done` **antes** de anexar o domínio no painel / subir o Caddy.
- **Quem ocupa 80/443**: se já há um proxy/ingress (Traefik do painel, nginx, um Caddy), nenhum Caddy
  nosso publica essas portas. No Tier C isso é o `--edge` que o `stack.py probe` indicou; no B, o
  `templates/docker-compose.prod.yml` (BYO-proxy) no lugar do `docker-compose.portainer.yml`.
- **Não sobrescreva `command:`** no serviço do fazer.ai agents: o CMD da imagem faz `bootstrap → migrate deploy →
  serve`. Um `command:` próprio quebra o boot.
- **agents → Chatwoot pela URL pública**: o `deployment_connect` funciona contra a URL **pública** do Chatwoot,
  sem gambiarra de rede interna (detalhe na gotcha de [`deploy-b-portainer.md`](deploy-b-portainer.md)).
- **Chatwoot e agents na mesma rede privada, com os endereços públicos atrás de um bloqueio** (Cloudflare Access, VPN): declare o Chatwoot em `SSRF_INTERNAL_TARGETS` (env do agents, `host:porta`) e passe no `deployment_connect` a `base_url` privada do Chatwoot, `webhook_base_url` com o endereço privado do agents e `public_url` com o endereço que as pessoas abrem. No Chatwoot, `SAFE_FETCH_ALLOW_PRIVATE_NETWORK=true`. Detalhe em `docs/deploy.md`, "Chatwoot on a private network".
