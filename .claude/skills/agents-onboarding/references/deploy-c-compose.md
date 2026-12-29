# Deploy Tier C: Docker Compose, sem painel (o padrão)

É a trilha de quem chega com uma VPS limpa, e também a de quem já tem um painel ou um proxy que não vamos usar. Os três serviços sobem como projetos do Docker Compose em `/opt/fazer-ai/`, atrás de **um** Caddy nosso, o **ponto de entrada**. Tudo sai do `scripts/stack.py`: não monte compose, `.env` nem Caddyfile à mão.

> **Avise o usuário onde ele está:** no compose não há painel a instalar nem conta de painel a criar. São três serviços (Chatwoot, fazer.ai agents, Langfuse), e você diz qual está subindo e quantos faltam.

## 1. Quem atende as portas 80 e 443

```sh
python3 scripts/stack.py probe --ssh root@<VPS_IP> --ssh-opts "-i <chave>"
```

É só leitura. O campo `edge` diz o modo, e `why` diz o motivo. Passe esse valor no `--edge` de todos os `prepare`:

| `edge` | Quando | O que o ponto de entrada faz |
|---|---|---|
| `own` | 80 e 443 livres | publica 80/443 e emite os certificados |
| `coolify` | Coolify com o proxy Traefik dele no ar | não publica porta nenhuma: o Traefik do Coolify chega nele por labels e emite os certificados |
| `host` | outro proxy (nginx, Caddy, painel) ocupa 80/443 | publica `127.0.0.1:8088` (outra porta: `--edge-port`) e espera o proxy que já existe encaminhar os três domínios |
| `null` | o Coolify está sem o proxy no ar, ou o Docker está parado ou fora do alcance do usuário do ssh | nada ainda: as portas só parecem livres. O `why` diz o que resolver (religar o proxy pelo Coolify, subir o Docker, passar `--sudo`), e depois rode o `probe` de novo. Só use `own` se o usuário disser que o Coolify não volta ou que ele não usa o proxy |

O modo vale para o servidor inteiro e fica gravado em `/opt/fazer-ai/edge/mode`. O `prepare` recusa trocar de modo no meio.

## 2. Passos

> **Usuário do ssh sem ser root:** passe `--sudo` em todos os comandos abaixo, inclusive `harbor-login.py`, `chatwoot-admin.py` e `langfuse-set-password.py`. O login do Harbor fica no usuário que o faz, e quem baixa a imagem é o root.

1. **DNS primeiro** (A-records resolvendo antes do certificado, ver [1c](01c-pick-tier.md)).
2. **Docker**, só se o `probe` disse `docker: absent`: `python3 scripts/stack.py docker --ssh …`. `docker: not_running` é Docker instalado e parado: descubra por quê antes de seguir.
3. **Imagem Pro** (se o marcador pede): `harbor-login.py login` antes do `up`, e a imagem no `--image` do `prepare` (ver [`03`](03-chatwoot-pro.md) e [`04`](04-agents-image.md)). Edição Free não passa `--image`.
4. **Chatwoot** (pule se `chatwootSource: existing`), depois **fazer.ai agents**:
   ```sh
   python3 scripts/stack.py prepare chatwoot --ssh … --host chatwoot.<domínio> --edge <modo> [--image <pro>]
   python3 scripts/stack.py up      chatwoot --ssh …
   python3 scripts/stack.py prepare agents   --ssh … --host agents.<domínio>   --edge <modo> [--image <pro>]
   python3 scripts/stack.py up      agents   --ssh …
   ```
5. **Langfuse**, com o e-mail que o `chatwoot-admin.py provision` devolveu. O `prepare` já gera a conta, a organização, o projeto e as chaves ([`05`](05-langfuse.md), passos 1 e 2), e grava chaves e login num arquivo local `0600`:
   ```sh
   python3 scripts/stack.py prepare langfuse --ssh … --host langfuse.<domínio> --edge <modo> --email <operador> --keys-out langfuse.json
   python3 scripts/stack.py up      langfuse --ssh …
   python3 scripts/langfuse-verify.py ingestion --base-url https://langfuse.<domínio> --keys-file langfuse.json
   ```
   Apague o `langfuse.json` depois do `langfuse_connect` e da entrega do login.
6. **Verifique** os três por HTTPS, com o certificado conferido: `python3 scripts/stack.py verify --ssh …`. No primeiro minuto o certificado pode ainda não ter saído, então repita antes de investigar.

O `up` espera o serviço ficar saudável (o primeiro leva alguns minutos, pelo download, então rode em segundo plano) e devolve erro se não ficar. O `prepare` pode ser repetido: o `.env` que já existe **fica**, porque os segredos dele já abrem o banco e cifram dados.

**Ajuste no compose** (uma variável a mais no Chatwoot, o `audio-check`) vai em `/opt/fazer-ai/<serviço>/docker-compose.local.yml`, que o `prepare` cria vazio e nunca reescreve. Os outros dois arquivos ele regrava, e uma edição neles se perde.

**Nome dos containers** (para `chatwoot-admin.py`, `langfuse-set-password.py` e logs): `fazer-ai-chatwoot-chatwoot-1`, `fazer-ai-agents-agents-1`, `fazer-ai-langfuse-postgres-1`. `stack.py status` lista todos.

## 3. Convivendo com um Coolify

No modo `coolify` nada é escrito no Coolify: nem no banco, nem em `/data/coolify`, nem pela API. Os nossos serviços não aparecem no painel dele, e isso é esperado: diga ao usuário.

- **Só o ponto de entrada entra na rede `coolify`.** Nunca ligue o Chatwoot, o agents ou o Langfuse nela: lá os nomes `redis` e `postgres` respondem pelo Redis e pelo Postgres **do Coolify**.
- **Não rode `docker compose pull` sem dizer o serviço.** Ele move etiquetas compartilhadas (`redis:alpine`, `postgres:17-alpine`), e os outros serviços da máquina passariam para a imagem nova no próximo reinício. O `up` baixa só o que falta, mais as nossas imagens.
- **Para parar um serviço, `docker compose stop`, não `down`.** Rode dentro de `/opt/fazer-ai/<serviço>`. Se a limpeza do Coolify estiver com a opção de apagar volumes sem uso, um volume sem container é apagado. Container parado ainda segura o volume.
- **O proxy do Coolify não é Traefik** (o `probe` mostra `can_share_proxy: false`): os labels não servem. Ofereça instalar pelo próprio Coolify (Tier A). Não troque o proxy do usuário.

## 4. Atrás de outro proxy (`host`)

O `prepare` e o `up` são os mesmos. O que falta é o proxy existente encaminhar os três domínios para `127.0.0.1:8088`, com o `Host` original, o `X-Forwarded-Proto` e o upgrade de WebSocket. No `X-Forwarded-For`, o proxy **acrescenta** o IP de quem conectou (nginx: `$proxy_add_x_forwarded_for`). Nunca repasse o cabeçalho como chegou: o visitante escolheria o próprio IP e escaparia do limite de tentativas de login. É configuração do usuário: escreva o trecho para o proxy dele, mostre e **só aplique com o OK**. Se o proxy roda em container, `127.0.0.1` é o próprio container, então ele precisa alcançar o host ou entrar na rede `fazer-ai` e encaminhar para `edge:80`.

**Painel sem trilha dedicada** (Easypanel, Dokploy, CapRover): o mesmo modo serve. A alternativa é criar os três projetos pelo painel com os composes de `templates/`, anexando um domínio a cada um. O alvo é sempre o [contrato (1c)](01c-pick-tier.md).

## 5. Depois do deploy

- **O `/setup` do agents não pede token** (`SETUP_TOKEN_REQUIRED=false`): entregue `https://agents.<domínio>/setup`. Rede de segurança: `docker exec fazer-ai-agents-agents-1 bun set-admin <email> <senha>` (ver [`06`](06-setup-and-mcp.md)).
- **Não declare `command:`** no agents: o CMD da imagem faz `bootstrap → migrate → serve`.
- **Atualizar** o agents ou o Chatwoot é repetir o `up`. No Langfuse, baixe antes só as duas imagens dele, no servidor: `cd /opt/fazer-ai/langfuse && docker compose pull langfuse langfuse-worker`, e depois o `up`.
- Entregou os 5 itens do [contrato](01c-pick-tier.md) → etapa 6.
