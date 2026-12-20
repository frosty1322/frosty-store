# FROST STORE

Loja gamer em desenvolvimento. O site mantém a interface atual; o backend usa Node.js, Express e PostgreSQL no Neon para catálogo, contas, estoque digital, pedidos, pontos, cupons e eventos de pagamento. O checkout continua restrito ao Sandbox da AbacatePay até concluir os testes e a revisão por um responsável adulto.

## Executar localmente

1. Use Node.js 22 ou superior.
2. Execute `npm install`.
3. Copie `.env.example` para `.env`.
4. Configure `DATABASE_URL` com a connection string PostgreSQL do Neon. Não compartilhe esse valor nem o coloque no GitHub ou no HTML.
5. Configure o token administrativo e as variáveis do Sandbox AbacatePay.
6. Execute `npm run check` e depois `npm start`.

O backend aplica `migrations/001_postgres_schema.sql` ao iniciar, protegido por um advisory lock do PostgreSQL. Também é possível executar `npm run db:migrate:postgres` manualmente. A base nova começa vazia: não há cópia automática dos dados SQLite antigos.

## Dados e funcionalidades

- Catálogo, produtos, imagens, estoque e inventário digital no PostgreSQL.
- Cadastro e login com senha derivada por scrypt e sessão em cookie HttpOnly/Secure/SameSite.
- Pedidos, histórico de compras e Frost Points; os pontos são creditados uma única vez após confirmação de pagamento.
- Cupons percentuais com limite de usos, validade e reserva durante o checkout.
- Estoque digital reservado durante a criação do pedido e liberado em falhas/cancelamentos.
- Painel administrativo para catálogo, imagens, códigos digitais, cupons, relatórios, pedidos e auditoria.
- Detalhes individuais de produtos, avaliações de pedidos pagos, ofertas temporárias e produtos em destaque.
- Limites de requisições persistidos no PostgreSQL.
- Criação de Pix no servidor via AbacatePay API v2 e webhook com validação de secret, assinatura, pedido, valor e Modo Teste.
- Entrega digital somente após confirmação de pagamento e apresentação do token específico do pedido.

## Rotas principais

- `GET /api/health`
- `GET /api/products`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `POST/PATCH/DELETE /api/admin/products`
- `POST /api/orders` e `POST /api/orders/:id/pix`
- `GET /api/orders/:id/status` e `GET /api/orders/:id/delivery`
- `POST /api/abacatepay/webhook`

## Variáveis privadas

- `DATABASE_URL`: connection string PostgreSQL do Neon.
- `FROST_ADMIN_TOKEN`: token aleatório e privado do painel, com pelo menos 32 caracteres.
- `ADMIN_ALLOWED_EMAIL`: e-mail autorizado para o painel; o padrão atual é o e-mail configurado no backend.
- `ABACATEPAY_API_KEY`: chave do Modo Teste, iniciada por `abc_dev_`. O prefixo da chave determina o ambiente; não é necessário definir uma segunda variável de ambiente.
- `ABACATEPAY_WEBHOOK_SECRET`: segredo privado cadastrado no webhook da AbacatePay, com pelo menos 32 caracteres.
- `ABACATEPAY_WEBHOOK_URL`: URL HTTPS pública `https://frosty-store-2.onrender.com/api/abacatepay/webhook`, sem query string.
- No painel da AbacatePay, cadastre essa URL no Modo Teste e habilite o evento `transparent.completed`. Use o mesmo segredo no painel da AbacatePay e na variável `ABACATEPAY_WEBHOOK_SECRET` do Render. Não compartilhe esse segredo no chat nem o coloque no GitHub.

## Validação e limitações atuais

`npm run check` valida a sintaxe do backend, do worker PostgreSQL, do script de migração, os testes de conversão SQL e o JavaScript do frontend. Esses testes locais não substituem uma conexão real com o Neon nem testes de ponta a ponta de cadastro, login, estoque, pedidos e webhook.

A camada `lib/postgres-sync.js` é uma ponte temporária de compatibilidade com os handlers síncronos antigos. Ela executa consultas em um worker PostgreSQL dedicado, mas serializa as consultas e bloqueia a thread HTTP enquanto aguarda cada resposta. Antes de operar com tráfego relevante, os handlers devem ser convertidos para `async/await` e `pg.Pool`. Não considere a aplicação pronta para produção só porque a checagem de sintaxe passou.

Backups e restauração do PostgreSQL devem ser configurados e conferidos no Neon; o backend não cria mais cópias locais SQLite.
