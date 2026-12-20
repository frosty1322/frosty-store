# FROST STORE

Loja gamer em desenvolvimento. O site estático pode ser visualizado, mas **pagamentos Pix reais ainda estão desativados**.

## Iniciar o backend

1. Instale Node.js LTS.
2. Na pasta do projeto, execute `npm install`.
3. Copie `.env.example` para `.env`.
4. Execute `npm start`.
5. Abra `http://localhost:3000`.
6. Verifique `http://localhost:3000/api/health`.

## Estado atual

- `index.html`: interface da loja; catálogo e dados de demonstração ainda usam o armazenamento do navegador.
- `server.js`: servidor Express e rota de saúde.
- `POST /api/create-pix`: retorna HTTP 503 de propósito; não cria cobrança.
- `POST /api/mercadopago/webhook`: não aprova pedidos.

## Por que o Pix continua bloqueado?

O catálogo e o estoque do navegador podem ser alterados pelo cliente. Antes de cobrar, é necessário criar um catálogo confiável no servidor, persistir pedidos em banco de dados, validar preço e estoque no backend, autenticar o painel administrativo e implementar idempotência e validação da assinatura do webhook. O servidor também deve consultar o pagamento no Mercado Pago antes de marcar o pedido como pago.

A configuração `mcpServers` é para um cliente MCP compatível. Ela não deve ser colocada no HTML e não transforma um site estático em servidor de pagamentos.

## Segurança

- Nunca coloque Access Token ou segredo de webhook no HTML, JavaScript do navegador ou repositório.
- Não envie credenciais pelo chat.
- Use variáveis privadas no serviço de hospedagem.
- Faça primeiro testes com credenciais de teste.
- A conta de vendedor e a ativação de pagamentos devem ser administradas por um responsável adulto.
- Não libere produto digital, saldo ou Frost Points com base apenas no retorno do navegador.

## Documentação oficial

- Pix: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix
- Webhooks: https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks
- API Orders: https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-api/create-order/post
