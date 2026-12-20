require('dotenv').config();
const express = require('express');
const path = require('path');
const app = express();

app.use(express.json({ limit: '100kb' }));
app.use(express.static(__dirname));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'FROST STORE backend', payments: 'disabled_until_server_catalog_and_webhook_are_configured' });
});

// BLOQUEIO INTENCIONAL: não cria cobranças reais nesta estrutura inicial.
// Antes de ativar Pix, o responsável pela loja precisa:
// 1) mover catálogo/preços/estoque para banco de dados no servidor;
// 2) implementar autenticação e validação de pedidos no servidor;
// 3) configurar MP_ACCESS_TOKEN como variável privada do servidor;
// 4) implementar e validar a assinatura dos webhooks do Mercado Pago;
// 5) testar em ambiente de teste e revisar entrega/reembolso com um adulto responsável.
app.post('/api/create-pix', (_req, res) => {
  res.status(503).json({
    error: 'PIX_NOT_CONFIGURED',
    message: 'Nenhuma cobrança foi criada. O backend ainda não está configurado para pagamentos reais.'
  });
});

// Não marcar pedidos como pagos só porque o navegador retornou à loja.
// O status deverá ser consultado/validado no servidor após webhook autenticado.
app.post('/api/mercadopago/webhook', (_req, res) => {
  res.status(501).json({ received: false, message: 'Webhook ainda não configurado; nenhum pedido foi aprovado.' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`FROST STORE backend em http://localhost:${port}`));
