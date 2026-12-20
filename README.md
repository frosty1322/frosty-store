# FROST STORE

Loja gamer em desenvolvimento. O backend agora usa SQLite para catálogo, estoque e pedidos. Pix real permanece desativado até configurar credenciais privadas e concluir testes de ponta a ponta.

## Executar localmente

1. Instale Node.js 20 ou superior.
2. Execute `npm install`.
3. Copie `.env.example` para `.env`.
4. Configure as variáveis privadas somente no ambiente do servidor.
5. Execute `npm start` e abra `http://localhost:3000`.

## Implementado no backend

- Catálogo e estoque persistidos em SQLite; o navegador consulta `GET /api/products`.
- Cadastro/edição/remoção de produtos por rotas administrativas protegidas por Bearer token (`FROST_ADMIN_TOKEN`).
- Criação de pedidos com IDs e quantidades; preços são sempre recalculados no banco, nunca aceitos do navegador.
- Reserva de estoque dentro de transação SQLite para impedir venda acima do estoque.
- Pedidos e itens persistidos no banco.
- Criação de Pix no servidor com `X-Idempotency-Key`; Access Token não é enviado ao navegador.
- Webhook valida `x-signature` via HMAC-SHA256, consulta o pagamento diretamente na API do Mercado Pago e só muda o pedido para `paid` quando status, referência, valor e moeda conferem.
- Pagamentos rejeitados/cancelados devolvem o estoque reservado.

## Rotas principais

- `GET /api/health`
- `GET /api/products`
- `POST /api/orders` — body: `{ "email": "...", "items": [{ "id": 1, "qty": 1 }] }`
- `POST /api/orders/:id/pix` — dados de identificação do pagador são enviados ao servidor; não os compartilhe no chat.
- `GET /api/orders/:id/status`
- `POST /api/mercadopago/webhook?data.id=...`
- `POST/PATCH/DELETE /api/admin/products` — exige `Authorization: Bearer <FROST_ADMIN_TOKEN>`.

## Importante antes de produção

- A interface de checkout e o painel visual ainda precisam ser conectados às rotas do backend. Não anuncie a loja como pronta para receber pagamentos até isso ser concluído.
- A confirmação automática de pagamento está implementada no webhook; entrega automática de códigos/contas ainda exige um estoque privado de itens digitais e fluxo de liberação autenticado. Não há entrega automática nesta versão.
- Configure a URL HTTPS pública do webhook no painel do Mercado Pago.
- Faça testes com credenciais de teste, inclusive pagamento aprovado, rejeitado, webhook inválido, webhook repetido, preço adulterado e estoque concorrente.
- Nunca coloque Access Token, segredo de webhook ou token administrativo no HTML, JavaScript do navegador ou GitHub.
- A conta de vendedor e credenciais de produção devem ser administradas por um responsável adulto.
- A venda/transferência de contas deve respeitar os termos das plataformas envolvidas.

## Documentação oficial

- [Pix Checkout API](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix)
- [Webhooks e assinatura](https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks)
