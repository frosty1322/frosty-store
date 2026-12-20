# FROST STORE — estrutura inicial para Mercado Pago

Esta pasta separa o site HTML do servidor. **Não processa pagamentos reais ainda.** As rotas de cobrança e webhook estão intencionalmente bloqueadas para impedir que a loja simule uma confirmação ou crie uma cobrança sem validações.

## Por que o MCP JSON não vai dentro do HTML?
A configuração `mcpServers` é destinada a um cliente compatível com MCP. Um navegador que abre `index.html` não inicia nem hospeda um servidor MCP. Para receber Pix, a loja usa uma API de backend com credenciais privadas.

## Preparação local
1. Instale Node.js LTS no computador (com ajuda de um responsável adulto).
2. Abra esta pasta no terminal.
3. Execute `npm install`.
4. Copie `.env.example` para `.env`, sem preencher credenciais no HTML.
5. Execute `npm start`.
6. Abra `http://localhost:3000`.
7. Acesse `http://localhost:3000/api/health` para verificar o servidor.

## Antes de habilitar pagamentos
- O catálogo, os preços, o estoque e os pedidos precisam ser validados no servidor; não aceite valores enviados pelo navegador como verdade.
- Configure a credencial privada do Mercado Pago somente como variável de ambiente no servidor, com um responsável adulto que administra a conta de vendedor.
- Implemente a criação de pagamento Pix pela API oficial, com chave de idempotência.
- Configure um webhook HTTPS e valide sua assinatura/origem antes de consultar o pagamento e atualizar o pedido.
- Só libere produto, saldo ou Frost Points depois de confirmação verificada no servidor.
- Teste primeiro com credenciais de teste. Não faça cobrança real nesta estrutura inicial.

Documentação oficial:
- Pix: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix
- Webhooks: https://www.mercadopago.com.br/developers/pt/docs/loja-integrada/additional-content/your-integrations/notifications/webhooks
- Criar order: https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-api/create-order/post
